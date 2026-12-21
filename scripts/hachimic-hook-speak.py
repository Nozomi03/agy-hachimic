"""Detached GUI-subsystem (pythonw) background speaker for HachiMic Stop hook.

Reads a single temporary JSON payload file path from argv[1], deletes it
immediately in a finally block, verifies the local HachiMic server over
loopback HMAC-SHA256, submits a transient TTS render, and streams 24 kHz
mono PCM16 chunks directly through StreamPlayer from pcm-stream-player.py.
"""

import base64
import hashlib
import hmac
import http.client
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import traceback

HOST = "127.0.0.1"
DEBUG = os.environ.get("HACHIMIC_HOOK_DEBUG") == "1"


def _log(msg, debug_log=None):
    if not DEBUG and not debug_log:
        return
    target = debug_log or os.path.join(tempfile.gettempdir(), "hachimic-hook-speak.log")
    try:
        with open(target, "a", encoding="utf-8") as fh:
            fh.write(msg.rstrip("\n") + "\n")
    except Exception:
        pass


def _load_stream_player():
    player_path = Path(__file__).resolve().parent / "pcm-stream-player.py"
    spec = importlib.util.spec_from_file_location("hachimic_pcm_stream_player", str(player_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {player_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    # pythonw.exe has no console stdout; silence JSON-line emits from StreamPlayer.
    mod.emit = lambda *_args, **_kwargs: None
    return mod.StreamPlayer


def _open_verified(voice_home, port, timeout_s=10.0):
    control_path = Path(voice_home) / "control"
    key_bytes = control_path.read_bytes().strip()
    if len(key_bytes) != 64:
        raise RuntimeError("Invalid HachiMic control token length")
    int(key_bytes.decode("ascii"), 16)

    conn = http.client.HTTPConnection(HOST, port, timeout=timeout_s)
    try:
        conn.connect()
        local_port = conn.sock.getsockname()[1]
        nonce = secrets.token_hex(32)
        conn.request(
            "GET",
            "/api/instance",
            headers={
                "Host": f"{HOST}:{port}",
                "X-Voice-Studio": "1",
                "X-Voice-Challenge": nonce,
                "Connection": "keep-alive",
            },
        )
        resp = conn.getresponse()
        body = resp.read()
        if resp.status != 200 or len(body) != 64:
            raise RuntimeError(f"Instance verification failed ({resp.status})")
        directory = os.path.abspath(voice_home)
        if os.name == "nt":
            directory = directory.lower()
        message = f"HachiMic/1 {port} {local_port} {nonce} {directory}".encode("utf-8")
        expected = hmac.new(key_bytes, message, hashlib.sha256).hexdigest().encode("ascii")
        if not hmac.compare_digest(body, expected):
            raise RuntimeError("Instance proof mismatch")
        return conn
    except Exception:
        try:
            conn.close()
        except Exception:
            pass
        raise


def _read_profile(voice_home):
    settings_path = Path(voice_home) / "settings.json"
    try:
        if settings_path.is_file():
            data = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("profile"), str):
                return data["profile"]
    except Exception:
        pass
    return "cuda-06"


def _default_voice_home():
    override = os.environ.get("VOICE_HOME", "").strip()
    if override:
        return str(Path(override).expanduser().resolve())
    user_home = Path.home()
    if sys.platform == "win32":
        parent = Path(os.environ.get("LOCALAPPDATA") or (user_home / "AppData" / "Local"))
        legacy = parent / "Voice Studio"
        if (legacy / "settings.json").is_file() or (legacy / "voices").is_dir():
            return str(legacy.resolve())
        return str((parent / "HachiMic").resolve())
    if sys.platform == "darwin":
        parent = user_home / "Library" / "Application Support"
        legacy = parent / "Voice Studio"
        if (legacy / "settings.json").is_file() or (legacy / "voices").is_dir():
            return str(legacy.resolve())
        return str((parent / "HachiMic").resolve())
    parent = Path(os.environ.get("XDG_DATA_HOME") or (user_home / ".local" / "share"))
    return str((parent / "voice-studio").resolve())


def _speak(payload, debug_log=None):
    text = str(payload.get("text") or "").strip()
    if not text:
        return
    voice = str(payload.get("voice") or "kimi").strip() or "kimi"
    voice_home = str(payload.get("voiceHome") or _default_voice_home()).strip()
    port = int(payload.get("voicePort") or 8794)
    streaming_pref = bool(payload.get("streamingPlayback", True))

    control_path = Path(voice_home) / "control"
    if not control_path.is_file():
        _log("skip: control file missing", debug_log)
        return

    profile = _read_profile(voice_home)
    use_stream = (profile != "cpu-06") and streaming_pref

    conn = _open_verified(voice_home, port, timeout_s=10.0)
    try:
        req_body = json.dumps(
            {
                "voice": voice,
                "text": text,
                "speed": 1,
                "temporary": True,
                "stream_preview": use_stream,
                "skip_asr": True,
            }
        ).encode("utf-8")
        conn.request(
            "POST",
            "/api/render",
            body=req_body,
            headers={
                "Host": f"{HOST}:{port}",
                "X-Voice-Studio": "1",
                "Content-Type": "application/json",
                "Content-Length": str(len(req_body)),
                "Connection": "close",
            },
        )
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            raise RuntimeError(f"/api/render HTTP {resp.status}: {raw.decode('utf-8', 'replace')}")
        job = json.loads(raw.decode("utf-8"))
        job_id = job.get("id")
        if not job_id:
            raise RuntimeError("Missing job id from /api/render")
    finally:
        conn.close()

    StreamPlayer = _load_stream_player()
    player = StreamPlayer()
    started = False
    chunks = 0
    summary = None
    stream_conn = _open_verified(voice_home, port, timeout_s=90.0)
    try:
        stream_conn.request(
            "GET",
            f"/api/stream/{job_id}",
            headers={
                "Host": f"{HOST}:{port}",
                "X-Voice-Studio": "1",
                "Connection": "close",
            },
        )
        resp = stream_conn.getresponse()
        if resp.status != 200:
            raw = resp.read()
            raise RuntimeError(f"/api/stream HTTP {resp.status}: {raw.decode('utf-8', 'replace')}")

        player.start(job_id, 24000)
        started = True
        while True:
            line = resp.readline()
            if not line:
                break
            text_line = line.decode("utf-8", "replace").strip()
            if not text_line:
                continue
            try:
                obj = json.loads(text_line)
            except Exception:
                continue
            pcm = obj.get("pcm")
            if isinstance(pcm, str) and pcm:
                player.push_chunk(job_id, pcm)
                chunks += 1
            elif "state" in obj:
                summary = obj

        if summary and summary.get("state") == "done":
            player.end(job_id)
            started = False
            result = summary.get("result") or {}
            _log(
                f"ok: profile={profile} delivery={result.get('delivery')} chunks={chunks} "
                f"first_ms={result.get('first_ms')} infer_ms={result.get('infer_ms')} "
                f"duration={result.get('duration')} text={text}",
                debug_log,
            )
        else:
            player.abort(job_id)
            started = False
            raise RuntimeError(f"Render ended unexpectedly: {summary}")
    finally:
        if started:
            try:
                player.abort(job_id)
            except Exception:
                pass
        try:
            player.close()
        except Exception:
            pass
        stream_conn.close()


def main():
    debug_log = None
    payload = None
    b64_env = os.environ.get("HACHIMIC_HOOK_PAYLOAD_B64", "").strip()
    if b64_env:
        try:
            raw = base64.b64decode(b64_env).decode("utf-8")
            payload = json.loads(raw)
            if isinstance(payload, dict) and payload.get("debugLog"):
                debug_log = str(payload["debugLog"])
        except Exception:
            _log("error decoding env payload:\n" + traceback.format_exc(), debug_log)
            return
    elif len(sys.argv) >= 2:
        payload_path = Path(sys.argv[1])
        try:
            raw = payload_path.read_text(encoding="utf-8")
            payload = json.loads(raw)
            if isinstance(payload, dict) and payload.get("debugLog"):
                debug_log = str(payload["debugLog"])
        except Exception:
            _log("error reading payload:\n" + traceback.format_exc(), debug_log)
            return
        finally:
            try:
                payload_path.unlink(missing_ok=True)
            except Exception:
                pass
    else:
        return

    try:
        _speak(payload, debug_log=debug_log)
    except Exception:
        _log("error speaking:\n" + traceback.format_exc(), debug_log)


if __name__ == "__main__":
    main()
