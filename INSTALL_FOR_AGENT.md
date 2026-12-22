# INSTALL_FOR_AGENT.md — AI 自动化安装指南

当你（AI / Antigravity Agent）收到用户关于安装 `agy-hachimic` 的请求时，请严格按以下步骤执行，保持操作透明、可回滚且尊重本机隐私。

## 1. 环境预检与上游 HachiMic 确认（先查后问）

1. 确认系统为 **Windows 10/11**（当前流式播放器、自动游戏检测与 `pythonw.exe` 无黑框启动均为 Windows 实现）。
2. 检查 Node.js 版本（要求 **≥ 18**）：
   ```powershell
   node -v
   ```
   若缺失或版本过低，请提示用户先安装 Node.js LTS 再继续。
3. **Python 环境预检（按需探测，不强迫全局安装）**：
   - **推理服务**（`launcher.py serve`）：严格使用上游 HachiMic 在 `VOICE_HOME\runtimes\` 下自动拉取的隔离便携 Python，**不要**改用用户全局 Python 以免版本/CUDA 冲突。
   - **插件轻量辅助脚本**（流式播放、游戏检测、`Stop` 钩子兜底）：仅依赖 Python 标准库，会按「`VOICE_HOME\tools\cli` → `VOICE_HOME\runtimes\cu128` / `cpu` → 本机系统 Python 3」自动回退识别。
   - 预检时顺便探测本机是否已有 HachiMic 便携 Python 或真实的系统 Python 3（避开 Windows Store 占位符 `WindowsApps\python.exe`）：
     ```powershell
     py -3 --version 2>$null; if ($LASTEXITCODE -ne 0) { python --version 2>$null }
     ```
   - 若已检测到其一：直接说明将优先复用该环境，继续下一步。
   - 若两者均未检测到：向用户说明在设置面板点击「下载模型」时上游会自动拉取隔离便携 Python（零污染），并通过 `ask_question`（其他客户端使用编号列表）询问：
     1. `无需单独安装，稍后通过 HachiMic 面板「下载模型」自动拉取隔离便携环境（推荐）`
     2. `顺便帮我安装系统 Python 3（如 winget install Python.Python.3.12）`
4. **向用户提供选项确认上游 HachiMic 处理方式**（在 Antigravity 中优先调用 `ask_question` 弹出可点击选项卡片；其他客户端使用编号列表询问。如果用户已在首条消息里直接提供了路径，可跳过本问直接核验路径）：
   - **问题**：是否需要先帮你安装上游 HachiMic（[Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic)）？
   - **选项**：
     1. `帮我先安装上游 HachiMic`
     2. `使用本机已安装的上游 HachiMic`
     3. `暂不处理上游，仅先安装 agy-hachimic 插件本体`
5. **按用户选择继续追问路径**：
   - **分支 A（选择「帮我先安装上游 HachiMic」）**：
     - 向用户追问一个 **HachiMic 程序安装路径**（例如 `D:\Tools\HachiMic`；并明确提醒：**上游 HachiMic 强制要求「程序目录」与「数据目录 `VOICE_HOME`（存放模型、音色与运行环境等数据的路径）」必须是两个独立目录，不能相同或嵌套**，例如程序放 `D:\HachiMic`，数据放 `D:\HachiMic-Data` 或保持默认 `%LOCALAPPDATA%\HachiMic`）。
     - 拿到路径后，克隆（无 `git` 时下载 ZIP 解压）`https://github.com/Hajimi0721owo/HachiMic` 到目标目录，确认存在 `launcher.py` 和 `voice.cmd`。
     - 接着先探测本机是否已存在 `%LOCALAPPDATA%\Voice Studio`（含 `settings.json` 或 `voices\`）或 `%LOCALAPPDATA%\HachiMic`（含 `settings.json`、`models\` 或 `runtimes\`）：
       - **若已存在**：向用户确认是否沿用该已有数据目录（避免重复下载模型或丢失音色）。
       - **若均不存在（触发 `<HachiMic根目录>-Data` 兜底建议时）**：**严禁静默假设或擅自创建目录**，必须按交互规范询问用户（在 Antigravity 中调用 `ask_question` 弹出选项卡片；其他客户端使用编号列表）：
         1. `帮我创建并使用 <HachiMic根目录>-Data（推荐，与程序目录独立，不占系统盘）`
         2. `使用上游默认路径 %LOCALAPPDATA%\HachiMic`
         3. `我自己指定其他 VOICE_HOME（存放模型等数据的路径）`
       - 等用户确认后再进入第 2 步（若用户选了选项 1 或指定了需要新建的目录，传入 `-VoiceHome "<确认路径>" -CreateVoiceHome`；**安装阶段不要下载模型**，留到安装完成后引导用户在设置面板里下载）。
   - **分支 B（选择「使用本机已安装的上游 HachiMic」）**：
     - 向用户追问所需的 **两个路径**：
       1. **HachiMic 程序目录**（含 `launcher.py` 和 `voice.cmd`）
       2. **HachiMic 数据目录 `VOICE_HOME`（存放模型、音色等数据的路径）**（若沿用上游默认 `%LOCALAPPDATA%\HachiMic` 可直接回复「默认」）
     - 校验目录有效性（存在 `launcher.py` / `voice.cmd`）：
       - 若用户同时提供了有效且不与程序目录相同/嵌套的 `VOICE_HOME`，直接校验后继续。
       - 若用户**只提供了程序目录、省略了 `VOICE_HOME`，或给出的 `VOICE_HOME` 不存在 / 与程序目录相同或嵌套**：先探测本机是否已有 `%LOCALAPPDATA%\Voice Studio` 或 `%LOCALAPPDATA%\HachiMic`：
         - **若已存在**：向用户确认沿用该已有目录（保留现有模型与音色）。
         - **若均不存在（或与程序目录冲突，触发 `<HachiMic根目录>-Data` 兜底建议）**：**严禁静默创建或擅自决定**，必须按交互规范询问用户（Antigravity 中调用 `ask_question`；其他客户端用编号列表）：
           1. `帮我创建并使用 <HachiMic根目录>-Data（推荐，与程序目录独立，不占系统盘）`
           2. `使用上游默认路径 %LOCALAPPDATA%\HachiMic`
           3. `我自己指定其他 VOICE_HOME（存放模型等数据的路径）`
     - 等用户确认后再继续第 2、3、4 步（若用户选择由你创建目录，安装时传入 `-VoiceHome "<确认路径>" -CreateVoiceHome`；**安装阶段不要下载模型**）。
   - **分支 C（选择「暂不处理上游，仅先安装插件本体」）**：
     - 直接执行第 2 步（安装插件本体）与第 4 步（运行自检），跳过第 3 步（后端补丁）。

## 2. 安装插件本体

目标目录：`"$HOME\.gemini\config\plugins\agy-hachimic"`

优先使用仓库自带的 `install.ps1`（自动排除 `.git`/`.data`/`__pycache__`，升级时保留已有 `.data` 配置；**传入 `-HachiMicRoot` 与可选 `-VoiceHome` 后，会自动根据上游目录结构预填已安装插件的 `mcp_config.json`，并防止两个目录相同或嵌套**）：

- 若已在本地克隆/解压仓库：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -HachiMicRoot "<HachiMic根目录>" -VoiceHome "<数据目录>"
  ```
