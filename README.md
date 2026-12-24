# agy-hachimic（HachiMic Voice）

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows_10%2F11-0078D6.svg)](#环境与硬件支持)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A518-339933.svg)](#环境与硬件支持)
[![Native](https://img.shields.io/badge/Native-C%2B%2B20_%2FMT-659AD2.svg)](#环境与硬件支持)

**简体中文** | [English](./README.en.md)

为 **Google Antigravity** 打造的本地低延迟语音简报插件，底层由开源项目 **[Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic)**（基于 `Qwen3-TTS` 的本地语音合成与音色复刻引擎）驱动。如果觉得本插件对你有帮助，别忘了也去 **[上游 HachiMic 仓库](https://github.com/Hajimi0721owo/HachiMic)** 点一颗 ⭐ Star，支持原作者的开源工作！

> **还没安装过上游 HachiMic？** 不用提前手动折腾——把本插件交给 AI（Antigravity）安装时，**AI 会先主动询问你是否需要帮忙一起安装上游 HachiMic**，再一步步引导配置路径。

日常语音合成与设置面板仅访问本机 `127.0.0.1` 回环接口（零 CDN、零遥测；仅在安装/热更新拉取 `hachimic-native.exe`、点击「下载模型」或「检查更新」时联网）。**v0.5.0** 起，插件辅助组件（流式播放器、多屏游戏检测、`Stop` 钩子与 HTTP 播报）已全面重构为**纯 C++20 静态链接（`/MT`）单一可执行文件 `bin/hachimic-native.exe`**（仅依赖 6 个 Windows 系统 DLL，零第三方 DLL、本机无需安装 Python 3；TTS 推理仍由上游 HachiMic 的隔离便携环境管理）。

---

## 界面与演示

| 简体中文设置面板（`cuda-17` 省显存双图 + 流式） | 一键切换 English 界面（同步规则与技能） |
| :---: | :---: |
| <img src="./docs/images/panel-zh.jpg" alt="HachiMic 语音设置面板（简体中文）" width="420" /> | <img src="./docs/images/panel-en.jpg" alt="HachiMic Voice Settings Panel (English)" width="420" /> |

### 实机语音演示（含声音）

https://github.com/user-attachments/assets/479ee29c-e9e1-434c-a9d2-d00ae2bb87df

---

## 快速安装

### 方式一：发给 AI（Antigravity）自动安装（推荐）

复制下面这段话发给你的 Antigravity Agent：

```text
请帮我安装 Antigravity 插件 https://github.com/Nozomi03/agy-hachimic 。
先阅读仓库里的 INSTALL_FOR_AGENT.md，帮我检查 Node.js（>= 18）环境（插件辅助组件已是纯 C++ 原生 exe，无需本机预装 Python 3），并让我选择：
1) 帮我先安装上游 HachiMic（选此项后再问安装路径），
2) 使用本机已安装的上游 HachiMic（选此项后再问程序目录和 VOICE_HOME〔存放模型等数据的路径〕两个路径），或
3) 仅先安装插件本体。
安装脚本会自动从 GitHub Releases 下载并通过 SHA-256 校验 bin/hachimic-native.exe。
安装完成后运行 node tests/run-tests.mjs 自检（安装阶段不用下载模型，装完后我自己进设置面板下载）。
若需应用可选的 8 文件增强补丁，请先说明作用和还原方式，等我确认后再执行；
不要删除我的模型、私人音色或上传本地数据。
```

### 方式二：PowerShell 命令安装

```powershell
# 在线一键安装（自动校验 Node.js ≥ 18、保留已有 .data 配置并执行自检）
irm https://raw.githubusercontent.com/Nozomi03/agy-hachimic/main/install.ps1 | iex

# 本地克隆并预填上游路径（可选 -CreateVoiceHome / -ApplyPatch）
git clone https://github.com/Nozomi03/agy-hachimic.git
cd agy-hachimic
.\install.ps1 -HachiMicRoot "D:\HachiMic" -VoiceHome "D:\HachiMic-Data"

# 一键卸载（仅移除插件目录，不触碰模型与数据）
.\install.ps1 -Uninstall
```

> 安装完成后重启 Antigravity，点击左侧栏 **HachiMic 语音** 打开设置面板，在 **下载模型** 栏按需选择 `Qwen3-TTS-12Hz-0.6B-Base` / `Qwen3-TTS-12Hz-1.7B-Base`（国内推荐 `ModelScope`）即可。注意：上游 HachiMic 要求 **程序目录** 与 **数据目录 `VOICE_HOME`（存放模型、音色与运行环境等数据的路径）** 必须分开，不能相同或嵌套。

---

## 核心特性

- **纯 C++20 静态链接原生组件（`bin/hachimic-native.exe`）**：零壳、`/MT` 静态 CRT、`/guard:cf /sdl`、完整版本资源，仅依赖 6 个 Windows 系统 DLL；由 GitHub Actions 自动构建并附 `SHA256SUMS.txt` 与构建来源证明（Artifact Attestation），`install.ps1` 与热更新自动拉取并强制校验 SHA-256。
- **4 卡片内聚设置面板**：重构为「模型档位与加速控制」「语音播报与实时试听」「自动游戏模式」「启动方式与路径配置」4 张卡片；支持浅色/深色主题、一键 **打开工作室网页**、**检查更新**（更新后重启自动核验一次并收起提示横幅）。
- **中英文一键切换（EN / 中文）**：点击面板顶栏语言按钮，即时切换界面语言，并同步更新 `rules/AGENTS.md` 与 `skills/hachimic-voice/SKILL.md`。
- **低延迟流式 PCM 播放**：原生 C++ 直连回环 HTTP/1.1 + Windows CNG HMAC-SHA256 双向校验 + `winmm.dll`（`waveOut`）边算边播，告别冷启动 CLI。
- **三档模式 + 显存深度优化**：支持 `cuda-06`（`0.6B`）、`cuda-17`（`1.7B`）与 `cpu-06`（与 `cuda-06` 共用 `tts06` 模型）；提供**流式传输**、**省显存 CUDA Graph**、**PyTorch 分配器调优**（`PYTORCH_CUDA_ALLOC_CONF`）与可配置的**空闲自动释放显存**（`5 / 10 / 15 / 30` 分钟）。
- **播报模式与开口时机**：支持「AI 口语摘要（默认瘦身）」与「省流模式（纯 `Stop` 钩子，0 动态 Token / 0 额外模型往返）」，以及「边出字边播（异步）」与「整段文字全部生成完再播」（省流模式下自动联动锁定）。
- **多屏游戏模式 + 独立白名单弹窗**：支持 `PER_MONITOR_AWARE_V2` 混合 DPI、多屏 Z-order 全屏/无边框检测与**切后台 PID 粘滞保持**；点击「管理白名单」弹出独立弹窗，支持搜索、批量粘贴（自动补全 `.exe`）、单项移除与恢复默认。
- **全局 `Stop` 钩子兜底与低盘损**：`hooks.json` 直接调用 `./bin/hachimic-native.exe stop-hook` 无黑框兜底播报；简报采用 `temporary: true` + 纯内存传递（零 WAV、零 `%TEMP%` 堆积）。

---

## 环境与硬件支持

| 项目 | 要求 / 说明 |
| :--- | :--- |
| 操作系统与宿主 | Windows 10 / 11 x64 + Google Antigravity |
| Node.js | **≥ 18**（需在 `PATH` 中，供 MCP 服务端与自检脚本运行） |
| 原生组件 | `bin/hachimic-native.exe`（纯 C++20 静态 `/MT`，安装脚本/热更新自动从 GitHub Releases 下载并校验 `SHA256SUMS.txt`） |
| Python | **插件本体无需本机安装 Python**；TTS 推理仍使用上游 HachiMic 自动拉取的隔离便携 Python 环境 |
| 显卡 | **NVIDIA 显卡（CUDA 12.8）**：支持 `cuda-06` / `cuda-17` 流式与双 CUDA Graph；**AMD 显卡 / 无独显**：请选择 `cpu-06` 纯 CPU 整段模式（AMD GPU 暂不支持显卡加速） |
| CPU 绑核 | Intel 混合架构自动绑定能效核 4 线程与 `BelowNormal` 优先级；非混合架构自动跳过绑核 |

---

## 可选：上游 HachiMic 后端 8 文件增强补丁（作用与边界）

**先划清边界（纯可选 · 零侵入 · 可一键还原）：**

- **不打补丁也能用**：配合**原版上游 HachiMic** 即可正常使用基础播报、图形化设置面板、模型下载、省流模式与热更新。
- **环境变量显式开启（Opt-in）**：所有增强逻辑均由本插件启动服务时传入的环境变量按需开启；直接手动使用上游 HachiMic 工作室时**不改变上游默认行为**。
- **明确修改边界**：仅替换 `<HachiMic根目录>\studio\` 下以下 8 个 Python 源码文件，**绝不触碰**模型权重、私人音色、`VOICE_HOME`（存放模型等数据的路径）或便携 Python 运行时；本补丁为第三方按 [Apache-2.0](./LICENSE) 协议提供的可选增强（非上游官方版本，逐文件修改声明见 [NOTICE](./NOTICE)）。
- **安全可逆**：执行脚本前需先停止 HachiMic 服务，脚本自动将原文件备份为 `*.orig.bak`（不覆盖已有备份），随时可用 `-Revert` 一键恢复原版上游文件。

| # | 文件（`studio/` 下） | 做了什么修改 | 触发边界 / 开关 |
| :-: | :--- | :--- | :--- |
| 1 | `renders.py` | 给 `Job` 增加可选 `skip_asr` 字段，跳过阻塞 CPU 的 SenseVoice 听写校验，降低简报首包等待 | 仅 `transient=True` 临时简报生效，不影响工作室正常渲染 |
| 2 | `cuda_preview.py` | 将流式参考音长度下限放宽至 36 帧并左补零至窗口长度，让 4 秒 `kimi` 等短预设音色也能流式输出 | 仅作用于短参考音流式预览 |
| 3 | `server.py` | Windows 下通过 `OpenProcess` + `WaitForSingleObject` 监听父进程退出，自动停服并清理 `control` 标记 | 仅传入 `HACHIMIC_PARENT_PID` 时启用 |
| 4 | `cuda_predictor.py` | 扩展残差预测图捕获支持 `1b7`（`hidden_size=2048`），使 `1.7B` 模型可用 CUDA Graph | 仅 `VOICE_ENABLE_17B_GRAPH=1` 时启用 |
| 5 | `cuda_talker.py` | 参数化 `MainReplay` 的 `hidden_size` 与 `attention_limit`，跳过大显存池使 `1.7B` 双图可在 8 GiB 显存运行 | 仅 `VOICE_ENABLE_17B_GRAPH=1` / `VOICE_LOW_VRAM_GRAPH=1` 时启用 |
| 6 | `settings.py` | 当 `runtimes/cpu` 未安装时，允许 `cpu-06` 直接复用已有 `cu128` 便携环境，免重复下载整套运行时 | 仅 `VOICE_REUSE_CU128_FOR_CPU=1` 时启用 |
| 7 | `torch_engine.py` | Windows 下支持 CPU 线程数、Intel 混合架构能效核亲和性绑定（非混合架构自动跳过）与 `BelowNormal` 优先级 | 仅 `VOICE_CPU_THREADS` / `VOICE_CPU_ECORE_ONLY=1` / `VOICE_CPU_BELOW_NORMAL=1` 时启用 |
| 8 | `service.py` | 在 `/api/status` 中透出 `cuda_preview`、`low_vram_graph` 与 `cpu_tuning` 状态字段供设置面板显示 | 只读状态字段扩展，不改推理逻辑 |

```powershell
# 应用增强补丁（先停止 HachiMic 服务）
powershell -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\agy-hachimic\patches\apply-hachimic-enhancements.ps1" -HachiMicRoot "D:\HachiMic"

# 一键还原为原版上游文件
powershell -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\agy-hachimic\patches\apply-hachimic-enhancements.ps1" -HachiMicRoot "D:\HachiMic" -Revert
```

原版 vs 增强能力对比表详见 [patches/README.md](./patches/README.md)。

---

## 进阶说明（点击展开）

<details>
<summary><b>实测延迟参考（RTX 3070 8 GiB + i5-12600KF）</b></summary>

| 档位 / 方案 | 首包 PCM 延迟（热态） | RTF | 显存 / 资源占用 |
| :--- | ---: | ---: | :--- |
| `cuda-17` 优化前（无图 / 整段） | ~6,699 ms | 2.136 | — |
| `cuda-17` + 省显存双图 + 流式 | **610–637 ms** | **0.580–0.606** | 7,619 / 8,192 MiB VRAM |
| `cuda-06` + 省显存双图 + 流式 | **510–561 ms** | **0.479–0.538** | 5,534 / 8,192 MiB VRAM |
| `cpu-06` 零显存 E 核 4 线程（整段） | ~11.6–19.3 s | — | **0 MiB VRAM** · 4.3–5.8 GiB RAM |

</details>

<details>
<summary><b>LLM 额外 Token 开销说明（默认瘦身模式 vs 省流模式）</b></summary>

| 模式 | 常驻系统提示词（命中 Prompt Cache） | 每轮动态增量 | 额外 LLM 请求往返 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **AI 口语摘要（默认瘦身）** | ~380–560 tokens（瘦身规则 ~270–390 + 技能/懒加载索引 ~120–170，不含工具 Schema） | **~55–75 tokens**（已精简返回 `{"ok":true}`，无正文回显） | **+1 次 / 轮**（长会话主要为缓存重读） | 追求最自然的 AI 口语摘要、边出字边播与 `ask_question` 即时提醒 |
| **省流模式（纯 `Stop` 钩子）** | ~250–360 tokens（极简规则 ~130–195 + 索引） | **0 tokens** | **0 次** | 超长上下文项目或追求极致省额度（文字出完后由本地钩子截取播报） |

- **说明**：在「AI 口语摘要」模式下，选择「边出字边播」与「整段文字生成完再播」的 Token 开销相同，仅改变开口时机；设置面板内所有操作、本地 `Qwen3-TTS` 合成、流式播放、自动游戏检测与 `Stop` 钩子均在本地运行，**消耗 0 LLM Token**。

</details>

<details>
<summary><b>MCP 工具清单与自检测试</b></summary>

| 工具名 | 说明 |
| :--- | :--- |
| `hachimic_speak_brief` | 在询问或给出最终结论时异步播报简短口语；未运行且未开自启时静默跳过 |
| `hachimic_status` | 查询服务状态、当前档位、已安装模型、图捕获/绑核状态与可用音色 |
| `hachimic_switch_profile` | 在 `cuda-06`、`cuda-17`、`cpu-06` 间安全切换并自动清理旧服务 |
| `hachimic_open_settings` | 打开 HachiMic 语音图形化设置面板 |

运行零隐私自检：

```powershell
node tests/run-tests.mjs
```

</details>

---

## 协议与致谢

- 本项目基于 **[Apache License 2.0](./LICENSE)** 开源；修改版上游后端文件说明详见 [NOTICE](./NOTICE)。
- 致谢上游项目 **[Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic)** 及模型来源 `Qwen3-TTS-12Hz-0.6B-Base` / `Qwen3-TTS-12Hz-1.7B-Base`。
