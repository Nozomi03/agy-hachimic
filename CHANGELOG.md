# Changelog

## 0.5.0

- **Pure C++20 Native Helper (`bin/hachimic-native.exe`)**:
  - Replaced all 5 legacy Python/JS helper scripts (`pcm-stream-player.py`, `game-watcher.py`, `hachimic-hook-speak.py`, `hachimic-stop-hook.mjs`, `python-resolver.mjs`) with a single statically linked MSVC `/MT` C++20 executable (no dual-mode fallback; only 6 Windows OS DLLs, zero external runtime DLLs, zero local Python required for the plugin).
  - Hardened for antivirus hygiene: no packers/UPX, `/guard:cf /sdl /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA`, complete `VS_VERSION_INFO` `.rc`, minimal read-only Win32 APIs, and pinned vendored `nlohmann/json` v3.11.3 (attributed in `NOTICE`).
  - Added reproducible GitHub Actions CI (`.github/workflows/ci.yml`) and Release workflow (`.github/workflows/release-native.yml`) publishing `hachimic-native.exe`, `SHA256SUMS.txt`, and `actions/attest-build-provenance@v2` attestations.
  - Updated `install.ps1` and `PluginUpdateManager` to automatically fetch `hachimic-native.exe` from GitHub Releases with strict SHA-256 verification and clean up retired legacy scripts.
- **Multi-Monitor Game Mode & Whitelist Manager Modal**:
  - Enabled `PER_MONITOR_AWARE_V2` DPI awareness, single-pass `CreateToolhelp32Snapshot`, overlay-skipping Z-order `EnumWindows` multi-monitor borderless fullscreen detection, and sticky-PID background persistence (`fullscreen_sticky:<exe>`).
  - Fixed `GameModeController` silent error swallowing and added 30s failure backoff (`probeNow` clears errors).
  - Replaced `<textarea>` with a compact summary bar + chips and a dedicated searchable Whitelist Manager `<dialog>` (auto `.exe`, batch paste, deduplication, remove, reset defaults via `defaultGameProcessList`, and immediate save & sync).
- **Reorganized 4-Card Settings UI & Post-Restart Update Verification**:
  - Regrouped settings into 4 cohesive cards (**Model Profiles & Acceleration**, **Voice Briefing & Live Test**, **Automatic Game Mode**, and **Startup & Paths**).
  - Fixed stuck green restart banner (`[hidden] { display: none !important; }`) and added one-shot `pendingRestartVerification` clearance on restart.
- **VRAM Optimizations**:
  - Injected `PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:128,garbage_collection_threshold:0.6` when launching HachiMic.
  - Added configurable **Idle VRAM Auto-Release** (`idleUnloadMinutes`: Off / 5 / 10 / 15 / 30 min) under **Streaming & VRAM Acceleration** with automatic seamless wake-up on next speech.

## 0.4.1

- **Token-Saving Slim Rules & Payloads (Option A)**:
  - Slimmed `resources/locales/AGENTS.zh-CN.md`, `AGENTS.en.md`, and default `rules/AGENTS.md` (~55% fewer prompt tokens), keeping detailed profile/panel docs in on-demand `skills/hachimic-voice/SKILL.md`.
  - Slimmed `hachimic_speak_brief` async return payloads to `{"ok":true}` / `{"ok":true,"skipped":true}` / `{"ok":true,"deferred":true}` (preserving full benchmark metrics for `app_test_speak`).
- **Eco Mode (Option B) & Speech Timing Linkage**:
  - Added `briefingMode` (`"ai"` vs `"hook_only"`) and `speakTiming` (`"async"` vs `"after_text"`) in `config.json`, `scripts/hachimic-mcp-server.mjs`, `scripts/hachimic-stop-hook.mjs`, and bilingual templates `resources/locales/AGENTS.eco.zh-CN.md` / `AGENTS.eco.en.md`.
  - **Eco Mode (`hook_only`)** disables proactive `hachimic_speak_brief` calls for zero dynamic token overhead and zero extra LLM turns, relying on the local `Stop` hook.
  - **After-Text Timing (`after_text`)** defers `conclusion` briefings to the `Stop` hook using the AI's spoken summary directly from `transcript.jsonl` (zero extra disk I/O), while keeping `question` prompts immediate; automatically locked to `after_text` in Eco Mode.
