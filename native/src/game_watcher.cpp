#include "game_watcher.hpp"
#include "win_util.hpp"

#include <windows.h>
#include <shellapi.h>
#include <tlhelp32.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cwchar>
#include <iostream>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <unordered_map>

#include <nlohmann/json.hpp>

namespace hachimic {

namespace {

using SetProcessDpiAwarenessContextFn = BOOL(WINAPI*)(HANDLE);

void enable_per_monitor_dpi_awareness() {
  const HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (!user32) return;
  auto fn = reinterpret_cast<SetProcessDpiAwarenessContextFn>(
      GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
  if (!fn) return;
  // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 == (DPI_AWARENESS_CONTEXT)-4
  fn(reinterpret_cast<HANDLE>(static_cast<LONG_PTR>(-4)));
}

std::set<std::string> normalize_process_list(const nlohmann::json& raw) {
  std::set<std::string> out;
  if (!raw.is_array()) return out;
  for (const auto& item : raw) {
    if (!item.is_string()) continue;
    std::string name = to_lower_ascii(trim_ascii(item.get<std::string>()));
    if (name.empty()) continue;
    if (name.size() < 4 || name.substr(name.size() - 4) != ".exe") {
      name += ".exe";
    }
    out.insert(std::move(name));
  }
  return out;
}

int query_quns() {
  QUERY_USER_NOTIFICATION_STATE state = QUNS_ACCEPTS_NOTIFICATIONS;
  const HRESULT hr = SHQueryUserNotificationState(&state);
  if (FAILED(hr)) return -1;
  return static_cast<int>(state);
}

// Read-only process name snapshot. Never opens target processes or reads memory.
std::unordered_map<DWORD, std::string> snapshot_all_processes() {
  std::unordered_map<DWORD, std::string> out;
  const HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return out;

  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(PROCESSENTRY32W);
  if (Process32FirstW(snap, &entry)) {
    do {
      out.emplace(entry.th32ProcessID, wide_to_utf8(entry.szExeFile));
    } while (Process32NextW(snap, &entry));
  }
  CloseHandle(snap);
  return out;
}

std::string find_matching_target(const std::unordered_map<DWORD, std::string>& pid_map,
                                 const std::set<std::string>& targets) {
  if (targets.empty()) return {};
  for (const auto& kv : pid_map) {
    if (targets.count(to_lower_ascii(kv.second)) > 0) {
      return kv.second;
    }
  }
  return {};
}

bool is_overlay_process(const std::string& lower_exe) {
  static const std::set<std::string> kOverlays = {
      "nvidia overlay.exe", "nvidia share.exe", "nvcontainer.exe",
      "textinputhost.exe", "gamebar.exe", "gamebarftserver.exe",
      "rtss.exe", "rtsshooksloader64.exe", "steamwebhelper.exe",
      "discordoverlay.exe", "overwolf.exe", "obs64.exe", "obs32.exe",
  };
  return kOverlays.count(lower_exe) > 0;
}

bool is_excluded_fullscreen_app(const std::string& lower_exe) {
  static const std::set<std::string> kExcluded = {
      // Shell / OS / Remote
      "explorer.exe", "searchhost.exe", "shellexperiencehost.exe",
      "startmenuexperiencehost.exe", "lockapp.exe", "applicationframehost.exe",
      "taskmgr.exe", "dwm.exe", "mstsc.exe", "vmconnect.exe",
      "vmware.exe", "virtualboxvm.exe",
      // Browsers
      "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe",
      "opera.exe", "vivaldi.exe", "arc.exe", "360chrome.exe",
      "360se.exe", "qqbrowser.exe",
      // Media / Video / Presentation / Streaming
      "vlc.exe", "mpv.exe", "potplayermini64.exe", "potplayermini.exe",
      "mpc-hc64.exe", "mpc-be64.exe", "wmplayer.exe", "microsoft.media.player.exe",
      "bilibili.exe", "iqiyi.exe", "qqlive.exe", "powerpnt.exe",
      "wps.exe", "obs64.exe", "obs32.exe",
      // IDEs / Editors / Terminals / Chat / Office
      "antigravity.exe", "code.exe", "cursor.exe", "windsurf.exe",
      "devenv.exe", "idea64.exe", "pycharm64.exe", "clion64.exe",
      "rider64.exe", "windowsterminal.exe", "cmd.exe", "powershell.exe",
      "pwsh.exe", "obsidian.exe", "wechat.exe", "weixin.exe",
      "qq.exe", "discord.exe", "telegram.exe", "feishu.exe",
      "dingtalk.exe", "teams.exe", "ms-teams.exe", "zoom.exe",
      "wpsoffice.exe", "winword.exe", "excel.exe", "acrobat.exe",
  };
  return kExcluded.count(lower_exe) > 0;
}

bool is_shell_window_class(HWND hwnd) {
  wchar_t cls[128] = {};
  if (GetClassNameW(hwnd, cls, 128) <= 0) return false;
  return wcscmp(cls, L"Progman") == 0 ||
         wcscmp(cls, L"WorkerW") == 0 ||
         wcscmp(cls, L"Shell_TrayWnd") == 0 ||
         wcscmp(cls, L"Shell_SecondaryTrayWnd") == 0 ||
         wcscmp(cls, L"Windows.UI.Core.CoreWindow") == 0;
}

struct FullscreenHit {
  DWORD pid = 0;
  std::string exe;
};

struct EnumMonitorsCtx {
  const std::unordered_map<DWORD, std::string>* pid_map = nullptr;
  HWND desktop_hwnd = nullptr;
  HWND shell_hwnd = nullptr;
  std::set<HMONITOR> occluded_monitors;
  FullscreenHit hit;
};

BOOL CALLBACK enum_windows_fullscreen_proc(HWND hwnd, LPARAM lparam) {
  auto* ctx = reinterpret_cast<EnumMonitorsCtx*>(lparam);
  if (hwnd == nullptr || hwnd == ctx->desktop_hwnd || hwnd == ctx->shell_hwnd) {
    return TRUE;
  }
  if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) {
    return TRUE;
  }
  const LONG_PTR ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  if ((ex_style & WS_EX_TOOLWINDOW) != 0) {
    return TRUE;
  }
  if (is_shell_window_class(hwnd)) {
    return TRUE;
  }

  RECT rc{};
  if (!GetWindowRect(hwnd, &rc)) return TRUE;
  const int width = rc.right - rc.left;
  const int height = rc.bottom - rc.top;
  if (width < 640 || height < 480) return TRUE;

  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid == 0) return TRUE;

