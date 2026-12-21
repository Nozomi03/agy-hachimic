# INSTALL_FOR_AGENT.md — AI 自动化安装指南

当你（AI / Antigravity Agent）收到用户关于安装 `agy-hachimic` 的请求时，请严格按以下步骤执行，保持操作透明、可回滚且尊重本机隐私。

## 1. 环境预检与上游 HachiMic 确认（先查后问）

1. 确认系统为 **Windows 10/11**（当前流式播放器、自动游戏检测与 `pythonw.exe` 无黑框启动均为 Windows 实现）。
2. 检查 Node.js 版本（要求 **≥ 18**）：
   ```powershell
   node -v
   ```
   若缺失或版本过低，请提示用户先安装 Node.js LTS 再继续。
3. **向用户提供选项确认上游 HachiMic 处理方式**（在 Antigravity 中优先调用 `ask_question` 弹出可点击选项卡片；其他客户端使用编号列表询问。如果用户已在首条消息里直接提供了路径，可跳过本问直接核验路径）：
   - **问题**：是否需要先帮你安装上游 HachiMic（[Hajimi0721owo/HachiMic](https://github.com/Hajimi0721owo/HachiMic)）？
   - **选项**：
     1. `帮我先安装上游 HachiMic`
     2. `使用本机已安装的上游 HachiMic`
     3. `暂不处理上游，仅先安装 agy-hachimic 插件本体`
4. **按用户选择继续追问路径**：
   - **分支 A（选择「帮我先安装上游 HachiMic」）**：
     - 向用户追问一个 **HachiMic 程序安装路径**（例如 `D:\Tools\HachiMic`；顺带说明模型与数据默认放在 `%LOCALAPPDATA%\HachiMic`，如需放到其他盘符可一并指定 `VOICE_HOME`）。
     - 拿到路径后，克隆（无 `git` 时下载 ZIP 解压）`https://github.com/Hajimi0721owo/HachiMic` 到目标目录，确认存在 `launcher.py` 和 `voice.cmd`，再继续第 2、3、4 步（**安装阶段不要下载模型**，留到安装完成后引导用户在设置面板里下载）。
   - **分支 B（选择「使用本机已安装的上游 HachiMic」）**：
     - 向用户追问所需的 **两个路径**：
       1. **HachiMic 程序目录**（含 `launcher.py` 和 `voice.cmd`）
       2. **HachiMic 数据目录 `VOICE_HOME`**（若沿用上游默认 `%LOCALAPPDATA%\HachiMic` 可直接回复「默认」）
     - 校验目录有效性（存在 `launcher.py` / `voice.cmd` 与数据目录）后，继续第 2、3、4 步（**安装阶段不要下载模型**）。
   - **分支 C（选择「暂不处理上游，仅先安装插件本体」）**：
     - 直接执行第 2 步（安装插件本体）与第 4 步（运行自检），跳过第 3 步（后端补丁）。

## 2. 安装插件本体

目标目录：`"$HOME\.gemini\config\plugins\agy-hachimic"`

优先使用仓库自带的 `install.ps1`（自动排除 `.git`/`.data`/`__pycache__`，升级时保留已有 `.data` 配置）：

- 若已在本地克隆/解压仓库：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1
  ```
- 若直接从 GitHub 安装：
  ```powershell
  git clone --depth 1 https://github.com/Nozomi03/agy-hachimic.git "$env:TEMP\agy-hachimic-src"
  powershell -ExecutionPolicy Bypass -File "$env:TEMP\agy-hachimic-src\install.ps1"
  Remove-Item "$env:TEMP\agy-hachimic-src" -Recurse -Force
  ```

> 若用户未指定安装路径，请勿擅自删除旧插件或用户的数据目录。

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
3. 下一步操作：**重载插件或重启 Antigravity** → 点击左侧栏 **HachiMic 语音** 打开图形化设置面板 → 按需填写 HachiMic 安装路径（留空保持手动启动）和自定义 `VOICE_HOME` → 直接在面板里的 **下载模型** 栏选择 `Qwen3-TTS-12Hz-0.6B-Base` / `Qwen3-TTS-12Hz-1.7B-Base`（或两个都下载）与镜像源并点击下载 → 完成后用底部测速按钮验证播报。

## 安全红线

- **禁止**删除或覆盖用户的音色克隆、模型权重与 `VOICE_HOME` 数据目录。
- **禁止**修改用户的个人私人音色或将任何音频/配置上传到外部网络。
- **禁止**在未经用户确认的情况下直接修改用户的 HachiMic 后端源码。
