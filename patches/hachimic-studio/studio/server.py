"""Loopback-only HTTP, no cookies or permissive cross-origin access."""
import base64
import hmac
import json
import logging
import os
import secrets
import signal
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from .service import Studio
from .settings import ADDRESS, HOME, PORT, URL, WEB, WINDOWS, StudioError, instance_proof, private_dir

TOKEN = HOME / "control"
MAX_BODY = 8 * 1024 * 1024
PAGES = {"/", "/voices", "/talk", "/guide", "/setup"}
TYPES = {".js": "text/javascript", ".html": "text/html; charset=utf-8", ".css": "text/css",
         ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2"}


class LocalServer(ThreadingHTTPServer):
    allow_reuse_address = not WINDOWS

    def __init__(self, *, defer_listen=False):
        super().__init__(("127.0.0.1", PORT), Handler, bind_and_activate=False)
        try:
            self.server_bind()
            if not defer_listen:
                self.server_activate()
        except OSError:
            self.server_close()
            raise
        self.token = secrets.token_hex(32)
        self.slots = threading.BoundedSemaphore(24)
        self.exports = threading.BoundedSemaphore(1)

    def service_actions(self):
        self.studio.bridge.expire()
        self.studio.renders.expire_drafts()
        parent_exited = getattr(self, "_parent_exited", None)
        if parent_exited is not None and parent_exited.is_set():
            if not getattr(self, "_parent_shutdown_started", False):
                self._parent_shutdown_started = True
                threading.Thread(target=self.shutdown, daemon=True).start()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # No text, voice IDs, audio paths or request parameters in logs.

    def _headers(self, mime, length=None, status=200):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "microphone=(self), camera=(), geolocation=()")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; "
                         "style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; "
                         "base-uri 'none'; object-src 'none'; form-action 'none'")
        if length is not None:
            self.send_header("Content-Length", str(length))
        self.end_headers()

    def send_data(self, value, mime="application/json; charset=utf-8", status=200):
        data = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False).encode()
        self._headers(mime, len(data), status)
        self.wfile.write(data)

    def valid(self):
        if self.headers.get("Host") != ADDRESS:
            return False
        if self.headers.get("Origin", URL) != URL:
            return False
        if self.path.startswith("/api/"):
            if self.headers.get("X-Voice-Studio") != "1":
                return False
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return False
        return True

    def do_GET(self):
        self.process("GET")

    def do_POST(self):
        self.process("POST")

    def process(self, method):
        self.connection.settimeout(20)
        if not self.valid():
            return self.send_error(403)
        if not self.server.slots.acquire(False):
            return self.send_data({"error": "请求过多，请稍后重试。"}, status=429)
        try:
            if method == "GET":
                return self.fetch()
            if not self.path.startswith("/api/") or self.headers.get_content_type() != "application/json":
                return self.send_error(415)
            length = int(self.headers.get("Content-Length", -1))
            if not 0 < length <= MAX_BODY:
                return self.send_data({"error": "文件太大或请求为空。"}, status=413)
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise StudioError("请求格式错误。")
            self.post(self.path[5:], data)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, socket.timeout):
            # Aborting a preview fetch can report WSAECONNABORTED on Windows.
            return
        except StudioError as error:
            self.send_data({"error": str(error)}, status=400)
        except (ValueError, AttributeError, TypeError, KeyError, OverflowError, RecursionError):
            self.send_data({"error": "格式或内容不正确，请核对后重试。"}, status=400)
        except Exception as error:
            logging.error("Request failed (%s)", type(error).__name__)
            self.send_data({"error": "操作失败，请核对运行环境和存储空间。"}, status=500)
        finally:
            self.server.slots.release()

    def fetch(self):
        path = urlsplit(self.path).path
        studio = self.server.studio
        if path == "/api/instance":
            nonce = self.headers.get("X-Voice-Challenge", "")
            if len(nonce) != 64 or any(char not in "0123456789abcdef" for char in nonce):
                return self.send_error(400)
            proof = instance_proof(self.server.token.encode(), HOME, self.server.server_port,
                                   self.client_address[1], nonce)
            # Only this short challenge needs a persistent connection.
            self.protocol_version = "HTTP/1.1"
            self.close_connection = False
            return self.send_data(proof, "text/plain")
        if path == "/api/status":
            return self.send_data(studio.status())
        if path.startswith("/api/audio/"):
            return self.send_data(studio.sound(path[11:]), "audio/wav")
        if path.startswith("/api/stream/"):
            return self.stream(studio.renders.find(path[12:]))
        if path in PAGES:
            file = WEB / "index.html"
        else:
            file = (WEB / path.lstrip("/")).resolve()
        if WEB not in file.parents or not file.is_file() or file.suffix not in TYPES:
            return self.send_error(404)
        self.send_data(file.read_bytes(), TYPES[file.suffix])

    def post(self, route, data):
        if route in {"shutdown", "reply", "listen"}:
            if not hmac.compare_digest(self.headers.get("X-Voice-Control", ""), self.server.token):
                return self.send_error(403)
            if route == "shutdown":
                self.send_data({"stopping": True})
                threading.Thread(target=self.server.shutdown).start()
                return
        if route == "export":
            if not self.server.exports.acquire(False):
                raise StudioError("还有一份配音正在导出。")
            try:
                kind = data["format"]
                result = self.server.studio.archive.bundle(data["lines"], int(data["gap_ms"]), kind)
                self.send_data(result, {"wav": "audio/wav", "zip": "application/zip",
                                        "srt": "text/plain; charset=utf-8"}[kind])
            finally:
                self.server.exports.release()
            return
        self.send_data(self.server.studio.act(route, data))

    def stream(self, job):
        if job.speed != 1 or not job.transient:
            raise StudioError("仅支持临时任务的原速实时播放。")
        self._headers("application/x-ndjson")
        position = 0
        while True:
            chunk = bytes(job.playback[position:position + 48000])
            if chunk:
                position += len(chunk)
                self.wfile.write(json.dumps({"pcm": base64.b64encode(chunk).decode()}).encode() + b"\n")
            elif job.done.is_set() and position >= len(job.playback):
                self.wfile.write(json.dumps(job.summary()).encode() + b"\n")
                return
            else:
                time.sleep(0.025)


