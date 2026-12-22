# HachiMic 语音简报规则（省流模式）

当前已开启 **省流模式（纯 Stop 钩子播报）**：

- **不要主动调用** `hachimic_speak_brief`；每轮文字回复生成完毕后，由本地 `Stop` 钩子自动截取简短摘要播报，实现零动态 Token 与零额外模型请求。
- 仅当用户主动要求切换模型档位、查看状态或打开设置面板时，按 `hachimic-voice` 技能调用 MCP 服务 `"agy-hachimic_hachimic_voice"` 的对应工具（`hachimic_switch_profile` / `hachimic_status` / `hachimic_open_settings`）。
