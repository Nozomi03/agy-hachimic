# HachiMic Global Voice Briefing Rules

While `agy-hachimic` is enabled, follow these rules across **all workspaces and sessions** before finishing each turn:

- **Mandatory trigger (MUST)**: Call once (`wait: false`) only on:
  1. **Questions / confirmations / choices**: `kind: "question"`, one short natural sentence (~8–20 words).
  2. **Completed tasks / final conclusions**: `kind: "conclusion"`, one short natural sentence (~8–25 words).
- **Invoke directly via `call_mcp_tool`** (do not read the schema first):
  - `ServerName`: `"agy-hachimic_hachimic_voice"`, `ToolName`: `"hachimic_speak_brief"`
  - `Arguments`: `{ "text": "Short natural spoken English", "kind": "question" | "conclusion", "wait": false }`
- **Limits**: At most 1 call per turn; plain spoken text only (no Markdown, code, paths, tables, or URLs); never narrate intermediate steps.
- **Silent skip**: If `skipped: true` is returned, ignore silently and reply normally—do not warn or launch HachiMic manually.
- **Settings & profiles**: When the user asks to switch profiles or open settings, follow the `hachimic-voice` skill (`hachimic_switch_profile` / `hachimic_open_settings`).
