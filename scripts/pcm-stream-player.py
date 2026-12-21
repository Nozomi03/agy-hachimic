"""Persistent Windows PCM16 stream player using winmm.dll waveOut API.

Speaks 24 kHz mono signed 16-bit LE PCM chunks as they arrive over stdin
JSON-Lines without spawning a new process per utterance.
"""

import base64
import ctypes
from ctypes import wintypes
import json
import sys
import time

WAVE_MAPPER = 0xFFFFFFFF
WAVE_FORMAT_PCM = 1
MMSYSERR_NOERROR = 0
WHDR_DONE = 0x00000001
CALLBACK_NULL = 0x00000000

HWAVEOUT = ctypes.c_void_p
MMRESULT = wintypes.UINT


class WAVEFORMATEX(ctypes.Structure):
    _pack_ = 1
    _fields_ = [
        ("wFormatTag", wintypes.WORD),
        ("nChannels", wintypes.WORD),
        ("nSamplesPerSec", wintypes.DWORD),
        ("nAvgBytesPerSec", wintypes.DWORD),
        ("nBlockAlign", wintypes.WORD),
        ("wBitsPerSample", wintypes.WORD),
        ("cbSize", wintypes.WORD),
    ]


class WAVEHDR(ctypes.Structure):
    _fields_ = [
        ("lpData", ctypes.c_char_p),
        ("dwBufferLength", ctypes.c_uint32),
        ("dwBytesRecorded", ctypes.c_uint32),
        ("dwUser", ctypes.c_size_t),
        ("dwFlags", ctypes.c_uint32),
        ("dwLoops", ctypes.c_uint32),
        ("lpNext", ctypes.c_void_p),
        ("reserved", ctypes.c_size_t),
    ]


winmm = ctypes.WinDLL("winmm")

winmm.waveOutOpen.argtypes = [
    ctypes.POINTER(HWAVEOUT),
    wintypes.UINT,
    ctypes.POINTER(WAVEFORMATEX),
    ctypes.c_size_t,
    ctypes.c_size_t,
    wintypes.DWORD,
]
winmm.waveOutOpen.restype = MMRESULT

winmm.waveOutPrepareHeader.argtypes = [HWAVEOUT, ctypes.POINTER(WAVEHDR), wintypes.UINT]
winmm.waveOutPrepareHeader.restype = MMRESULT

winmm.waveOutWrite.argtypes = [HWAVEOUT, ctypes.POINTER(WAVEHDR), wintypes.UINT]
winmm.waveOutWrite.restype = MMRESULT

winmm.waveOutUnprepareHeader.argtypes = [HWAVEOUT, ctypes.POINTER(WAVEHDR), wintypes.UINT]
winmm.waveOutUnprepareHeader.restype = MMRESULT

winmm.waveOutReset.argtypes = [HWAVEOUT]
winmm.waveOutReset.restype = MMRESULT