- **Settings UI, Docs & Tests**:
  - Added the bilingual **Briefing Mode & Speech Timing** card with conflict-free UI linkage to `resources/settings.html`.
  - Updated `README.md`, `README.en.md`, `SKILL.*.md`, and expanded `tests/run-tests.mjs` Stop hook coverage to 8/8 scenarios.

## 0.4.0

- **Bilingual Settings UI (`EN` / `中文`) & Rule/Skill Auto-Sync**:
  - Added a one-click `EN` / `中文` language toggle in the settings panel topbar with full offline i18n dictionary for all panel controls, status badges, hints, and the hot-update modal.
  - Switching languages persists `language` in `.data/config.json` and atomically syncs `rules/AGENTS.md` and `skills/hachimic-voice/SKILL.md` from `resources/locales/`, preserving the active language across startup and hot updates.
  - Updated `scripts/hachimic-stop-hook.mjs` to adapt spoken brief length and punctuation for English replies.
- **Bundled `hachimic-voice` Skill & Installer/Updater Coverage**:
  - Added `skills/hachimic-voice/SKILL.md` and bilingual templates under `resources/locales/`.
  - Updated `install.ps1`, `PluginUpdateManager`, and `tests/run-tests.mjs` to ship and validate `README.en.md`, `skills/`, and all 4 locale templates.
- **Streamlined Bilingual Docs & Clearer `VOICE_HOME` / GPU Guidance**:
  - Rewrote and simplified `README.md` and added a full English mirror (`README.en.md`) with upfront upstream [Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic) introduction, star callout, and AI-guided install notice.
  - Documented NVIDIA CUDA 12.8 vs. AMD GPU / CPU-only (`cpu-06`) support.
  - Added explicit `VOICE_HOME` (models & data directory) explanations across `README.md`, `README.en.md`, `INSTALL_FOR_AGENT.md`, `resources/settings.html`, and skill files.

## 0.3.2

- **Multi-tier Python Helper Resolver (`scripts/python-resolver.mjs`)**:
  - Standard-library helper scripts (`pcm-stream-player.py`, `game-watcher.py`, `hachimic-hook-speak.py`) now resolve Python in priority order: `VOICE_HOME\tools\cli` → `VOICE_HOME\runtimes\cu128` / `cpu` → `HACHIMIC_HELPER_PYTHON` → local system Python 3 (preferring `pythonw.exe` and skipping Microsoft Store `WindowsApps` stubs).
  - HachiMic TTS inference (`launcher.py serve`) remains strictly isolated in upstream HachiMic's portable runtime under `VOICE_HOME\runtimes\`.
- **Install Preflight & Docs Polish**:
  - Added Python preflight detection and optional install prompt to `INSTALL_FOR_AGENT.md`.
  - Updated `README.md` to accurately clarify local loopback vs. user-initiated external requests (model download / update check) and Python handling.
  - Added resolver assertions and syntax checks to `tests/run-tests.mjs`.

## 0.3.1

- **In-panel Check for Updates & Hot-Update Modal**:
  - Added **检查更新** button and native `<dialog>` update popup in the settings panel (`app_check_update` / `app_apply_update`) with version/commit comparison, `CHANGELOG.md` preview, live progress bar, and rolling logs.
  - Automatically stops any running HachiMic service and background helper workers (`modelInstaller`, `gameMode`, `streamPlayer`) before overwriting files, preserves `.data/` and local `mcp_config.json` environment overrides, validates manifests/syntax, and locks auto-start until the user restarts Antigravity.
  - Added dynamic restart banner and callout tailored to the user's `autoStartWithAgy` setting.
