---
name: agy-hachimic-dev
description: >-
  Use this skill when developing, debugging, testing, building, or syncing the
  agy-hachimic plugin repository itself (native C++ helper, GameModeController,
  Stop hook, upstream patches, bilingual UI/docs, or local plugin sync).
  Do NOT use for end-user voice configuration (use hachimic-voice instead).
---

# agy-hachimic Developer Runbook

## 1. Architecture & Product Invariants

- **Pure C++20 native helper ONLY**: `bin/hachimic-native.exe` (`--version`, `player`, `game-watcher`, `hook-speak`, `stop-hook`) has **no** Python/JS dual-mode fallback. Do not reintroduce retired helper scripts (`pcm-stream-player.py`, `game-watcher.py`, `hachimic-hook-speak.py`, `hachimic-stop-hook.mjs`, `python-resolver.mjs`).
- **Upstream boundary**: Do not modify upstream HachiMic code outside the optional documented `patches/` directory.
- **Naming & UX invariants**:
  - Sidebar display name stays **HachiMic 语音** / **HachiMic Voice**.
  - Model names omit the `Qwen/` prefix (`Qwen3-TTS-12Hz-0.6B-Base`, `Qwen3-TTS-12Hz-1.7B-Base`).
  - Whenever mentioning `VOICE_HOME` to users, explicitly note it stores models & data (`存放模型等数据的路径`).
  - Keep `install.ps1` pure ASCII.
  - Keep the repo's default `rules/AGENTS.md` on `zh-CN` (`ai` slim mode).
- **CI hygiene**: Never commit personal paths, `native/build/`, or `bin/` into Git.

## 2. Known Codebase Pitfalls

- **Runtime config path**: Antigravity launches the MCP server with `--data-dir <plugin_data_dir>`, not `<plugin>/.data/config.json`. Always pass `--data-dir <tmp>` in isolated MCP tests.
- **`handleSwitchProfile` error contract**: It returns `{ isError: true, payload: { error } }` rather than throwing. Any caller (such as `GameModeController._onProbeState`) must check `sw?.isError`, avoid setting `autoSwitched = true` before success, preserve/roll back `preGameProfile` cleanly, keep a failure backoff window, and never unconditionally clear `state.error` on routine polls.
- **Windows 11 fullscreen game detection**: Modern DX12/Vulkan, FSO, borderless-fullscreen games, and overlays frequently report `QUNS_BUSY (2)` rather than `QUNS_RUNNING_D3D_FULL_SCREEN (3)`. Keep `native/src/game_watcher.cpp` checking `rcMonitor` (not `rcWork`) against an excluded non-game app list with read-only APIs only.
- **Loopback mock E2E tests**: Never use `spawnSync` inside the same Node.js process serving an `http.createServer` mock—it deadlocks the event loop. Use async `spawn`.

## 3. Build, Verify & Local Sync Checklist

1. **Build native helper**: Configure & build `native/` in `Release` mode (CMake + MSVC `/MT`), copy `native/build/Release/hachimic-native.exe` to `bin/hachimic-native.exe`.
2. **Audit DLLs**: Run `dumpbin /dependents bin/hachimic-native.exe` and verify only OS DLLs (`WINMM.dll`, `WS2_32.dll`, `bcrypt.dll`, `SHELL32.dll`, `USER32.dll`, `KERNEL32.dll`).
3. **Run checks**: Run `node tests/run-tests.mjs` (must report `ALL OPEN-SOURCE CHECKS PASSED.`).
4. **Sync to installed plugin** (when requested):
   - Copy updated `bin/hachimic-native.exe` and `scripts/hachimic-mcp-server.mjs` (plus any changed UI/manifest files) into the user's installed `plugins/agy-hachimic/` directory while preserving `.data/` and `mcp_config.json`.
   - If the running `.exe` is locked, rename it to `hachimic-native.exe.old` before copying (never kill live processes).
   - Re-run `node tests/run-tests.mjs` inside the installed plugin directory and tell the user to restart Antigravity.