  const auto it = ctx->pid_map->find(pid);
  if (it == ctx->pid_map->end()) return TRUE;
  const std::string lower_exe = to_lower_ascii(it->second);
  if (is_overlay_process(lower_exe)) {
    // Transparent HUD overlays should not hide a fullscreen game behind them.
    return TRUE;
  }

  const HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
  if (mon == nullptr || ctx->occluded_monitors.count(mon) > 0) {
    return TRUE;
  }

  MONITORINFO mi{};
  mi.cbSize = sizeof(MONITORINFO);
  if (!GetMonitorInfoW(mon, &mi)) return TRUE;

  constexpr int kTol = 2;
  const bool covers_full_monitor =
      rc.left <= mi.rcMonitor.left + kTol &&
      rc.top <= mi.rcMonitor.top + kTol &&
      rc.right >= mi.rcMonitor.right - kTol &&
      rc.bottom >= mi.rcMonitor.bottom - kTol;

  if (covers_full_monitor) {
    ctx->occluded_monitors.insert(mon);
    if (!is_excluded_fullscreen_app(lower_exe)) {
      ctx->hit = {pid, it->second};
      return FALSE;
    }
    return TRUE;
  }

  // Non-fullscreen window: if it occupies >= 70% of the monitor, treat that monitor as occluded.
  const long long ix_l = std::max(rc.left, mi.rcMonitor.left);
  const long long ix_t = std::max(rc.top, mi.rcMonitor.top);
  const long long ix_r = std::min(rc.right, mi.rcMonitor.right);
  const long long ix_b = std::min(rc.bottom, mi.rcMonitor.bottom);
  if (ix_r > ix_l && ix_b > ix_t) {
    const long long inter_area = (ix_r - ix_l) * (ix_b - ix_t);
    const long long mon_w = std::max<long long>(1, mi.rcMonitor.right - mi.rcMonitor.left);
    const long long mon_h = std::max<long long>(1, mi.rcMonitor.bottom - mi.rcMonitor.top);
    const long long mon_area = mon_w * mon_h;
    if (inter_area * 10 >= mon_area * 7) {
      ctx->occluded_monitors.insert(mon);
    }
  }
  return TRUE;
}

FullscreenHit find_fullscreen_window_across_monitors(
    const std::unordered_map<DWORD, std::string>& pid_map) {
  EnumMonitorsCtx ctx;
  ctx.pid_map = &pid_map;
  ctx.desktop_hwnd = GetDesktopWindow();
  ctx.shell_hwnd = GetShellWindow();
  EnumWindows(enum_windows_fullscreen_proc, reinterpret_cast<LPARAM>(&ctx));
  return ctx.hit;
}

struct StickyFullscreen {
  DWORD pid = 0;
  std::string exe;
};

nlohmann::json probe_once(bool detect_fullscreen,
                          const std::set<std::string>& process_set,
                          StickyFullscreen& sticky) {
  const int quns = query_quns();
  std::unordered_map<DWORD, std::string> pid_map;
  if (!process_set.empty() || detect_fullscreen) {
    pid_map = snapshot_all_processes();
  }

  if (detect_fullscreen && quns == static_cast<int>(QUNS_RUNNING_D3D_FULL_SCREEN)) {
    const FullscreenHit hit = find_fullscreen_window_across_monitors(pid_map);
    if (hit.pid != 0) {
      sticky = {hit.pid, hit.exe};
    }
    return {{"event", "state"}, {"inGame", true}, {"reason", "fullscreen_d3d"}, {"quns", quns}};
  }

  const std::string matched = find_matching_target(pid_map, process_set);
  if (!matched.empty()) {
    return {{"event", "state"}, {"inGame", true}, {"reason", "process:" + matched}, {"quns", quns}};
  }

  if (detect_fullscreen) {
    const FullscreenHit hit = find_fullscreen_window_across_monitors(pid_map);
    if (hit.pid != 0) {
      sticky = {hit.pid, hit.exe};
      const std::string tag =
          (quns == static_cast<int>(QUNS_BUSY)) ? "fullscreen_busy:" : "fullscreen_borderless:";
      return {{"event", "state"}, {"inGame", true}, {"reason", tag + hit.exe}, {"quns", quns}};
    }
    if (sticky.pid != 0) {
      const auto it = pid_map.find(sticky.pid);
      if (it != pid_map.end() && to_lower_ascii(it->second) == to_lower_ascii(sticky.exe)) {
        return {
            {"event", "state"},
            {"inGame", true},
            {"reason", "fullscreen_sticky:" + sticky.exe},
            {"quns", quns},
        };
      }
      sticky = {};
    }
  } else {
    sticky = {};
  }

  return {{"event", "state"}, {"inGame", false}, {"reason", nullptr}, {"quns", quns}};
}

}  // namespace