def _watch_parent_process(parent_exited):
    """On Windows, signal shutdown when HACHIMIC_PARENT_PID exits (0% CPU kernel wait)."""
    if not WINDOWS:
        return
    raw_ppid = os.environ.get("HACHIMIC_PARENT_PID", "").strip()
    if not raw_ppid:
        return
    try:
        ppid = int(raw_ppid)
    except ValueError:
        return
    if ppid <= 0:
        return

    try:
        import ctypes
        from ctypes import wintypes

        SYNCHRONIZE = 0x00100000
        INFINITE = 0xFFFFFFFF
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        handle = kernel32.OpenProcess(SYNCHRONIZE, False, ppid)
        if not handle:
            # Parent already exited while starting up.
            parent_exited.set()
            return

        def waiter():
            try:
                kernel32.WaitForSingleObject(handle, INFINITE)
            finally:
                kernel32.CloseHandle(handle)
                parent_exited.set()

        threading.Thread(target=waiter, name="parent-watchdog", daemon=True).start()
    except Exception as error:
        logging.warning("Parent watchdog unavailable (%s)", type(error).__name__)


def run():
    os.umask(0o077)
    private_dir(HOME)
    with LocalServer(defer_listen=True) as server:
        try:
            marker = TOKEN.open("x", encoding="ascii")
        except FileExistsError:
            raise StudioError("此目录已有工作室运行标记。请核对 VOICE_HOME 和 VOICE_PORT。") from None
        try:
            with marker:
                marker.write(server.token)
            parent_exited = threading.Event()
            server._parent_exited = parent_exited
            server._parent_shutdown_started = False
            _watch_parent_process(parent_exited)
            # Model verification may take a while. Reserve the port without accepting probes.
            server.studio = Studio()
            if parent_exited.is_set():
                return
            server.server_activate()
            signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
            print(f"HachiMic 哈基麦 · {URL}", flush=True)
            if parent_exited.is_set():
                return
            server.serve_forever(poll_interval=0.25)
        except KeyboardInterrupt:
            pass
        finally:
            if TOKEN.is_file() and TOKEN.read_text(encoding="ascii") == server.token:
                TOKEN.unlink()
