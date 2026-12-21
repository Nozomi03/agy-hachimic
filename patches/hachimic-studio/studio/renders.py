"""A bounded serial queue prevents two models fighting for unified memory."""
import logging
import queue
import secrets
import shutil
import threading
import time
from dataclasses import dataclass, field

from . import audio
from .archive import check_id
from .engine import create_speech
from .library import validate_text
from .settings import HOME, RATE, StudioError


@dataclass
class Job:
    voice: str
    text: str
    speed: float
    seed: int
    transcript: str = ""
    transient: bool = False
    skip_asr: bool = False
    batch: dict = field(default_factory=dict)
    id: str = field(default_factory=lambda: secrets.token_hex(16))
    created: float = field(default_factory=time.monotonic)
    state: str = "queued"
    error: str = ""
    result: dict = field(default_factory=dict)
    cancel: threading.Event = field(default_factory=threading.Event)
    done: threading.Event = field(default_factory=threading.Event)
    completed: float = 0
    audio: bytearray = field(default_factory=bytearray)
    preview_audio: bytearray | None = None

    @property
    def playback(self):
        return self.audio if self.preview_audio is None else self.preview_audio

    def clear_audio(self):
        self.audio.clear()
        if self.preview_audio is not None:
            self.preview_audio.clear()

    def summary(self):
        return dict(id=self.id, state=self.state, error=self.error, result=self.result)

    def check(self):
        if self.cancel.is_set():
            raise InterruptedError