int run_game_watcher_daemon() {
  enable_per_monitor_dpi_awareness();

  std::mutex state_mutex;
  std::mutex probe_mutex;
  std::mutex wake_mutex;
  std::condition_variable wake_cv;
  std::atomic<bool> stop_flag{false};
  bool wake_flag = false;

  bool detect_fullscreen = true;
  std::set<std::string> processes;
  int interval_ms = 5000;
  StickyFullscreen sticky;

  auto run_and_emit = [&]() {
    bool df = true;
    std::set<std::string> procs;
    {
      std::lock_guard<std::mutex> lock(state_mutex);
      df = detect_fullscreen;
      procs = processes;
    }
    try {
      nlohmann::json res;
      {
        std::lock_guard<std::mutex> plock(probe_mutex);
        res = probe_once(df, procs, sticky);
      }
      emit_json_line(res);
    } catch (const std::exception& exc) {
      emit_json_line({{"event", "error"}, {"error", exc.what()}});
    }
  };

  std::thread poller([&]() {
    while (!stop_flag.load()) {
      int cur_interval = 5000;
      {
        std::lock_guard<std::mutex> lock(state_mutex);
        cur_interval = interval_ms;
      }
      {
        std::unique_lock<std::mutex> lk(wake_mutex);
        wake_cv.wait_for(lk, std::chrono::milliseconds(cur_interval), [&]() {
          return wake_flag || stop_flag.load();
        });
        wake_flag = false;
        if (stop_flag.load()) break;
      }
      run_and_emit();
    }
  });

  emit_json_line({{"event", "ready"}});

  std::string line;
  while (std::getline(std::cin, line)) {
    const std::string trimmed = trim_ascii(line);
    if (trimmed.empty()) continue;

    nlohmann::json msg;
    try {
      msg = nlohmann::json::parse(trimmed);
    } catch (...) {
      continue;
    }
    const std::string cmd = msg.value("cmd", "");
    if (cmd == "config") {
      int next_ms = 5000;
      if (msg.contains("intervalMs") && msg["intervalMs"].is_number()) {
        next_ms = static_cast<int>(msg["intervalMs"].get<double>());
      }
      next_ms = std::max(300, std::min(60000, next_ms));
      {
        std::lock_guard<std::mutex> lock(state_mutex);
        detect_fullscreen = msg.value("detectFullscreen", true);
        if (msg.contains("processes")) {
          processes = normalize_process_list(msg["processes"]);
        } else {
          processes.clear();
        }
        interval_ms = next_ms;
      }
      run_and_emit();
      {
        std::lock_guard<std::mutex> lk(wake_mutex);
        wake_flag = true;
      }
      wake_cv.notify_all();
    } else if (cmd == "probe") {
      run_and_emit();
    } else if (cmd == "quit") {
      break;
    }
  }

  stop_flag.store(true);
  {
    std::lock_guard<std::mutex> lk(wake_mutex);
    wake_flag = true;
  }
  wake_cv.notify_all();
  if (poller.joinable()) poller.join();
  return 0;
}

}  // namespace hachimic