- 若直接从 GitHub 安装：
  ```powershell
  git clone --depth 1 https://github.com/Nozomi03/agy-hachimic.git "$env:TEMP\agy-hachimic-src"
  powershell -ExecutionPolicy Bypass -File "$env:TEMP\agy-hachimic-src\install.ps1" -HachiMicRoot "<HachiMic根目录>" -VoiceHome "<数据目录>"
  Remove-Item "$env:TEMP\agy-hachimic-src" -Recurse -Force
  ```

> 说明：
> - 如果是分支 C（未提供上游路径），直接省略 `-HachiMicRoot` 和 `-VoiceHome` 即可。
> - 向用户说明或追问 `VOICE_HOME` 时，请明确备注这是**存放模型等数据的路径**。
> - 如果用户只提供了程序目录而未指定 `VOICE_HOME`：
>   - 若本机已探测到 `%LOCALAPPDATA%\Voice Studio` 或 `%LOCALAPPDATA%\HachiMic`，向用户确认后沿用并传入 `-VoiceHome`。
>   - 若均不存在（或触发 `<HachiMic根目录>-Data` / 路径冲突兜底建议），**必须按交互规范询问用户（Antigravity 中调用 `ask_question` 弹出选项卡片；其他客户端使用编号列表）是否由你创建 `<HachiMic根目录>-Data`**（或改用 `%LOCALAPPDATA%\HachiMic` / 自定义路径）；仅在用户确认后才传入 `-VoiceHome "<确认路径>"`（需要代建目录时同时加 `-CreateVoiceHome`）。
> - 若用户未指定安装路径，请勿擅自删除旧插件或用户的数据目录。

## 3. （可选，需先征得用户确认）应用 HachiMic 后端增强补丁

如果已找到本地 HachiMic 目录，向用户简明说明可选补丁的作用与回滚方式，**等用户确认后再执行**：

- 解锁能力：`skip_asr` 跳过阻塞听写、`kimi` 短参考音流式、`cuda-17`（`Qwen3-TTS-12Hz-1.7B-Base`）双 CUDA Graph + 省显存图捕获（8 GiB 显卡可用）、`cpu-06` 复用 `cu128` + Intel 能效核绑定、`HACHIMIC_PARENT_PID` 父进程退出自动清理。
- 安全机制：脚本自动把原文件备份为 `*.orig.bak`（不会覆盖已有备份），随时可用 `-Revert` 一键还原。
- 执行前确认 HachiMic 服务已停止：
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\agy-hachimic\patches\apply-hachimic-enhancements.ps1" -HachiMicRoot "<HachiMic根目录>"
  ```

## 4. 自检验证

运行插件自带的零隐私自检测试（`install.ps1` 默认也会自动执行）：

```powershell
node "$HOME\.gemini\config\plugins\agy-hachimic\tests\run-tests.mjs"
```

确认全部显示 `[PASS]`（JSON 清单与 MCP 命名空间、JS/Python 语法、零硬编码个人路径、PowerShell 脚本语法、`Stop` 钩子 5/5 场景）。

## 5. 收尾告知用户

用简短清晰的语言回复用户：
1. 插件安装位置与自检结果；
2. 后端增强补丁是否已应用（如已应用，注明 `HachiMic根目录` 与 `-Revert` 还原命令）；
3. 下一步操作：**重载插件或重启 Antigravity** → 点击左侧栏 **HachiMic 语音** 打开图形化设置面板 → 若安装时已传入上游路径，两个路径已自动预填并校验完毕（默认保持手动启动模式），直接确认无误后在面板 **下载模型** 栏选择 `Qwen3-TTS-12Hz-0.6B-Base` / `Qwen3-TTS-12Hz-1.7B-Base`（或两个都下载）与镜像源点击下载 → 完成后点 **一键启动服务** 并用底部测速按钮验证播报。

## 安全红线

- **禁止**删除或覆盖用户的音色克隆、模型权重与 `VOICE_HOME` 数据目录。
- **禁止**修改用户的个人私人音色或将任何音频/配置上传到外部网络。
- **禁止**在未经用户确认的情况下直接修改用户的 HachiMic 后端源码。
