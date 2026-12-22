# HachiMic Voice Briefing Rules (Eco Mode)

**Eco Mode (Stop-Hook Only)** is active:

- **Do NOT proactively call** `hachimic_speak_brief`. After your reply finishes, the local `Stop` hook automatically speaks a brief excerpt with zero dynamic tokens and zero extra model turns.
- Only when the user explicitly asks to switch profiles, check status, or open settings, follow the `hachimic-voice` skill using MCP server `"agy-hachimic_hachimic_voice"` (`hachimic_switch_profile` / `hachimic_status` / `hachimic_open_settings`).
