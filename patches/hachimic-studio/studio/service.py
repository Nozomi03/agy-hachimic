"""Shared application operations, independent of transport and UI."""
import base64
import os
import shutil

from . import audio, models
from .archive import Archive
from .bridge import Bridge
from .engine import Recognition
from .library import Library, require_consent
from .renders import Renders
from .settings import CATALOG, GREETING, PHRASE, WINDOWS, StudioError, config


class Studio:
    def __init__(self):
        settings = config()
        self.library = Library(models.preset(settings))
        self.preset_source = "external" if "kimi" in settings else "bundled"
        if self.library.builtin is None:
            self.preset_source = "missing"
        self.archive = Archive()
        self.bridge = Bridge()
        self.profile = settings.get("profile") if WINDOWS else "mlx"
        if WINDOWS and self.profile not in CATALOG["profiles"]:
            raise StudioError("请先用 voice.cmd 选择并安装本地配音方案。")
        backend = CATALOG["profiles"].get(self.profile, {"device": "mlx", "model": "tts"})
        test_only = settings.get("diagnostic") is True
        tts = None if test_only else models.locate(backend["model"], settings, verify=WINDOWS)
        asr_enabled = not test_only and settings.get("with_asr", not WINDOWS)
        asr = models.locate("asr", settings, verify=WINDOWS) if asr_enabled else None
        self.recognition = Recognition(asr)
        self.renders = Renders(tts, self.library, self.archive, self.recognition, backend["device"])

    def status(self):
        stream_preview = False
        allow_17b = os.getenv("VOICE_ENABLE_17B_GRAPH", "0") == "1"
        low_vram_graph = os.getenv("VOICE_LOW_VRAM_GRAPH", "0") == "1"
        preview_profiles = ("cuda-06", "cuda-17") if allow_17b else ("cuda-06",)
        if WINDOWS and self.profile in preview_profiles and self.renders.folder:
            from .torch_engine import preview_allowed
            engine = self.renders.engine
            if engine is None:
                stream_preview = preview_allowed()
            else:
                preview = getattr(engine, "preview", None)
                stream_preview = bool(preview and preview.available)
        return dict(app="voice-studio", version="0.1.0", tts=bool(self.renders.folder),
                    platform="windows" if WINDOWS else "mac", profile=self.profile,
                    cuda_graph=getattr(self.renders.engine, "cuda_graph", "off"),
                    main_graph=getattr(self.renders.engine, "main_graph", "off"),
                    cuda_preview=stream_preview,
                    low_vram_graph=low_vram_graph,
                    cpu_tuning=getattr(self.renders.engine, "cpu_tuning", None) if self.profile == "cpu-06" else None,
                    delivery="segment" if WINDOWS else "stream",
                    render_timeout=900 if WINDOWS else 300,
                    loaded=self.renders.engine is not None, asr=bool(self.recognition.folder),
                    tempo=bool(shutil.which("ffmpeg")), greeting=GREETING, phrase=PHRASE,
                    voices=self.library.listing(), preset_source=self.preset_source)

    def sound(self, key):
        try:
            return self.archive.read(key)
        except StudioError:
            job = self.renders.find(key)
            if job.state != "done" or not job.transient or not job.audio:
                raise StudioError("试听已结束，请重新生成。") from None
            return audio.wav(job.audio)

    def act(self, route, data):
        if route == "plan":
            return models.plan(with_asr=bool(self.recognition.folder))
        if route == "warmup" and WINDOWS:
            self.renders.warmup()
            return {"warming": self.renders.warming}
        if route == "review":
            return self.archive.review(data["id"])
        if route == "render-bundled":
            # Check the live instance even if it restarted after the CLI read status.
            if self.preset_source != "bundled" or data.get("voice") != "kimi":
                raise StudioError("当前服务没有使用随附预设，已停止试音。")
            return self.renders.submit(dict(text=GREETING, voice="kimi", seed=13, temporary=True)).summary()
        if route == "render":
            return self.renders.submit(data).summary()
        if route == "job":
            return self.renders.find(data["id"]).summary()
        if route == "cancel":
            self.renders.find(data["id"]).cancel.set()
            return {}
        if route == "history":
            return self.archive.history(max(int(data.get("start", 0)), 0),
                                        max(1, min(int(data.get("count", 40)), 100)))
        if route == "delete":
            self.archive.delete(data["id"])
            return {}
        if route in {"draft", "transcribe"}:
            if route == "draft":
                require_consent(data)
            raw = base64.b64decode(data["wav"], validate=True)
            pcm = audio.decode_wav(raw)
            if route == "transcribe":
                return dict(text=self.recognition.hear(pcm))
            key = self.library.add(pcm)
            heard = ""
            if self.recognition.folder:
                try:
                    heard = self.recognition.hear(pcm)
                except Exception:
                    self.library.remove(key)
                    raise StudioError("听写失败，请确认模型可用后重试。") from None
            return dict(id=key, transcript=heard)
        if route == "save":
            return self.library.save(data)
        if route == "remove":
            self.renders.remove_voice(data["id"])
            return {}
        if route == "room":
            return self.bridge.start()
        if route in {"poll", "send", "playback", "end"}:
            return self.bridge.browser(route, data)
        if route in {"listen", "reply"}:
            return self.bridge.agent(route, data)
        raise StudioError("未知的请求。")
