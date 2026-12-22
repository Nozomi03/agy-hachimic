# HachiMic 全局语音简报规则

当 `agy-hachimic` 插件处于启用状态时，在**所有工作区与全部会话**中，每轮结束回复前必须遵守以下强制播报规则：

- **强制触发（MUST，不得省略）**：只要本轮属于以下两个时机之一，**必须**调用一次语音播报工具（默认 `wait: false`，异步不阻塞文字回复）：
  1. **需要询问用户、等待确认或做选择时**：传 `kind: "question"`，用一句简短口语说明需要用户确认的事项（约 10–30 字）。
  2. **任务完成、得出最终结论或回答完毕时**：传 `kind: "conclusion"`，用一句简短口语播报最终结论（约 10–35 字）。
- **明确调用方式（防懒加载漏调）**：该工具属于懒加载 MCP 工具，请直接通过 `call_mcp_tool` 调用：
  - `ServerName`: `"agy-hachimic_hachimic_voice"`
  - `ToolName`: `"hachimic_speak_brief"`
  - `Arguments`: `{ "text": "简短自然口语", "kind": "question" | "conclusion", "wait": false }`
  - 不必先额外读 schema 文件，直接按上述参数发起即可。
- **克制边界**：**每轮最多调用 1 次**；中间执行步骤、工具调用进度、重试过程、纯解释性长文一律**不要播报**。
- **文本要求**：只传入自然口语纯文本，禁止包含 Markdown 符号、代码块、文件路径、表格或链接。
- **档位切换**：当用户要求切换速度、音质或游戏零显存模式时，通过 `call_mcp_tool` 调用 `hachimic_switch_profile`（`ServerName: "agy-hachimic_hachimic_voice"`），在 `cuda-06`（`Qwen3-TTS-12Hz-0.6B-Base` GPU 极速流式 + 双 CUDA Graph）、`cuda-17`（`Qwen3-TTS-12Hz-1.7B-Base` GPU 高表现力 + 可选双 CUDA Graph 流式）与 `cpu-06`（`Qwen3-TTS-12Hz-0.6B-Base` CPU 零显存能效核 4 线程整段模式）之间切换。
- **图形化设置面板与语言切换**：当用户想通过图形界面切换模型档位、中英文语言（同步切换本规则与技能文档）、开关流式传输/省显存版图捕获、配置自动游戏检测、设置无感启动安装路径或检查更新时，调用 `hachimic_open_settings` 打开设置面板。
- **静默跳过策略**：如果 `hachimic_speak_brief` 返回 `skipped: true`（例如已暂停、等待更新重启，或本地 HachiMic 服务未启动且未配置无感自启路径），请直接静默忽略并正常输出文字回复，**不要**报错提醒，也**不要**自动尝试手动启动 HachiMic 服务。
