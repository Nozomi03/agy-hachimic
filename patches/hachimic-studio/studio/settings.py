"""Local paths. Nothing in the checkout is mutable application state."""
import hmac
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
CATALOG = json.loads(Path(__file__).with_name("catalog.json").read_text(encoding="utf-8"))
WINDOWS = sys.platform == "win32"
COMMAND = r".\voice.cmd" if WINDOWS else "./voice"
LEGACY_MARKERS = (
    "runtime/bin/python",
    "tools/python/bin/python3.12",
    "tools/cli/Scripts/python.exe",
    "runtimes/cpu/Scripts/python.exe",
    "runtimes/cu128/Scripts/python.exe",
    "preset.local.json",
)


def is_legacy_home(legacy):
    """An unrelated application may also have created a Voice Studio folder."""
    try:
        if not legacy.is_dir():
            return False
        if any((legacy / marker).is_file() for marker in LEGACY_MARKERS):
            return True
        voices = legacy / "voices"
        takes = legacy / "takes"
        if voices.is_dir() and takes.is_dir():
            return True
        if voices.is_dir() and any(p.suffix.lower() == ".voice" and p.is_file()
                                   for p in voices.iterdir()):
            return True
        if takes.is_dir():
            for meta in takes.iterdir():
                if meta.suffix.lower() != ".json" or not meta.is_file():
                    continue
                if meta.with_suffix(".wav").is_file() or meta.with_suffix(".WAV").is_file():
                    return True

        settings = legacy / "settings.json"
        if settings.is_symlink() or not settings.is_file() or settings.stat().st_size > 65536:
            return False
        data = json.loads(settings.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError):
        return False
    if not isinstance(data, dict):
        return False
    for key in ("tts", "tts06", "asr", "kimi"):
        if isinstance(data.get(key), str) and data[key].strip():
            return True
    if isinstance(data.get("with_asr"), bool):
        return True
    profile = data.get("profile")
    return isinstance(profile, str) and profile in CATALOG["profiles"]


def resolve_home(platform_name, user_home, env):
    override = env.get("VOICE_HOME", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    if platform_name == "win32":
        parent = Path(env.get("LOCALAPPDATA") or user_home / "AppData/Local")
    elif platform_name == "darwin":
        parent = user_home / "Library/Application Support"
    else:
        parent = Path(env.get("XDG_DATA_HOME") or user_home / ".local/share")
        return (parent / "voice-studio").resolve()

    legacy = parent / "Voice Studio"
    return (legacy if is_legacy_home(legacy) else parent / "HachiMic").resolve()


HOME = resolve_home(sys.platform, Path.home(), os.environ)
CONFIG = HOME / "settings.json"
PORT = int(os.environ.get("VOICE_PORT", "8794"))
ADDRESS = f"127.0.0.1:{PORT}"
URL = "http://" + ADDRESS
RATE = 24000
GREETING = "你好，欢迎使用哈基麦！给你的 AI 一个声音。"
PHRASE = "今天的阳光刚刚好，窗外吹来一阵微风。我想泡一杯热茶，坐下来和你聊聊最近的趣事。"
LOCAL_PRESET = HOME / "preset.local.json"


class StudioError(Exception):
    """Safe to show to the caller."""


def instance_proof(key, home, port, peer_port, nonce):
    """Prove the server owns this data directory on this connection without sending either."""
    directory = os.path.normcase(str(home.resolve()))
    message = f"HachiMic/1 {port} {peer_port} {nonce} {directory}".encode()
    return hmac.digest(key, message, "sha256").hex().encode()


def validate_home(path=None):
    raw_path = Path(HOME if path is None else path).expanduser()
    target = raw_path.resolve()
    root = ROOT.resolve()
    if target == root or root in target.parents:
        raise StudioError("请把 VOICE_HOME 设在源码目录之外。")
    if WINDOWS:
        norm_target = os.path.normcase(str(target)).rstrip("\\/")
        norm_root = os.path.normcase(str(root)).rstrip("\\/")
        if norm_target == norm_root or norm_target.startswith(norm_root + os.sep):
            raise StudioError("请把 VOICE_HOME 设在源码目录之外。")
    root_exists = root.exists()
    for probe in (target, raw_path):
        for candidate in (probe, *probe.parents):
            try:
                exists = candidate.exists()
            except OSError:
                continue
            if not exists:
                continue
            if not candidate.is_dir():
                raise StudioError("VOICE_HOME 不能指向普通文件。")
            if root_exists and os.path.samefile(candidate, root):
                raise StudioError("请把 VOICE_HOME 设在源码目录之外。")
    return target


def private_dir(path):
    target = validate_home(path)
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def config():
    if CONFIG.is_file():
        try:
            data = json.loads(CONFIG.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise StudioError("无法读取本地设置，已保留原文件。") from error
        if not isinstance(data, dict):
            raise StudioError("本地设置格式不正确，已保留原文件。")
        return data
    return {}


def runtime_path(profile=None):
    if not WINDOWS:
        return HOME / "runtime/bin/python"
    selected = profile or config().get("profile")
    if selected not in CATALOG["profiles"]:
        raise StudioError("请先双击 voice.cmd，选择配音方案并完成安装。")
    backend = CATALOG["profiles"][selected]["backend"]
    candidate = HOME / "runtimes" / backend / "Scripts/python.exe"
    if backend == "cpu" and not candidate.is_file() and os.environ.get("VOICE_REUSE_CU128_FOR_CPU") == "1":
        fallback = HOME / "runtimes" / "cu128" / "Scripts/python.exe"
        if fallback.is_file():
            return fallback
    return candidate


def save_file(path, data):
    private_dir(path.parent)
    temp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with temp:
            temp.write(data)
            temp.flush()
            os.fsync(temp.fileno())
        # Windows cannot rename or unlink the file while this writer is open.
        os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)


def save_json(path, value):
    save_file(path, json.dumps(value, ensure_ascii=False, indent=2).encode())
