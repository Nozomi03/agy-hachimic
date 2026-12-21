"""Lightweight Windows game detector daemon for HachiMic Voice MCP plugin.

Uses only Python stdlib + Win32 APIs (SHQueryUserNotificationState +
CreateToolhelp32Snapshot) with negligible CPU overhead. Communicates via
UTF-8 JSON-Lines over stdin/stdout.
"""

import ctypes
from ctypes import wintypes
import json
import sys
import threading

TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
QUNS_RUNNING_D3D_FULL_SCREEN = 3


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


shell32 = ctypes.WinDLL("shell32", use_last_error=True)
shell32.SHQueryUserNotificationState.argtypes = [ctypes.POINTER(wintypes.INT)]
shell32.SHQueryUserNotificationState.restype = ctypes.c_long

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
kernel32.Process32FirstW.restype = wintypes.BOOL
kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
kernel32.Process32NextW.restype = wintypes.BOOL
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL

_out_lock = threading.Lock()


def emit(payload):
    with _out_lock:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def normalize_process_list(raw):
    out = set()
    if not isinstance(raw, list):
        return out
    for item in raw:
        if not isinstance(item, str):
            continue
        name = item.strip().lower()
        if not name:
            continue
        if not name.endswith(".exe"):
            name = name + ".exe"
        out.add(name)
    return out


def query_quns():
    state = wintypes.INT(0)
    hr = shell32.SHQueryUserNotificationState(ctypes.byref(state))
    if hr != 0:
        return -1
    return int(state.value)


def find_matching_process(targets):
    if not targets:
        return None
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == INVALID_HANDLE_VALUE:
        return None
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if not kernel32.Process32FirstW(snap, ctypes.byref(entry)):
            return None
        while True:
            exe = entry.szExeFile.lower()
            if exe in targets:
                return entry.szExeFile
            if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                break
    finally:
        kernel32.CloseHandle(snap)
    return None


def probe_once(detect_fullscreen, process_set):
    quns = query_quns()
    if detect_fullscreen and quns == QUNS_RUNNING_D3D_FULL_SCREEN:
        return {"event": "state", "inGame": True, "reason": "fullscreen_d3d", "quns": quns}
    hit = find_matching_process(process_set)
    if hit:
        return {"event": "state", "inGame": True, "reason": f"process:{hit}", "quns": quns}
    return {"event": "state", "inGame": False, "reason": None, "quns": quns}


def main():
    state_lock = threading.Lock()
    stop_event = threading.Event()
    wake_event = threading.Event()
    cfg = {
        "detectFullscreen": True,
        "processes": set(),
        "intervalSec": 5.0,
    }

    def run_and_emit():
        with state_lock:
            df = cfg["detectFullscreen"]
            procs = set(cfg["processes"])
        try:
            emit(probe_once(df, procs))
        except Exception as exc:
            emit({"event": "error", "error": str(exc)})

    def poller():
        while not stop_event.is_set():
            with state_lock:
                interval = cfg["intervalSec"]
            if wake_event.wait(timeout=interval):
                wake_event.clear()
                if stop_event.is_set():
                    break
            run_and_emit()

    thread = threading.Thread(target=poller, daemon=True)
    thread.start()

    emit({"event": "ready"})
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            cmd = msg.get("cmd")
            if cmd == "config":
                interval_ms = msg.get("intervalMs", 5000)
                try:
                    interval_sec = max(0.3, min(60.0, float(interval_ms) / 1000.0))
                except (TypeError, ValueError):
                    interval_sec = 5.0
                with state_lock:
                    cfg["detectFullscreen"] = bool(msg.get("detectFullscreen", True))
                    cfg["processes"] = normalize_process_list(msg.get("processes", []))
                    cfg["intervalSec"] = interval_sec
                run_and_emit()
                wake_event.set()
            elif cmd == "probe":
                run_and_emit()
            elif cmd == "quit":
                break
    finally:
        stop_event.set()
        wake_event.set()
        thread.join(timeout=1.5)


if __name__ == "__main__":
    main()
