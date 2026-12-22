# agy-hachimic (HachiMic Voice)

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows_10%2F11-0078D6.svg)](#environment--hardware-support)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A518-339933.svg)](#environment--hardware-support)
[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](#environment--hardware-support)

[简体中文](./README.md) | **English**

A local, low-latency voice briefing plugin for **Google Antigravity**, powered by the upstream open-source project **[Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic)** (a local `Qwen3-TTS` speech synthesis and voice-cloning studio). If you find this plugin helpful, please also consider leaving a ⭐ Star on the **[upstream HachiMic repository](https://github.com/Hajimi0721owo/HachiMic)** to support the original author!

> **Haven't installed upstream HachiMic yet?** No manual setup needed—when you hand this plugin to your AI agent (Antigravity) to install, **it will first ask whether you want it to install upstream HachiMic for you** and walk you through setting up the directories.

Daily synthesis and the settings UI talk strictly to `127.0.0.1` loopback (zero CDN, zero telemetry; outbound requests happen only when you click **Download Model** or **Check Updates**). Inference strictly uses upstream HachiMic's isolated portable Python runtime; helper scripts reuse that runtime first and fall back to your local Python 3 if missing.

---

## Quick Install

### Option 1: Let AI (Antigravity) Install It (Recommended)

Send this prompt to your Antigravity Agent:

```text
Please install the Antigravity plugin https://github.com/Nozomi03/agy-hachimic .
Read INSTALL_FOR_AGENT.md in the repo first, check my Node.js and Python 3 environment, and ask me to choose:
1) Install upstream HachiMic for me first (then ask where to install it),
2) Use an existing local HachiMic installation (then ask for both the program folder and VOICE_HOME — the directory storing models and data), or
3) Install the plugin body only for now.
Then run node tests/run-tests.mjs to verify (skip downloading models during install—I will download them inside the settings panel).
If you recommend applying the optional 8-file HachiMic backend patch, explain its benefits and revert command and wait for my confirmation first.
Do not delete my models, custom voices, or upload any local data.
```

### Option 2: PowerShell Installer

```powershell
# One-line install (checks Node.js >= 18, preserves .data config, runs self-tests)
irm https://raw.githubusercontent.com/Nozomi03/agy-hachimic/main/install.ps1 | iex

# Local install with pre-filled upstream paths (optional -CreateVoiceHome / -ApplyPatch)
git clone https://github.com/Nozomi03/agy-hachimic.git
cd agy-hachimic
.\install.ps1 -HachiMicRoot "D:\HachiMic" -VoiceHome "D:\HachiMic-Data"

# Clean uninstall (removes plugin folder only; never touches models or data)
.\install.ps1 -Uninstall
```

> Restart Antigravity after installing, open **HachiMic Voice** from the left sidebar, and download `Qwen3-TTS-12Hz-0.6B-Base` / `Qwen3-TTS-12Hz-1.7B-Base` from the **Download Model** bar. Upstream HachiMic requires the **program directory** and **`VOICE_HOME` data directory (where models, voices, and runtime data are stored)** to be separate (not identical or nested).

---

## Key Features

- **Sidebar GUI Settings Panel**: Adaptive light/dark theme, **Open Web Studio** button, and **Check Updates** modal with changelog preview, progress bar, stop-before-update safety, and restart reminder.
- **One-Click Language Switch (`EN` / `中文`)**: Toggle the panel between Simplified Chinese and English—automatically syncs `rules/AGENTS.md` and `skills/hachimic-voice/SKILL.md`.
- **Low-Latency Streaming PCM**: Direct loopback HTTP/1.1 + HMAC-SHA256 verification + persistent `winmm.dll` (`waveOut`) streaming playback with no cold CLI spawns.
- **Three Profiles + Decoupled Switches**: Switch between `cuda-06` (`0.6B`), `cuda-17` (`1.7B`), and `cpu-06` (shares `tts06` weights with `cuda-06` for zero extra disk usage). Toggle Streaming and Low-VRAM CUDA Graph independently.
- **Briefing Mode & Speech Timing**: Choose between "AI Spoken Summary" (default slim mode) and "Eco Mode" (Stop-hook only, 0 dynamic tokens / 0 extra model turns), plus "Speak While Generating (Async)" vs. "After Full Reply Finishes" (auto-locked in Eco Mode).
- **Automatic Game Mode**: Monitors D3D fullscreen and an editable process whitelist (with debounce) to switch to zero-VRAM `cpu-06` during games and restore your GPU profile afterward.
- **Global `Stop` Hook & Low Disk Wear**: `hooks.json` fallback with `ask_question` segment boundaries, zero-console `pythonw.exe`, `temporary: true` (zero WAV retention), and in-memory base64 handoff (zero `%TEMP%` files).

---

## Environment & Hardware Support

| Item | Requirement / Notes |
| :--- | :--- |
| OS & Host | Windows 10 / 11 x64 + Google Antigravity |
| Node.js | **≥ 18** on `PATH` |
| Python 3 | **3.10–3.12** recommended (inference uses upstream's portable runtime; helper scripts reuse it first and fall back to local Python 3 while skipping Microsoft Store stubs) |
| GPU | **NVIDIA GPU (CUDA 12.8)**: supports `cuda-06` / `cuda-17` streaming & dual CUDA Graphs. **AMD GPU / CPU-only**: use `cpu-06` whole-segment CPU mode (AMD GPU acceleration is not supported yet). |
| CPU Affinity | Intel hybrid CPUs automatically bind `cpu-06` to E-cores (4 threads, `BelowNormal`); non-hybrid CPUs skip affinity cleanly. |

---

## Advanced Details (Expandable)

<details>
<summary><b>Optional: 8-File HachiMic Backend Enhancement Patch</b></summary>

Stop the HachiMic service first (automatically backs up originals to `*.orig.bak`; see [patches/README.md](./patches/README.md)):

```powershell
# Apply patch
powershell -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\agy-hachimic\patches\apply-hachimic-enhancements.ps1" -HachiMicRoot "D:\HachiMic"

# Revert to upstream originals
powershell -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\agy-hachimic\patches\apply-hachimic-enhancements.ps1" -HachiMicRoot "D:\HachiMic" -Revert
```

Unlocks `skip_asr`, `kimi` short-reference streaming, `cuda-17` dual CUDA Graph + low-VRAM capture (fits 8 GiB VRAM), `cpu-06` `cu128` reuse + E-core binding, and `HACHIMIC_PARENT_PID` exit cleanup.

</details>

<details>
<summary><b>Benchmark Reference (RTX 3070 8 GiB + i5-12600KF)</b></summary>

| Profile / Setup | First-PCM Latency (Warm) | RTF | VRAM / Resource Usage |
| :--- | ---: | ---: | :--- |
| `cuda-17` baseline (no graph / segment) | ~6,699 ms | 2.136 | — |
| `cuda-17` + low-VRAM dual graph + stream | **610–637 ms** | **0.580–0.606** | 7,619 / 8,192 MiB VRAM |
| `cuda-06` + low-VRAM dual graph + stream | **510–561 ms** | **0.479–0.538** | 5,534 / 8,192 MiB VRAM |
| `cpu-06` 0-VRAM E-cores 4T (segment) | ~11.6–19.3 s | — | **0 MiB VRAM** · 4.3–5.8 GiB RAM |

</details>

<details>
<summary><b>LLM Token Overhead (Slim AI Mode vs. Eco Mode)</b></summary>

| Mode | Static System Prompt (Prompt-Cacheable) | Dynamic Per-Turn Delta | Extra LLM Round-Trip | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **AI Spoken Summary (Default Slim)** | ~380–560 tokens (slim rules ~270–390 + skill/lazy tool index ~120–170; no tool schemas) | **~55–75 tokens** (slim `{"ok":true}` reply, no text echo) | **+1 turn** (mostly prompt-cache reads) | Most natural AI-authored summaries, async speech while streaming, and instant `ask_question` alerts |
| **Eco Mode (Stop-Hook Only)** | ~250–360 tokens (minimal eco rules ~130–195 + index) | **0 tokens** | **0 turns** | Very long-context sessions or minimum quota usage (local Stop hook reads a reply excerpt after completion) |

- **Notes**: In AI Spoken Summary mode, "Speak While Generating" and "Wait Until Full Reply Finishes" have identical token usage—only speech timing differs. All GUI panel actions, local `Qwen3-TTS` synthesis, streaming playback, automatic game detection, and the `Stop` hook run 100% locally with **0 LLM tokens**.

</details>

<details>
<summary><b>MCP Tools & Self-Test</b></summary>

| Tool | Description |
| :--- | :--- |
| `hachimic_speak_brief` | Asynchronously speaks a short briefing on questions or final conclusions; skips silently if stopped and auto-start is off |
| `hachimic_status` | Reports service status, active/installed profiles, graph/CPU-tuning state, and voices |
| `hachimic_switch_profile` | Safely switches among `cuda-06`, `cuda-17`, and `cpu-06` with stale-service cleanup |
| `hachimic_open_settings` | Opens the graphical HachiMic Voice settings panel |

Run the portable self-test suite:

```powershell
node tests/run-tests.mjs
```

</details>

---

## License & Credits

- Licensed under **[Apache License 2.0](./LICENSE)**. See [NOTICE](./NOTICE) for modified upstream backend files.
- Built on **[Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic)** and upstream models `Qwen3-TTS-12Hz-0.6B-Base` / `Qwen3-TTS-12Hz-1.7B-Base`.
