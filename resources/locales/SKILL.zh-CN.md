---
name: hachimic-voice
description: 配置、排查或管理 agy-hachimic（HachiMic 语音）本地低延迟语音简报插件，包括打开侧边栏设置面板、切换 cuda-06 / cuda-17 / cpu-06 档位、中英文切换、下载模型、配置无感自启、自动游戏模式、热更新与常见报错排查。
---

# HachiMic 语音（agy-hachimic）使用技能

当用户询问如何配置、切换模型、排查报错或管理 `agy-hachimic` 插件时，遵循以下指引：

## 常用工具（MCP Server: `agy-hachimic_hachimic_voice`）

- `hachimic_open_settings`：打开左侧栏 **HachiMic 语音** 图形化设置面板（管理模型、语言切换、流式/省显存开关、游戏模式、路径配置、测速与检查更新）。
- `hachimic_status`：查看本地服务运行状态、当前与已安装模型档位、CUDA Graph / CPU 绑核状态与可用音色。
- `hachimic_switch_profile`：安全切换至 `cuda-06`（`Qwen3-TTS-12Hz-0.6B-Base` GPU 极速流式）、`cuda-17`（`Qwen3-TTS-12Hz-1.7B-Base` GPU 高表现力）或 `cpu-06`（`0` 显存能效核 4 线程整段模式）。
- `hachimic_speak_brief`：在询问（`kind: "question"`）或最终结论（`kind: "conclusion"`）时异步播报简短口语。

## 关键规范与排查要点

1. **目录分离红线**：上游 HachiMic 强制要求程序目录（含 `launcher.py` / `voice.cmd`）与数据目录 `VOICE_HOME`（存放模型、音色等数据的路径；向用户提及 `VOICE_HOME` 时务必备注此用途）独立，不能相同或嵌套（如 `D:\HachiMic` 与 `D:\HachiMic-Data`）。
2. **模型共享**：`cuda-06` 与 `cpu-06` 共用同一份 `tts06`（`Qwen3-TTS-12Hz-0.6B-Base`）权重，NVIDIA 显卡电脑无需重复下载。
3. **硬件兼容**：GPU 流式与双 CUDA Graph 仅支持 NVIDIA 显卡（CUDA 12.8）；AMD 显卡或无独显电脑请选择 `cpu-06` 档位。
4. **Python 环境**：TTS 推理严格使用上游 HachiMic 在 `VOICE_HOME\runtimes\` 下的隔离便携 Python；插件的 3 个标准库辅助脚本优先复用该环境，缺失时自动回退识别本机 Python 3（跳过 `WindowsApps` 占位符）。
5. **语言切换**：在设置面板顶栏点击 `EN` / `中文` 按钮可同步切换面板界面、本 `SKILL.md` 与 `rules/AGENTS.md`（重载插件或新开会话后规则完全生效）。
6. **热更新与停服**：点击面板顶栏「检查更新」可在校验通过后自动停止旧服务并原子覆盖插件文件（保留 `.data/` 与本机路径），完成后重启 Antigravity 生效。
7. **播报模式与开口时机**：支持「AI 口语摘要（默认瘦身）」与「省流模式（纯 Stop 钩子，0 动态 Token 与 0 额外请求）」，以及「边出字边播（异步）」与「整段文字生成完再播」；开启省流模式时开口时机自动锁定为后者，并自动同步 `rules/AGENTS.md`。
