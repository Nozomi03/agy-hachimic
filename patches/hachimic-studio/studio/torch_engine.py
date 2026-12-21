"""Offline Qwen Base adapter. No imports of PyTorch from the Mac or planning paths."""
import logging
import os
import struct

import numpy as np

from . import audio
from .settings import HOME, RATE, StudioError, WINDOWS

_LAST_CPU_TUNING = None


def _apply_windows_cpu_tuning(threads):
    info = {
        "threads": threads,
        "ecore_ids": None,
        "ecore_mask": None,
        "priority": "Normal",
    }
    if not WINDOWS:
        return info
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        proc = kernel32.GetCurrentProcess()

        if os.getenv("VOICE_CPU_ECORE_ONLY", "0") == "1":
            kernel32.GetSystemCpuSetInformation.argtypes = [
                ctypes.c_void_p,
                wintypes.ULONG,
                ctypes.POINTER(wintypes.ULONG),
                wintypes.HANDLE,
                wintypes.ULONG,
            ]
            kernel32.GetSystemCpuSetInformation.restype = wintypes.BOOL
            kernel32.SetProcessAffinityMask.argtypes = [wintypes.HANDLE, ctypes.c_size_t]
            kernel32.SetProcessAffinityMask.restype = wintypes.BOOL

            needed = wintypes.ULONG(0)
            kernel32.GetSystemCpuSetInformation(None, 0, ctypes.byref(needed), None, 0)
            if needed.value > 0:
                buf = (ctypes.c_ubyte * needed.value)()
                if kernel32.GetSystemCpuSetInformation(buf, needed.value, ctypes.byref(needed), None, 0):
                    raw = bytes(buf[:needed.value])
                    off = 0
                    rows = []
                    while off + 16 <= len(raw):
                        size, typ = struct.unpack_from("<II", raw, off)
                        if size <= 0:
                            break
                        if typ == 0 and off + 21 <= len(raw):
                            _id, _grp, lpi, _ci, _llc, _numa, eff = struct.unpack_from("<IHBBBBB", raw, off + 8)
                            rows.append((lpi, eff))
                        off += size
                    has_e = any(e == 0 for _, e in rows)
                    has_p = any(e > 0 for _, e in rows)
                    if has_e and has_p:
                        ecore_ids = sorted(i for i, e in rows if e == 0)
                        mask = sum(1 << i for i in ecore_ids)
                        if kernel32.SetProcessAffinityMask(proc, ctypes.c_size_t(mask)):
                            info["ecore_ids"] = ecore_ids
                            info["ecore_mask"] = hex(mask)
                        else:
                            logging.warning("SetProcessAffinityMask failed (err=%s)", ctypes.get_last_error())

        if os.getenv("VOICE_CPU_BELOW_NORMAL", "0") == "1":
            kernel32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel32.SetPriorityClass.restype = wintypes.BOOL
            BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
            if kernel32.SetPriorityClass(proc, BELOW_NORMAL_PRIORITY_CLASS):
                info["priority"] = "BelowNormal"
            else:
                logging.warning("SetPriorityClass failed (err=%s)", ctypes.get_last_error())
    except Exception as exc:
        logging.warning("CPU tuning skipped (%s)", type(exc).__name__)
    return info


def enabled(name):
    return os.getenv(name, "1") == "1"


def preview_allowed():
    return WINDOWS and all(enabled(k) for k in ("VOICE_CUDA_GRAPH", "VOICE_MAIN_GRAPH", "VOICE_CUDA_PREVIEW"))


