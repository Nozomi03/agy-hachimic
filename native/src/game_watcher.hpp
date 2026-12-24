#pragma once

namespace hachimic {

// Persistent game detector daemon communicating over UTF-8 JSON-Lines on stdin/stdout.
// Uses only read-only process name enumeration (CreateToolhelp32Snapshot) and
// SHQueryUserNotificationState for exclusive D3D fullscreen detection.
int run_game_watcher_daemon();

}  // namespace hachimic
