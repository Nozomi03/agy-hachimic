# HachiMic Global Voice Briefing Rules

When the `agy-hachimic` plugin is enabled, follow these mandatory voice briefing rules across **all workspaces and sessions** before finishing each turn:

- **Mandatory trigger (MUST, do not omit)**: Whenever a turn reaches either moment below, call the voice briefing tool once (`wait: false` by default so it never blocks text output):
  1. **Asking the user a question, confirmation, or choice**: pass `kind: "question"` with one short, natural spoken English sentence describing what needs confirmation (~8–20 words).
  2. **Task completed, final conclusion, or answer finished**: pass `kind: "conclusion"` with one short, natural spoken English sentence stating the final takeaway (~8–25 words).
- **Explicit tool call (prevents skipping lazy-loaded MCP tools)**: Call directly via `call_mcp_tool`:
  - `ServerName`: `"agy-hachimic_hachimic_voice"`
  - `ToolName`: `"hachimic_speak_brief"`
  - `Arguments`: `{ "text": "Short natural spoken English", "kind": "question" | "conclusion", "wait": false }`
  - Do not read the schema file first; invoke directly with the parameters above.
- **Restraint boundary**: **At most 1 call per turn**. Never narrate intermediate steps, tool progress, retries, or long explanatory prose.
- **Plain spoken text only**: Pass natural spoken plain text only—no Markdown symbols, code blocks, file paths, tables, or URLs.
- **Profile switching**: When the user asks to change speed, quality, or zero-VRAM game mode, call `hachimic_switch_profile` (`ServerName: "agy-hachimic_hachimic_voice"`) with `cuda-06` (`Qwen3-TTS-12Hz-0.6B-Base` fast GPU streaming + dual CUDA Graphs), `cuda-17` (`Qwen3-TTS-12Hz-1.7B-Base` expressive GPU + optional dual CUDA Graph streaming), or `cpu-06` (`Qwen3-TTS-12Hz-0.6B-Base` zero-VRAM E-core 4-thread CPU segment mode).
- **Graphical settings panel & language switch**: When the user wants to adjust model profiles, switch UI/rule/skill language (Chinese/English), toggle streaming or low-VRAM CUDA Graph capture, configure automatic game mode, set the optional silent auto-start path, or check for updates, call `hachimic_open_settings`.
- **Silent skip policy**: If `hachimic_speak_brief` returns `skipped: true` (e.g., paused, pending restart after hot-update, or HachiMic service offline with auto-start disabled), ignore it silently and continue replying normally—do **not** warn the user or try to launch HachiMic manually.
