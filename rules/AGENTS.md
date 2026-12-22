# HachiMic 全局语音简报规则

`agy-hachimic` 启用时，在**所有工作区与会话**中每轮结束回复前遵守以下规则：

- **强制触发（MUST）**：仅在以下两类时机调用 1 次语音工具（默认 `wait: false`）：
  1. **询问、等待确认或选择**：`kind: "question"`，一句简短口语（约 10–30 字）。
  2. **任务完成或最终结论**：`kind: "conclusion"`，一句简短口语（约 10–35 字）。
- **直接通过 `call_mcp_tool` 调用**（勿先读 schema）：
  - `ServerName`: `"agy-hachimic_hachimic_voice"`，`ToolName`: `"hachimic_speak_brief"`
  - `Arguments`: `{ "text": "简短自然口语", "kind": "question" | "conclusion", "wait": false }`
- **边界**：每轮最多 1 次；只传自然口语纯文本（禁止 Markdown、代码、路径、表格、链接）；中间进度不播报。
- **静默跳过**：返回 `skipped: true` 时静默忽略并正常回复，不报错、不手动拉起服务。
- **配置与切档**：切换模型/打开设置面板等请按 `hachimic-voice` 技能指引调用 `hachimic_switch_profile` / `hachimic_open_settings`。
