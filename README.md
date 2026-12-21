# agy-hachimic（HachiMic Voice）— Antigravity 语音简报插件

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows_10%2F11-0078D6.svg)](#平台与硬件兼容)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A518-339933.svg)](#前置要求)
[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](#前置要求)

为 **Google Antigravity** 打造的本地 **HachiMic（哈基麦 / Qwen3-TTS）** 低延迟语音简报插件：通过回环 HTTP + `winmm.dll` 流式 PCM 实时播报，提供侧边栏图形化设置面板、三档模型/模式切换、自动游戏检测、无感自启与全局 `Stop` 钩子兜底播报。

> **本地推理 · 零遥测 · 零 CDN**：日常语音合成与设置面板仅访问 `127.0.0.1` 回环接口（仅在用户主动点击「下载模型」或「检查更新」时访问镜像源 / GitHub）；仓库本身不捆绑模型权重与 Python，推理严格使用上游 HachiMic 的隔离便携 Python 环境，插件辅助脚本优先复用该便携环境并在缺失时自动回退识别本机 Python 3。

---

## 快速安装

### 方式一：发一段话让 AI（Antigravity）帮你装（推荐）

把下面这段话直接发给你的 Antigravity Agent：

```text
请帮我安装 Antigravity 插件 https://github.com/Nozomi03/agy-hachimic 。
先阅读仓库里的 INSTALL_FOR_AGENT.md，帮我检查 Node.js 与 Python 3 环境，并给出选项让我选择：
1) 帮我先安装上游 HachiMic（选此项后再问我要安装到哪个路径），
2) 使用本机已安装的上游 HachiMic（选此项后再问我要程序目录和 VOICE_HOME 两个路径），或
3) 仅先安装插件本体。
然后安装插件本体并运行 node tests/run-tests.mjs 自检（安装阶段不用下载模型，装完后我自己进设置面板点下载）。
如果需要给 HachiMic 打可选的 8 文件增强补丁（1.7B 流式、省显存图捕获、cpu-06 能效核复用、退出联动清理），请先告诉我影响和还原方式，等我确认后再动手；
不要删除或改动我的模型、私人音色或上传任何本地数据。装好后告诉我如何打开设置面板下载模型并启用。
```

> **如果你已经装好上游 HachiMic 并想少聊一轮**：也可以直接在提示词开头附上两个路径（`VOICE_HOME` 使用默认路径 `%LOCALAPPDATA%\HachiMic` 时可删掉第二行）：
> ```text
> - HachiMic 程序目录：<含 launcher.py 和 voice.cmd 的文件夹路径>
> - HachiMic 数据目录：<自定义的 VOICE_HOME 路径，默认可删掉这行>
> ```

### 方式二：一条 PowerShell 命令安装

在 Windows PowerShell 中直接执行（自动校验 Node.js ≥ 18、下载最新代码、保留已有 `.data` 配置并自动跑自检）：

```powershell
irm https://raw.githubusercontent.com/Nozomi03/agy-hachimic/main/install.ps1 | iex
```

更喜欢先审阅再运行，也可以本地执行或附带参数：

```powershell
# 克隆后运行安装脚本（传入 -HachiMicRoot 会自动预填设置面板里的两个路径，可选 -VoiceHome 与 -ApplyPatch）
git clone https://github.com/Nozomi03/agy-hachimic.git
cd agy-hachimic
.\install.ps1
# .\install.ps1 -HachiMicRoot "D:\HachiMic" -VoiceHome "D:\HachiMic-Data" -ApplyPatch

# 一键卸载（仅移除插件目录，不触碰 HachiMic 模型与数据）
.\install.ps1 -Uninstall
```

> 安装过程**不会**下载模型；装好插件后重启 Antigravity，在左侧栏 **HachiMic 语音** 设置面板里按需一键下载模型即可。

---

## 核心特性

- **侧边栏图形化设置面板（MCP App）**
  - 直接从 Antigravity 左侧栏 **HachiMic 语音** 入口打开（同时支持右侧辅助面板与 `hachimic_open_settings` 工具），自适应浅色/深色主题。
  - 实时显示服务状态、CUDA Graph 激活状态、省显存图捕获状态、CPU 绑核信息及首包延迟测速结果；支持一键 **打开工作室网页**（直达上游 HachiMic 的音色复刻、逐句配音与 WAV/SRT 导出页面）与 **检查更新**（弹窗显示版本对比与更新日志，一键热更新并实时展示进度，完成后提示重启 Antigravity 客户端生效）。
- **低延迟直连流式播放**
  - 淘汰每次播报冷启动 Python CLI 的方式，改为直连回环 HTTP/1.1 + `/api/instance` HMAC-SHA256 校验 + `/api/stream/<id>` NDJSON 推送 + 常驻 `winmm.dll` (`waveOut`) PCM16 实时播放。
  - 临时简报跳过阻塞性的 CPU SenseVoice 听写校验（需配套增强补丁）。
- **三档模式自由切换 + 独立性能开关**
  - `cuda-06`：`Qwen3-TTS-12Hz-0.6B-Base`（GPU 极速流式 + 双 CUDA Graph，低显存占用）
  - `cuda-17`：`Qwen3-TTS-12Hz-1.7B-Base`（GPU 高表现力，配合增强补丁同样解锁双 CUDA Graph + 流式）
  - `cpu-06`：`Qwen3-TTS-12Hz-0.6B-Base`（与 `cuda-06` 共用同一份 `tts06` 模型，零重复占用；CPU 零显存整段合成模式，Windows 混合架构下自动绑定 Intel 能效核 4 线程、`BelowNormal` 优先级；仅无 NVIDIA 独显电脑需单独选装 `cpu-06` 运行环境）
  - **流式传输**（热切换，无需重启）与 **省显存版图捕获**（自动重启生效）独立解耦，不再捆绑在模型选择中。
- **自动游戏检测与显存让渡**
  - 通过 `SHQueryUserNotificationState`（D3D 全屏独占）+ `CreateToolhelp32Snapshot` 进程白名单（可编辑）检测游戏状态，带迟滞防抖（连续命中切换、连续未命中恢复）。
  - 检测到游戏自动从 GPU 档位切至 `cpu-06` 释放显存，退出游戏后自动恢复原有 GPU 档位。
- **无感自启、零黑框与干净生命周期**
  - 提供独立的 **随 Antigravity 启动自动拉起服务** 开关（默认关闭并显示 **一键启动服务** 按钮；开启后自动隐藏手动启动按钮，随 Antigravity 静默拉起）。
  - 全程使用 GUI 子系统 `pythonw.exe`，杜绝 Windows 11 终端黑框弹窗。
  - 切换模型或启动前自动清理残留服务与僵尸 `control` 标记；关闭 Antigravity 时自动联动终止服务与辅助进程（含 `SIGKILL` 父进程内核监听兜底）。
- **全局 `Stop` 生命周期钩子兜底**
  - 通过根目录 `hooks.json` 在所有工作区与顶层会话每轮回答结束时触发，避免模型漏调懒加载 MCP 工具。
  - 智能防重播（已调 `hachimic_speak_brief` 自动跳过）、自动跳过后台子代理、支持 `ask_question` 交互卡片分段界线（卡片前提问播报不会屏蔽卡片后的结论兜底），并按 `conversationId + step_index` 去重。

---

## 实测参考数据

测试环境：`Windows 11 x64` · `Intel Core i5-12600KF`（P-cores 0–11，E-cores 12–15）· `32 GB RAM` · `RTX 3070 8 GiB`（Ampere SM 8.6）

| 档位 / 方案 | 首包 PCM 延迟（热态） | RTF | 显存 / 资源占用 |
| :--- | ---: | ---: | :--- |
| `cuda-17` 优化前（无图 / 整段） | ~6,699 ms | 2.136 | — |
| `cuda-17` + 省显存双图 + 流式 | **610–637 ms** | **0.580–0.606** | 7,619 / 8,192 MiB VRAM |
| `cuda-17` 关闭流式（整段） | ~1,999 ms | 0.510 | 7,619 / 8,192 MiB VRAM |
| `cuda-06` + 省显存双图 + 流式 | **510–561 ms** | **0.479–0.538** | 5,534 / 8,192 MiB VRAM（剩余 ~2.5 GiB） |
| `cpu-06` 零显存 E 核 4 线程（整段） | ~11.6–19.3 s | — | **0 MiB VRAM** · 4.3–5.8 GiB RAM · 仅占用 E 核 |

> 注：以上数据为单机实测参考，实际延迟取决于显卡算力、CPU 架构及合成文本长度。

---

## 平台与硬件兼容

| 组件 | 平台要求 | 备注 |
| :--- | :--- | :--- |
| MCP Server & `Stop` 钩子 | Windows 10/11（Node.js ≥ 18） | 核心逻辑跨平台，音频播报与游戏检测当前为 Windows 专属 |
| 流式 PCM 播放器（`pcm-stream-player.py`） | Windows 10/11（Python 3） | 使用 `winmm.dll` (`waveOut`) |
| 自动游戏检测（`game-watcher.py`） | Windows 10/11（Python 3） | 使用 `SHQueryUserNotificationState` + 进程快照 |
| 零黑框启动 | Windows 10/11 | 优先使用 HachiMic 便携环境或本机 Python 3 自带的 `pythonw.exe` |
| GPU 双 CUDA Graph | NVIDIA Ampere 等兼容显卡 | 8 GiB 显存建议开启“省显存版图捕获” |
| CPU 能效核绑定 | Intel 混合架构 CPU | 非混合架构（如普通 AMD / 全大核 CPU）会自动跳过亲和性绑核，仅生效线程数与 `BelowNormal` 优先级 |

---

## 前置要求

1. **Google Antigravity**（支持全局插件、MCP Apps 与 `hooks.json`）
2. **Node.js ≥ 18**（需在 `PATH` 中可用）
3. **[Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic)** 已在本机完成安装并至少下载好一个 TTS 模型（如 `cuda-06` 或 `cuda-17`）
4. **Python 3 环境支持（推荐 3.10–3.12）**：插件的流式 PCM 播放器、自动游戏检测与 `Stop` 钩子兜底脚本均需 Python 3 环境运行（优先自动复用上游 HachiMic 通过面板「下载模型」拉取的隔离便携 Python；若尚未安装上游便携环境，会自动回退识别本机已安装的 Python 3 并跳过 Microsoft Store 占位符；TTS 推理本身严格使用上游 HachiMic 隔离环境）。

---

## 首次配置与可选增强补丁

### 1. （推荐）应用可选 HachiMic 后端增强补丁

如果使用方式一/二时尚未应用增强补丁，且希望启用 `1.7B` 双 CUDA Graph、省显存图捕获、短参考音流式、`skip_asr`、`cpu-06` 复用 `cu128` 以及父进程退出联动清理，请先停止 HachiMic 服务，再执行：

```powershell
powershell -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\agy-hachimic\patches\apply-hachimic-enhancements.ps1" -HachiMicRoot "C:\path\to\HachiMic"
```

详见 [patches/README.md](./patches/README.md)（支持 `-Revert` 一键还原）。

### 2. 图形化设置面板首次配置与下载模型

1. 重启 Antigravity（或在插件管理中启用 `agy-hachimic`），点击左侧栏的 **HachiMic 语音** 打开设置面板。
2. （可选）填入 **HachiMic 安装路径**（包含 `launcher.py` / `voice.cmd` 的目录）以启用无感自启；留空则保持手动启动模式。
3. 检查 **数据目录（VOICE_HOME）**：留空时默认遵循 HachiMic 官方路径（Windows 为 `%LOCALAPPDATA%\HachiMic`，若存在旧版则沿用 `Voice Studio`）；如你自定义了位置，**上游 HachiMic 强制要求「程序目录」与「数据目录 `VOICE_HOME`」必须是两个独立目录，不能相同或嵌套**（例如程序放 `D:\HachiMic`，数据放 `D:\HachiMic-Data`）。
4. 在模型卡片下方的 **下载模型** 栏选择要下载的模型（`Qwen3-TTS-12Hz-0.6B-Base` / `Qwen3-TTS-12Hz-1.7B-Base` / 两个 GPU 模型都下载 / `cpu-06` 仅无独显电脑）和镜像源（推荐 `ModelScope` 国内镜像），点击 **下载模型**。后台会自动调用上游 `voice.cmd` 并实时显示日志进度，支持随时取消。
5. 点击 **保存配置**，然后用底部延迟测速按钮验证流式播报。

### 3. 进阶：命令行下载或绑定已有模型

除了直接在设置面板点 **下载模型** 外，也可以用上游 HachiMic 自带的 `voice.cmd`（国内网络可加 `--source modelscope`）或手动只读绑定：

```powershell
.\voice.cmd install --profile cuda-06 --yes   # 下载 Qwen3-TTS-12Hz-0.6B-Base（GPU，含 cpu-06 共用）
.\voice.cmd install --profile cuda-17 --yes   # 下载 Qwen3-TTS-12Hz-1.7B-Base（GPU）
.\voice.cmd install --profile cpu-06  --yes   # 仅无 NVIDIA 独显电脑选用
# 或手动下载后绑定：.\voice.cmd bind tts06 "<目录>" / .\voice.cmd bind tts "<目录>"
```

---

## 可用 MCP 工具

| 工具名 | 说明 |
| :--- | :--- |
| `hachimic_speak_brief` | 在询问用户（`kind: "question"`）或给出最终结论（`kind: "conclusion"`）时异步播报简短口语；未启动且未配自启时静默跳过 |
| `hachimic_status` | 查询本地 HachiMic 服务运行状态、当前模型档位、已安装模型、CUDA Graph / CPU 绑核状态与可用音色 |
| `hachimic_switch_profile` | 在 `cuda-06`、`cuda-17`、`cpu-06` 之间安全切换（自动清理旧服务并拉起新服务） |
| `hachimic_open_settings` | 打开 HachiMic 图形化设置面板 |

---

## 运行自检测试

```powershell
node tests/run-tests.mjs
```

测试脚本会校验：
1. `plugin.json` / `mcp_config.json` / `hooks.json` 结构完整性；
2. JavaScript / Python 语法检查；
3. 零个人硬编码路径扫描；
4. `Stop` 钩子 5 大场景（防重播、子代理跳过、Markdown 清洗兜底播报、重复步骤去重、`ask_question` 分段界线）。

---

## 隐私、存储与硬盘保护

- 日常语音合成请求严格走本机 `127.0.0.1` 回环连接，并执行 HachiMic `/api/instance` HMAC-SHA256 双向校验；仅在用户主动点击「下载模型」或「检查更新 / 热更新」时才会访问对应的镜像源或 GitHub。
- 设置面板完全离线自包含，**无任何外部 CDN、统计埋点或后台静默联网**。
- **不堆积语音记录**：所有简报均以 `temporary: true` 提交，音频仅保留在内存中流式播放（`takes/` 目录零 WAV 落盘），完成后 5 分钟自动清理内存对象。
- **零临时文件与极低 SSD 读写**：`Stop` 钩子通过环境变量 `HACHIMIC_HOOK_PAYLOAD_B64` 纯内存传递载荷（零 `%TEMP%` 写入）；去重状态 `stop-hook-state.json` 仅保留最近 100 条会话 ID；`config.json` 带 `mtime/size` 内存缓存；游戏检测后台巡检无状态变化时零磁盘读取，无周期性日志写入。
- 运行时配置保存在 Antigravity 的 `${PLUGIN_DATA}/config.json` 中，不污染仓库目录。

---

## 致谢与协议

- 本项目基于 **[Apache License 2.0](./LICENSE)** 开源。
- 依赖与致谢：[Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic)（Apache-2.0），以及上游模型来源 `Qwen3-TTS-12Hz-0.6B-Base`、`Qwen3-TTS-12Hz-1.7B-Base` 与可选听写模型 `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`。
- `patches/hachimic-studio/studio/` 中的 8 个修改版后端文件遵循 Apache-2.0 第 4 条要求，已在 [NOTICE](./NOTICE) 中完整列明改动说明。
