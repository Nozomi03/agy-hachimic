# HachiMic Backend Enhancement Patch (`patches/`)

本插件可以配合**原版 HachiMic** 基础运行；如果希望解锁完整低延迟流式、1.7B 双 CUDA Graph（8 GiB 显存可用）、`cpu-06` 零显存能效核复用、以及宿主退出联动清理，请应用本目录下的 8 个可选增强文件。

> 所有增强能力均通过**可选环境变量（opt-in）**启用，不改变 HachiMic 默认行为；应用后上游原有单元测试仍全部通过。

## 边界与非侵入承诺

- **纯可选（不打补丁也能用）**：原版上游 HachiMic 即可正常使用基础播报、图形化设置面板、模型下载、省流模式与热更新。
- **环境变量显式开启（Opt-in）**：所有增强能力均通过可选环境变量开启；手动打开上游工作室时**不改变上游默认行为**。
- **严格修改边界**：仅替换 `<HachiMic根目录>\studio\` 下以下 8 个 Python 文件，**绝不触碰**模型权重、私人音色、`VOICE_HOME`（存放模型等数据的路径）或便携 Python 运行时；属第三方按 `Apache-2.0` 提供的可选增强（非上游官方版本，详见根目录 `NOTICE`）。
- **安全可逆**：自动备份原文件为 `*.orig.bak`（不会覆盖已有备份），随时可用 `-Revert` 一键恢复原版上游文件。

## 原版 vs 增强后端能力对比

| 功能 | 原版 HachiMic | 应用增强补丁后 |
| :--- | :---: | :---: |
| `cuda-06` 极速流式 + HTTP PCM 直连播放 | ✅（长参考音） | ✅（含短参考音，如 4s `kimi` 预设） |
| 临时简报跳过阻塞 CPU 听写（`skip_asr`） | ❌ | ✅ |
| `cuda-17`（`Qwen3-TTS-12Hz-1.7B-Base`）双 CUDA Graph + 滑动窗口流式 | ❌ | ✅（`VOICE_ENABLE_17B_GRAPH=1`） |
| 省显存版图捕获（适配 8 GiB 显卡） | ❌ | ✅（`VOICE_LOW_VRAM_GRAPH=1`） |
| `cpu-06` 复用现有 `cu128` 环境（免重复下载） | ❌ | ✅（`VOICE_REUSE_CU128_FOR_CPU=1`） |
| Intel 混合架构能效核绑定 + `BelowNormal` 优先级 | ❌ | ✅（`VOICE_CPU_ECORE_ONLY=1` / `VOICE_CPU_BELOW_NORMAL=1`） |
| 宿主异常退出 / `SIGKILL` 自动清理服务与 `control` | ❌ | ✅（`HACHIMIC_PARENT_PID` 内核监听） |

## 涉及的 8 个文件（Apache-2.0，见根目录 `NOTICE`）

位于 `patches/hachimic-studio/studio/`：

1. `renders.py` — `Job.skip_asr`（仅 `transient=True` 生效）
2. `cuda_preview.py` — 放宽参考音频帧数下限至 36 帧并左补零至窗口长度
3. `server.py` — Windows `HACHIMIC_PARENT_PID` 父进程退出内核监控
4. `cuda_predictor.py` — `VOICE_ENABLE_17B_GRAPH=1` 下支持 `1b7`（hidden size `2048`）
5. `cuda_talker.py` — `MainReplay` 参数化 `hidden_size` 与 `attention_limit`（省显存模式设为 `0`）
6. `settings.py` — `VOICE_REUSE_CU128_FOR_CPU=1` 下 `cpu-06` 复用 `cu128` 运行时
7. `torch_engine.py` — Windows CPU 线程数、能效核亲和性（非混合架构自动跳过）与低优先级设置
8. `service.py` — `/api/status` 透出 `cuda_preview`、`low_vram_graph` 与 `cpu_tuning`

## 一键应用 / 还原（PowerShell）

> 应用前请先停止正在运行的 HachiMic 服务。脚本会自动将原文件备份为 `*.orig.bak`（不会覆盖已有备份）。

```powershell
# 应用增强补丁
powershell -ExecutionPolicy Bypass -File .\patches\apply-hachimic-enhancements.ps1 -HachiMicRoot "C:\path\to\HachiMic"

# 一键还原为原始文件
powershell -ExecutionPolicy Bypass -File .\patches\apply-hachimic-enhancements.ps1 -HachiMicRoot "C:\path\to\HachiMic" -Revert
```
