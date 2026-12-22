---
name: hachimic-voice
description: Configure, troubleshoot, or manage the agy-hachimic (HachiMic Voice) local low-latency voice briefing plugin, including opening the sidebar settings panel, switching cuda-06 / cuda-17 / cpu-06 profiles, toggling English/Chinese, downloading models, silent auto-start, automatic game mode, hot updates, and common error fixes.
---

# HachiMic Voice (agy-hachimic) Skill

Follow these guidelines whenever the user asks to configure, switch models, troubleshoot, or manage the `agy-hachimic` plugin:

## Available Tools (MCP Server: `agy-hachimic_hachimic_voice`)

- `hachimic_open_settings`: Open the **HachiMic Voice** sidebar graphical settings panel (profiles, language switch, streaming/low-VRAM switches, game mode, paths, benchmark, and update checker).
- `hachimic_status`: Inspect local service status, active/installed profiles, CUDA Graph / CPU-tuning state, and available voices.
- `hachimic_switch_profile`: Safely switch between `cuda-06` (`Qwen3-TTS-12Hz-0.6B-Base` fast GPU streaming), `cuda-17` (`Qwen3-TTS-12Hz-1.7B-Base` expressive GPU), and `cpu-06` (zero-VRAM E-core 4-thread CPU segment mode).
- `hachimic_speak_brief`: Asynchronously speak a short plain-text briefing on questions (`kind: "question"`) or final conclusions (`kind: "conclusion"`).

## Key Rules & Troubleshooting

1. **Separate Directories**: Upstream HachiMic forbids `VOICE_HOME` (the directory storing models, voices, and runtime data—always clarify this purpose when mentioning `VOICE_HOME` to users) from being equal to or nested inside the program directory containing `launcher.py` / `voice.cmd` (use e.g. `D:\HachiMic` and `D:\HachiMic-Data`).
2. **Shared 0.6B Weights**: `cuda-06` and `cpu-06` share the same `tts06` (`Qwen3-TTS-12Hz-0.6B-Base`) model weights on NVIDIA GPU PCs—no duplicate storage.
3. **Hardware Support**: GPU streaming and dual CUDA Graphs require an NVIDIA GPU (CUDA 12.8). AMD GPUs and CPU-only machines should use the `cpu-06` profile.
4. **Python Runtime**: TTS inference strictly uses upstream HachiMic's isolated portable Python under `VOICE_HOME\runtimes\`. The 3 stdlib helper scripts reuse that runtime first and fall back to local Python 3 (skipping Microsoft Store `WindowsApps` stubs).
5. **Language Switch**: Click the `EN` / `中文` button in the settings panel topbar to switch the UI and sync both this `SKILL.md` and `rules/AGENTS.md` (takes full effect in new sessions or after reloading plugins).
6. **Hot Updates**: Clicking **Check Updates** in the topbar validates the archive, stops any running service/helpers, atomically replaces plugin files while preserving `.data/` and local paths, and prompts you to restart Antigravity.
7. **Briefing Mode & Speech Timing**: Supports "AI Spoken Summary" (default slim mode) and "Eco Mode" (Stop-hook only, zero dynamic tokens & zero extra model turns), plus "Speak While Generating (Async)" vs. "Wait Until Full Reply Finishes" (automatically locked in Eco Mode; syncs `rules/AGENTS.md` automatically).