winmm.waveOutClose.argtypes = [HWAVEOUT]
winmm.waveOutClose.restype = MMRESULT


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class StreamPlayer:
    def __init__(self):
        self.handle = None
        self.current_id = None
        self.rate = 24000
        self.total_bytes = 0
        self.pending = []  # list of (ctypes_buf, WAVEHDR)
        self.hdr_size = ctypes.sizeof(WAVEHDR)

    def _reclaim_done(self):
        if not self.handle or not self.pending:
            return
        remaining = []
        for buf, hdr in self.pending:
            if hdr.dwFlags & WHDR_DONE:
                winmm.waveOutUnprepareHeader(self.handle, ctypes.byref(hdr), self.hdr_size)
            else:
                remaining.append((buf, hdr))
        self.pending = remaining

    def _close_handle(self, reset=False):
        if not self.handle:
            self.pending.clear()
            self.current_id = None
            self.total_bytes = 0
            return
        if reset:
            winmm.waveOutReset(self.handle)
        deadline = time.monotonic() + (2.0 if reset else 1.0)
        while self.pending and time.monotonic() < deadline:
            self._reclaim_done()
            if self.pending:
                time.sleep(0.01)
        for _buf, hdr in self.pending:
            winmm.waveOutUnprepareHeader(self.handle, ctypes.byref(hdr), self.hdr_size)
        self.pending.clear()
        winmm.waveOutClose(self.handle)
        self.handle = None
        self.current_id = None
        self.total_bytes = 0

    def start(self, job_id, rate=24000):
        if self.handle is not None:
            self._close_handle(reset=True)
        rate = int(rate) if rate else 24000
        fmt = WAVEFORMATEX(
            wFormatTag=WAVE_FORMAT_PCM,
            nChannels=1,
            nSamplesPerSec=rate,
            nAvgBytesPerSec=rate * 2,
            nBlockAlign=2,
            wBitsPerSample=16,
            cbSize=0,
        )
        handle = HWAVEOUT()
        res = winmm.waveOutOpen(
            ctypes.byref(handle),
            WAVE_MAPPER,
            ctypes.byref(fmt),
            0,
            0,
            CALLBACK_NULL,
        )
        if res != MMSYSERR_NOERROR:
            raise RuntimeError(f"waveOutOpen failed with code {res}")
        self.handle = handle
        self.current_id = job_id
        self.rate = rate
        self.total_bytes = 0
        self.pending = []

    def push_chunk(self, job_id, b64_pcm):
        if self.handle is None or (job_id is not None and self.current_id != job_id):
            raise RuntimeError("No active playback stream for chunk")
        raw = base64.b64decode(b64_pcm)
        if len(raw) % 2 == 1:
            raw = raw[:-1]
        if not raw:
            return
        self._reclaim_done()
        buf = ctypes.create_string_buffer(raw, len(raw))
        hdr = WAVEHDR()
        hdr.lpData = ctypes.cast(buf, ctypes.c_char_p)
        hdr.dwBufferLength = len(raw)
        hdr.dwFlags = 0
        res = winmm.waveOutPrepareHeader(self.handle, ctypes.byref(hdr), self.hdr_size)
        if res != MMSYSERR_NOERROR:
            raise RuntimeError(f"waveOutPrepareHeader failed with code {res}")
        res = winmm.waveOutWrite(self.handle, ctypes.byref(hdr), self.hdr_size)
        if res != MMSYSERR_NOERROR:
            winmm.waveOutUnprepareHeader(self.handle, ctypes.byref(hdr), self.hdr_size)
            raise RuntimeError(f"waveOutWrite failed with code {res}")
        self.pending.append((buf, hdr))
        self.total_bytes += len(raw)

    def end(self, job_id):
        if self.handle is None:
            emit({"event": "done", "id": job_id})
            return
        audio_seconds = self.total_bytes / max(1, self.rate * 2)
        deadline = time.monotonic() + audio_seconds + 15.0
        while self.pending and time.monotonic() < deadline:
            self._reclaim_done()
            if self.pending:
                time.sleep(0.015)
        self._close_handle(reset=bool(self.pending))
        emit({"event": "done", "id": job_id})

    def abort(self, job_id):
        self._close_handle(reset=True)
        emit({"event": "aborted", "id": job_id})

    def close(self):
        self._close_handle(reset=True)


def main():
    player = StreamPlayer()
    emit({"event": "ready"})
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            job_id = None
            try:
                msg = json.loads(line)
                cmd = msg.get("cmd")
                job_id = msg.get("id")
                if cmd == "start":
                    player.start(job_id, msg.get("rate", 24000))
                elif cmd == "chunk":
                    player.push_chunk(job_id, msg.get("pcm", ""))
                elif cmd == "end":
                    player.end(job_id)
                elif cmd == "abort":
                    player.abort(job_id)
                elif cmd == "quit":
                    break
                else:
                    emit({"event": "error", "id": job_id, "error": f"Unknown command: {cmd}"})
            except Exception as exc:
                try:
                    player._close_handle(reset=True)
                except Exception:
                    pass
                emit({"event": "error", "id": job_id, "error": str(exc)})
    finally:
        player.close()


if __name__ == "__main__":
    main()