- **Install-Time Path Pre-fill & Interactive `VOICE_HOME` Creation**:
  - Updated `install.ps1` with `-VoiceHome` and `-CreateVoiceHome`, inferring and pre-filling installed `mcp_config.json` (after running self-tests) and prompting before creating `<HachiMicRoot>-Data` in interactive terminals.
  - Updated `INSTALL_FOR_AGENT.md` to require asking the user via `ask_question` / numbered options before creating fallback data directories.
- **`VOICE_HOME` Overlap Guard & Clearer Errors**:
  - Added real-time inline conflict warning in `settings.html` and backend guards in `hachimic-mcp-server.mjs` when `VOICE_HOME` equals or is nested inside `HachiMicRoot`, plus clearer guidance when Python runtime is not yet installed.

## 0.3.0

- **Open-source release preparation (`agy-hachimic`)**:
  - Removed all hardcoded local user/drive paths; added upstream-compatible `resolveDefaultVoiceHome()` / `_default_voice_home()`.
  - Added Apache-2.0 `LICENSE`, `NOTICE`, `.gitignore`, `README.md`, `CHANGELOG.md`, and GitHub Actions CI (`.github/workflows/ci.yml`).
  - Added simplified one-command installer (`install.ps1`) and interactive preflight AI installation runbook (`INSTALL_FOR_AGENT.md`).
  - Standardized displayed model names on upstream names (`Qwen3-TTS-12Hz-0.6B-Base` / `Qwen3-TTS-12Hz-1.7B-Base`) while keeping HachiMic profile IDs (`cuda-06` / `cuda-17` / `cpu-06`).
  - Bundled optional backend enhancement patches under `patches/` with safe backup/revert PowerShell script.
  - Added portable CI-safe test suite under `tests/run-tests.mjs`.
- **In-panel Model Downloader & Web Studio Launcher**:
  - Added **Download Model** (`app_install_model` / `app_cancel_model_install`) calling upstream `voice.cmd` with ModelScope/Hugging Face selection, live rolling logs, and clean process-tree cancellation.
  - Clarified that `cpu-06` shares `Qwen3-TTS-12Hz-0.6B-Base` (`tts06`) with `cuda-06` (no duplicate storage on NVIDIA GPU PCs).
  - Added **Open Studio Web UI** button (`app_service_control` `open_studio`) with loopback-only URL validation and auto-start fallback.
- **Explicit Auto-Start Toggle & Manual One-Click Start**:
  - Added `autoStartWithAgy` switch decoupled from `autoStartPath`; shows one-click manual start buttons when off and hides them when on.
- **Global `Stop` Hook Fallback & Low-I/O Polish**:
  - Guarantees top-level sessions speak a brief summary even when the model skips lazy MCP tool calls.
  - Eliminated `%TEMP%` payload files via in-memory `HACHIMIC_HOOK_PAYLOAD_B64` handoff.
  - Includes anti-double-speak, subagent guard, duplicate-step deduplication (capped at 100 entries), and `ask_question` turn-segment boundary handling.
  - Added `mtime`/`size` cache in `loadPluginConfig()` and idle read-skip in `GameModeController`.
- **CPU E-core Mode (`cpu-06`) & Automatic Game Mode**:
  - Zero-VRAM whole-segment synthesis pinned to Intel E-cores (4 threads, `BelowNormal` priority).
  - Automatic D3D fullscreen + editable game `.exe` whitelist detection with hysteresis debounce and GPU profile restoration.
- **Decoupled Streaming & Low-VRAM CUDA Graph Switches**:
  - Unlocked dual CUDA Graph + sliding-window streaming for `Qwen3-TTS-12Hz-1.7B-Base` (`cuda-17`) on 8 GiB VRAM GPUs.
  - Hot-toggleable streaming playback without service restart; auto-restart on low-VRAM graph toggle.
- **GUI Settings Panel & Lifecycle Polish**:
  - Sidebar-accessible MCP App settings UI with light/dark theme support and live latency benchmark widget.
  - Silent `pythonw.exe` background launch (zero console/terminal popup).
  - Auto-cleanup of stale services/zombie `control` files and host-exit watchdog shutdown.

## 0.1.0

- Initial local HachiMic voice briefing MCP plugin (`hachimic_speak_brief`, `hachimic_status`).