def runtime(device):
    """Validate the selected interpreter and execute a small operation before fetching weights."""
    os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                      HF_HOME=str(HOME / "hf"), TOKENIZERS_PARALLELISM="false",
                      NUMBA_CACHE_DIR=str(HOME / "cache" / "numba"))
    try:
        import torch
        import torchaudio
        import onnxruntime
        onnxruntime.disable_telemetry_events()
        from qwen_tts import Qwen3TTSModel
    except (ImportError, OSError, RuntimeError) as error:
        raise StudioError("无法加载语音依赖，请检查 PyTorch、音频库和 Windows 运行库。") from error

    global _LAST_CPU_TUNING
    if device == "cpu":
        cpu_count = os.cpu_count() or 2
        default_threads = max(1, min(6, cpu_count // 2))
        raw_threads = os.getenv("VOICE_CPU_THREADS", "").strip()
        try:
            parsed = int(raw_threads)
            threads = max(1, min(cpu_count, parsed)) if parsed > 0 else default_threads
        except ValueError:
            threads = default_threads
        torch.set_num_threads(threads)
        _LAST_CPU_TUNING = _apply_windows_cpu_tuning(threads)
        dtype = torch.float32
    elif device == "cuda":
        _LAST_CPU_TUNING = None
        if not torch.cuda.is_available():
            raise StudioError("无法使用 CUDA，请检查 NVIDIA 驱动，或另选 CPU 方案。")
        native = torch.cuda.is_bf16_supported(including_emulation=False)
        dtype = torch.bfloat16 if native else torch.float16
    else:
        raise StudioError("未知的推理设备。")

    try:
        probe = torch.ones((8, 8), dtype=dtype, device=device)
        if (probe @ probe)[0, 0].item() != 8:
            raise StudioError("设备计算结果异常，请检查推理环境。")
    except StudioError:
        raise
    except RuntimeError as error:
        raise StudioError("设备运算失败，请检查驱动和显卡兼容性，或另选 CPU 方案。") from error
    return torch, Qwen3TTSModel, dtype


class TorchSpeech:
    """Keep complete SDK waveforms for exports and optionally tap codes for live preview."""

    def __init__(self, folder, device):
        self.device = device
        self.torch, model_class, dtype = runtime(device)
        self.cpu_tuning = dict(_LAST_CPU_TUNING) if device == "cpu" and _LAST_CPU_TUNING else None
        self.current = self._prompt = self._transcript = None
        self._main = None
        self.preview = None
        self._main_requested = False
        try:
            self.model = model_class.from_pretrained(
                str(folder), device_map=device, dtype=dtype, attn_implementation="sdpa",
                local_files_only=True, use_safetensors=True,
            )
        except (RuntimeError, MemoryError) as error:
            self._raise_inference_error(error)
        except (ValueError, OSError) as error:
            raise StudioError("本地 Qwen Base 文件无法加载，请运行 doctor 核对模型。") from error
        if WINDOWS and device == "cuda" and dtype == self.torch.bfloat16 and enabled("VOICE_CUDA_GRAPH"):
            self._main_requested = enabled("VOICE_MAIN_GRAPH")
            try:
                from .cuda_predictor import enable
                enable(self.torch, self.model)
                if self._main_requested:
                    from .cuda_talker import build
                    self._main = build(self.torch, self.model)
                    if self._main and preview_allowed():
                        from .cuda_preview import Preview
                        self.preview = Preview(self)
            except (ImportError, AttributeError, ValueError, TypeError, RuntimeError, OSError) as exc:
                logging.warning("Skipping unavailable CUDA optimization (%s)", type(exc).__name__)

    @property
    def main_graph(self):
        if self._main is None:
            return "unsupported" if self._main_requested else "off"
        return self._main.state

    @property
    def cuda_graph(self):
        return getattr(self.model, "voice_cuda_graph", "off")

    def forget(self):
        self.current = self._prompt = self._transcript = None
        if self.device == "cuda":
            self.torch.cuda.empty_cache()

    def _raise_inference_error(self, error):
        self.forget()
        if isinstance(error, MemoryError) or "out of memory" in str(error).lower():
            raise StudioError("推理内存不足。请关闭其他占用内存的应用，或改选 0.6B 后重试。") from error
        raise StudioError("本地推理失败，请检查设备、驱动与所选运行环境。") from error

    def stream(self, text, profile, seed, cancel=None):
        def check_cancelled(*_):
            if cancel is not None and cancel.is_set():
                raise InterruptedError

        hook = None
        try:
            check_cancelled()
            if self.current != profile.key or self._transcript != profile.text:
                self.forget()
                self._prompt = self.model.create_voice_clone_prompt(
                    ref_audio=(audio.samples(profile.pcm), RATE), ref_text=profile.text,
                    x_vector_only_mode=False,
                )
                self.current = profile.key
                self._transcript = profile.text
            check_cancelled()
            # The pinned SDK drives a PyTorch talker. Abort before its next forward pass.
            # Checks around the SDK call also cover prompt encoding and final decoding.
            if cancel is not None:
                hook = self.model.model.talker.register_forward_pre_hook(check_cancelled)

            def synthesize():
                check_cancelled()
                self.torch.manual_seed(seed)
                np.random.seed(seed)
                return self.model.generate_voice_clone(
                    text=text, language="Chinese", voice_clone_prompt=self._prompt,
                    max_new_tokens=min(768, 54 + len(text) * 8),
                )

            waves, rate = self._main.generate(synthesize) if self._main else synthesize()
            check_cancelled()
            if rate != RATE or len(waves) != 1:
                raise StudioError("语音输出格式异常，请校验模型。")
            samples = np.asarray(waves[0], dtype=np.float32).squeeze()
            if samples.ndim != 1 or not samples.size or not np.isfinite(samples).all():
                raise StudioError("未得到有效音频，请重试或检查设备精度。")
            yield audio.encode(samples)
        except StudioError:
            raise
        except (RuntimeError, MemoryError) as error:
            self._raise_inference_error(error)
        finally:
            if hook is not None:
                hook.remove()
            if profile.temporary or (cancel is not None and cancel.is_set()):
                self.forget()
