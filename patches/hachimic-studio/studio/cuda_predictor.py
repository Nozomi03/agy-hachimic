"""Replay the fixed 15-code residual prediction in Qwen3-TTS 0.6B.

One worker owns the model. Only the inner predictor has a fixed shape. The
outer talker, its cancellation hook, text conditioning and codec stay in the SDK.
"""
import logging
import os
from importlib import metadata
from types import SimpleNamespace

_OPTIONS = dict(max_new_tokens=15, do_sample=True, top_p=1.0, top_k=50,
                temperature=0.9, output_hidden_states=True, return_dict_in_generate=True)


def _frame(torch, predictor, x):
    # One unpadded sample. SDPA applies causal attention for the initial pair;
    # each subsequent query sees exactly the prefix in this frame's fresh KV cache.
    tokens = []
    cache = None
    for step in range(15):
        out = predictor(
            inputs_embeds=x if not step else None,
            input_ids=tokens[-1] if step else None,
            attention_mask={"full_attention": None},
            past_key_values=cache, use_cache=True,
            generation_steps=step, return_dict=True,
        )
        cache = out.past_key_values
        # Mirror the pinned Transformers temperature, top-k (including ties)
        # and multinomial sampler without changing CUDA RNG consumption.
        logits = out.logits[:, -1, :].float() / 0.9
        cutoff = torch.topk(logits, 50).values[:, -1:]
        scores = logits.masked_fill(logits < cutoff, -float("inf"))
        tokens.append(torch.multinomial(scores.softmax(-1), num_samples=1))
    return torch.cat(tokens, dim=1)


class _Replay:
    def __init__(self, torch, predictor, x):
        self.x = x.clone()
        stream = torch.cuda.Stream(device=x.device)
        stream.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(stream):
            _frame(torch, predictor, self.x)
            _frame(torch, predictor, self.x)
        stream.synchronize()
        self.graph = torch.cuda.CUDAGraph()
        with torch.cuda.graph(self.graph, stream=stream):
            self.y = _frame(torch, predictor, self.x)

    def __call__(self, x):
        self.x.copy_(x)
        self.graph.replay()
        result = self.y.clone()
        self.x.zero_()
        self.y.zero_()
        return result


def enable(torch, model):
    """Install a guarded per-instance adapter. Never patch global SDK classes."""
    model.voice_cuda_graph = "unsupported"
    size = getattr(model.model, "tts_model_size", None)
    allow_17b = os.getenv("VOICE_ENABLE_17B_GRAPH", "0") == "1"
    allowed_sizes = ("0b6", "1b7") if allow_17b else ("0b6",)
    if (size not in allowed_sizes
            or getattr(model.model, "tts_model_type", None) != "base"
            or torch.__version__ != "2.10.0+cu128"):
        return
    expected_hidden = 2048 if size == "1b7" else 1024
    try:
        if (metadata.version("qwen-tts") != "0.1.1"
                or metadata.version("transformers") != "4.57.3"):
            return
    except (metadata.PackageNotFoundError, OSError):
        return
    predictor = model.model.talker.code_predictor
    if (predictor.training or predictor.config._attn_implementation != "sdpa"
            or torch.cuda.device_count() != 1):
        return
    original = predictor.generate
    graph = None
    model.voice_cuda_graph = "pending"

    def disable(exc):
        nonlocal graph
        graph = None
        predictor.generate = original
        model.voice_cuda_graph = "fallback"
        logging.warning("Using native residual prediction (%s)", type(exc).__name__)

    def generate(*args, **kwargs):
        nonlocal graph
        options = kwargs.copy()
        x = options.pop("inputs_embeds", None)
        if (args or options != _OPTIONS or x is None or x.shape != (1, 2, expected_hidden)
                or x.dtype != torch.bfloat16 or not x.is_cuda or predictor.training):
            model.voice_cuda_graph = "unsupported"
            return original(*args, **kwargs)
        before = torch.cuda.get_rng_state(x.device)
        if graph is None:
            # First call uses the SDK answer. Validate both codes and subsequent
            # random state on the same frame before allowing replay.
            reference = original(*args, **kwargs)
            after = torch.cuda.get_rng_state(x.device)
            try:
                candidate = _Replay(torch, predictor, x)
                torch.cuda.set_rng_state(before, x.device)
                trial = candidate(x)
                if not torch.equal(trial, reference.sequences):
                    raise ValueError("residual codes differ")
                if not torch.equal(torch.cuda.get_rng_state(x.device), after):
                    raise ValueError("generator state differs")
                graph = candidate
                model.voice_cuda_graph = "active"
            except Exception as exc:
                disable(exc)
            finally:
                torch.cuda.set_rng_state(after, x.device)
            return reference
        try:
            tokens = graph(x)
        except RuntimeError as exc:
            # Retry synchronous replay failures once with the native sampler.
            # A broken CUDA context will still surface through TorchSpeech.
            disable(exc)
            torch.cuda.set_rng_state(before, x.device)
            return original(*args, **kwargs)
        model.voice_cuda_graph = "active"
        return SimpleNamespace(sequences=tokens)

    predictor.generate = generate