class Renders:
    def __init__(self, folder, library, archive, recognition, device="mlx"):
        self.folder = folder
        self.device = device
        self.library = library
        self.archive = archive
        self.recognition = recognition
        self.engine = None
        self.jobs = {}
        self.lock = threading.Lock()
        self.pending = queue.Queue(maxsize=16)
        self.warming = False
        self.thread = threading.Thread(target=self._worker, name=f"voice-{device}", daemon=True)
        self.thread.start()

    def warmup(self):
        # Load in the same worker that owns inference. No microphone or render is started.
        with self.lock:
            if self.folder and not self.engine and not self.warming and self.pending.empty():
                self.warming = True
                self.pending.put_nowait(None)

    def submit(self, body):
        if not self.folder:
            raise StudioError("请先安装声音合成模型。")
        key = body["voice"]
        speed = round(float(body.get("speed", 1)), 2)
        seed = int(body.get("seed", secrets.randbelow(2**31)))
        if not 0.7 <= speed <= 1.5 or not 0 <= seed < 2**31:
            raise StudioError("请使用 0.7 至 1.5 倍语速及有效随机种子。")
        if speed != 1 and not shutil.which("ffmpeg"):
            raise StudioError("变速需要安装 FFmpeg。")
        transcript = body.get("transcript", "")
        transient = key.startswith("draft-") or body.get("temporary") is True
        text = validate_text(body["text"], 300)
        skip_asr = body.get("skip_asr") is True and transient
        job = Job(key, text, speed, seed, transcript, transient, skip_asr=skip_asr)
        if (self.device == "cuda" and body.get("stream_preview") is True
                and body.get("temporary") is True and speed == 1 and not key.startswith("draft-")
                and "batch" not in body):
            # Preview chunks never become the downloadable WAV or an archive candidate.
            job.preview_audio = bytearray()
        if "batch" in body:
            batch = body["batch"]
            sub = batch.get("sub", "")
            if (not isinstance(sub, str) or len(sub) > 500 or not 0 <= batch["index"] < 80
                    or not 0 <= batch["gap_ms"] <= 3000 or not 1 <= batch["length"] <= 80):
                raise StudioError("分句信息不完整。")
            job.batch = dict(key=check_id(batch["key"]), index=int(batch["index"]),
                             source=str(batch["source"])[:100], sub=sub,
                             length=int(batch["length"]), gap_ms=int(batch["gap_ms"]))
        with self.lock:
            if self.pending.full():
                raise StudioError("正在配音的任务较多，请稍后再试。")
            self.library.get(key, transcript)
            self.jobs[job.id] = job
            self.pending.put_nowait(job)
        return job

    def find(self, key):
        with self.lock:
            if key not in self.jobs:
                raise StudioError("任务已过期，请重新生成。")
            return self.jobs[key]

    def remove_voice(self, key):
        with self.lock:
            self.library.remove(key)
            for job in self.jobs.values():
                if job.voice == key:
                    job.cancel.set()
                    if job.transient:
                        job.clear_audio()
        # The worker drops its private encoding on the next idle check.

    def expire_drafts(self):
        with self.lock:
            expired = self.library.expire()
            if expired:
                for job in self.jobs.values():
                    if job.voice in expired:
                        job.cancel.set()
                        job.clear_audio()

    def _collect(self):
        with self.lock:
            for job in list(self.jobs.values()):
                if not job.done.is_set():
                    continue
                age = time.monotonic() - job.completed
                if age >= (300 if job.transient else 60):
                    job.clear_audio()
                if age >= 300:
                    del self.jobs[job.id]
        if self.engine and self.engine.current:
            if not any(item["id"] == self.engine.current for item in self.library.listing()):
                self.engine.forget()

    def _worker(self):
        while True:
            self._collect()
            try:
                job = self.pending.get(timeout=1)
            except queue.Empty:
                continue
            if job is None:
                try:
                    if self.engine is None:
                        self.engine = create_speech(self.folder, self.device)
                except Exception as error:
                    logging.warning("Warmup failed (%s)", type(error).__name__)
                finally:
                    self.warming = False
                    self.pending.task_done()
                continue
            try:
                self._render(job)
            except InterruptedError:
                job.state = "cancelled"
            except StudioError as error:
                job.state = "failed"
                job.error = str(error)
            except Exception as error:
                logging.error("Synthesis failed (%s)", type(error).__name__)
                job.state = "failed"
                job.error = "合成失败，请核对模型、可用内存和录音后再试。"
            finally:
                if job.state != "done":
                    job.clear_audio()
                job.completed = time.monotonic()
                job.done.set()
                self.pending.task_done()

    def _segment(self, job, voice, text, seed, timing):
        playback = job.playback
        start = len(playback)
        lead = bytearray()

        def emit(chunk):
            job.check()
            elapsed = round((time.monotonic() - job.created) * 1000)
            timing.setdefault("first_ms", elapsed)
            if len(playback) == start:
                lead.extend(chunk)
                chunk = audio.trim_start(lead)
                if not chunk:
                    return
                timing.setdefault("playable_ms", elapsed)
            playback.extend(chunk)
            if len(playback) > RATE * 2 * 120:
                raise StudioError("单段太长，请分句生成。")

        preview = getattr(self.engine, "preview", None)
        if job.preview_audio is not None and preview and preview.available:
            complete, streamed = preview.stream(text, voice, seed, job.cancel, emit)
            job.check()
            original = audio.trim_start(complete)
            if not original or len(job.audio) + len(original) > RATE * 2 * 120:
                raise StudioError("试听音频无效或过长，请缩短文稿后重试。")
            job.audio.extend(original)
            if streamed:
                timing["delivery"] = "stream"
        else:
            stream = self.engine.stream(text, voice, seed, job.cancel)
            try:
                for chunk in stream:
                    emit(chunk)
            finally:
                stream.close()
            if job.preview_audio is not None:
                job.audio.extend(playback[start:])
        if len(playback) == start:
            raise StudioError("没有生成清晰的声音，请调整文稿或参考录音。")
        # Once a sample is sent, its offset must not change for the stream reader.
        if not job.transient:
            job.audio[start:] = audio.trim_end(job.audio[start:])

    def _render(self, job):
        job.check()
        if not job.transient and shutil.disk_usage(HOME).free < 32_000_000:
            raise StudioError("磁盘空间不足，请先清理历史配音。")
        if self.engine is None:
            job.state = "loading"
            self.engine = create_speech(self.folder, self.device)
        job.check()
        voice = self.library.get(job.voice, job.transcript)
        job.state = "generating"
        started = time.monotonic()
        timing = {}
        for index, section in enumerate(audio.segments(job.text)):
            job.check()
            if index:
                pause = bytes(RATE * 2 * 180 // 1000)
                job.audio.extend(pause)
                if job.preview_audio is not None:
                    job.preview_audio.extend(pause)
            self._segment(job, voice, section, job.seed + index, timing)
        job.check()
        infer_ms = round((time.monotonic() - started) * 1000)
        if job.speed != 1:
            job.audio[:] = audio.tempo(job.audio, job.speed)
        heard = None
        if self.recognition.folder and not job.skip_asr:
            job.state = "checking"
            try:
                heard = self.recognition.hear(job.audio)
            except Exception as error:
                logging.warning("Optional transcription failed (%s)", type(error).__name__)
        warnings = audio.quality(job.audio, job.text, heard)
        duration = round(len(job.audio) / (2 * RATE), 3)
        record = dict(id=job.id, text=job.text, voice=job.voice, name=voice.name,
                      seed=job.seed, speed=job.speed, duration=duration, heard=heard,
                      warnings=warnings, infer_ms=infer_ms, created=int(time.time()),
                      temporary=job.transient, **timing)
        if job.batch:
            record["batch"] = job.batch
        if self.device != "mlx":
            record.setdefault("delivery", "segment")
        with self.lock:
            job.check()
            if voice.temporary:
                self.library.previewed(voice)
            if not job.transient:
                self.archive.save(record, job.audio)
            job.result = record
            job.state = "done"
