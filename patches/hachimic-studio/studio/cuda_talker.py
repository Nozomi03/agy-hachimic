"""Guarded single-worker decode for the pinned 0.6B BF16 Windows adapter.

No padding inside attention. For a particular prefix length the same attention
graph can run on all 28 layers. The 29 projection graphs share fixed buffers.
Prefill, conditioning, sampling, stopping and the cancellation hook stay in Qwen.
"""
import logging
import os


class ReplayError(RuntimeError):
    """Recompute the full segment from its seed with the SDK."""


class ContextLimit(Exception):
    """The SDK can finish this segment without disabling graphs on future jobs."""


class MainReplay:
    capacity = 512
    # Every captured length retains a private CUDA allocator pool. Bound
    # graph count and size on a 6 GiB laptop. Other lengths still use the
    # same unpadded attention, dispatched directly between projection graphs.
    attention_limit = 64
    attention_max_length = 160

    def __init__(self, torch, core, hidden_size=1024, attention_limit=None):
        from qwen_tts.core.models.modeling_qwen3_tts import apply_multimodal_rotary_pos_emb
        self.rotate = apply_multimodal_rotary_pos_emb
        self.core = core
        self.torch = torch
        self.hidden_size = hidden_size
        if attention_limit is not None:
            self.attention_limit = attention_limit
        self.original = core.forward
        self.blocks = []
        self.attentions = {}
        self.state = "pending"
        self.validated = False
        self.n = 0

    def _block(self, index):
        # Complete the previous layer, then prepare Q/K/V for the next one.
        if index:
            layer = self.core.layers[index - 1]
            projected = layer.self_attn.o_proj(self.o.transpose(1, 2).reshape(1, 1, -1))
            h = self.x + projected
            self.x.copy_(h + layer.mlp(layer.post_attention_layernorm(h)))
        else:
            cos, sin = self.core.rotary_emb(self.x, self.ids)
            self.cos.copy_(cos)
            self.sin.copy_(sin)
        if index == len(self.core.layers):
            self.out.copy_(self.core.norm(self.x))
            return
        layer = self.core.layers[index]
        attn = layer.self_attn
        h = layer.input_layernorm(self.x)

        def project(linear):
            return linear(h).view(1, 1, -1, attn.head_dim).transpose(1, 2)

        q, k = self.rotate(
            attn.q_norm(project(attn.q_proj)), attn.k_norm(project(attn.k_proj)),
            self.cos, self.sin, attn.rope_scaling["mrope_section"], attn.rope_scaling["interleaved"],
        )
        self.q.copy_(q)
        self.keys[index].index_copy_(2, self.pos, k)
        self.values[index].index_copy_(2, self.pos, project(attn.v_proj))
        self.key_buf.copy_(self.keys[index])
        self.value_buf.copy_(self.values[index])

    def _attention(self, n):
        # Masked fixed-capacity SDPA dispatches a different kernel on SM86.
        # Slice to exactly n and retain the unmasked GQA route of this SDK.
        self.o.copy_(self.torch.nn.functional.scaled_dot_product_attention(
            self.q, self.key_buf[:, :, :n], self.value_buf[:, :, :n],
            enable_gqa=True, scale=self.scale,
        ))

    def _capture(self, x):
        t = self.torch
        self.x = x.new_zeros((1, 1, self.hidden_size))
        self.out = t.zeros_like(self.x)
        self.pos = t.zeros(1, device=x.device, dtype=t.long)
        self.ids = t.zeros((3, 1, 1), device=x.device, dtype=t.long)
        self.cos, self.sin = self.core.rotary_emb(self.x, self.ids)
        self.scale = self.core.layers[0].self_attn.scaling
        self.q = x.new_zeros((1, 16, 1, 128))
        self.o = t.zeros_like(self.q)
        self.keys = x.new_zeros((28, 1, 8, self.capacity, 128))
        self.values = t.zeros_like(self.keys)
        self.key_buf = t.zeros_like(self.keys[0])
        self.value_buf = t.zeros_like(self.values[0])
        self.buffers = (self.x, self.out, self.pos, self.ids, self.cos, self.sin,
                        self.q, self.o, self.keys, self.values, self.key_buf, self.value_buf)
        self.stream = t.cuda.Stream(device=x.device)
        self.stream.wait_stream(t.cuda.current_stream())
        with t.cuda.stream(self.stream):
            for i in range(29):
                self._block(i)
            self._attention(16)
        self.stream.synchronize()
        for i in range(29):
            graph = t.cuda.CUDAGraph()
            with t.cuda.graph(graph, stream=self.stream):
                self._block(i)
            self.blocks.append(graph)

    def _step(self, x, ids, pos):
        self.x.copy_(x)
        self.ids.copy_(ids)
        self.pos.copy_(pos)
        self.n += 1
        if (self.n not in self.attentions and self.n <= self.attention_max_length
                and len(self.attentions) < self.attention_limit):
            graph = self.torch.cuda.CUDAGraph()
            with self.torch.cuda.graph(graph, stream=self.stream):
                self._attention(self.n)
            self.attentions[self.n] = graph
        attention = self.attentions.get(self.n)
        for block in self.blocks[:-1]:
            block.replay()
            if attention is None:
                self._attention(self.n)
            else:
                attention.replay()
        self.blocks[-1].replay()
        return self.out.clone()

    def _prefill(self, x, mask, result):
        self.n = 0
        n = x.shape[1]
        if (x.shape != (1, n, self.hidden_size) or not x.is_cuda or x.dtype != self.torch.bfloat16
                or n >= self.capacity or mask is None or mask.shape != (1, n)
                or not bool(mask.eq(1).all()) or result.past_key_values.get_seq_length() != n):
            self.state = "unsupported"
            return
        if not self.blocks:
            self._capture(x)
        cache = result.past_key_values
        if len(cache.layers) != 28:
            raise ReplayError("Unexpected KV layer count")
        for i, layer in enumerate(cache.layers):
            self.keys[i, :, :, :n].copy_(layer.keys)
            self.values[i, :, :, :n].copy_(layer.values)
        self.n = n

    def _forward(self, *args, **kw):
        from transformers.modeling_outputs import BaseModelOutputWithPast
        x = kw.get("inputs_embeds")
        if x is None or x.shape[1] != 1 or not self.n:
            result = self.original(*args, **kw)
            if x is not None and x.shape[1] > 1:
                try:
                    self._prefill(x, kw.get("attention_mask"), result)
                except (ValueError, TypeError, AttributeError, IndexError, RuntimeError) as error:
                    raise ReplayError("Prefill failed") from error
            return result
        if self.n >= self.capacity:
            raise ContextLimit
        try:
            mask = kw["attention_mask"]
            if (mask.shape != (1, self.n + 1)
                    or x.shape != (1, 1, self.hidden_size) or kw["cache_position"].numel() != 1):
                raise ReplayError("Unsupported context")
            z = self._step(x, kw["position_ids"], kw["cache_position"])
            if not self.validated:
                reference = self.original(*args, **kw)
                t = self.torch
                comparisons = [z.eq(reference.last_hidden_state).all()]
                for i, layer in enumerate(reference.past_key_values.layers):
                    comparisons.extend((self.keys[i, :, :, :self.n].eq(layer.keys).all(),
                                        self.values[i, :, :, :self.n].eq(layer.values).all()))
                if not bool(t.stack(comparisons).all()):
                    raise ReplayError("First step mismatch")
                self.validated = True
                self.state = "active"
                return reference
            # The adapter alone owns incremental KV. The pinned Qwen wrapper
            # consumes only hidden_states[-1] and supplies explicit positions.
            self.state = "active"
            return BaseModelOutputWithPast(last_hidden_state=z,
                                           past_key_values=kw["past_key_values"], hidden_states=(z,))
        except (KeyError, ValueError, TypeError, AttributeError, IndexError, RuntimeError) as error:
            raise ReplayError("Decode failed") from error

    def clear(self):
        self.n = 0
        with self.torch.inference_mode():
            for value in getattr(self, "buffers", ()):
                value.zero_()

    def generate(self, call):
        if self.state == "fallback":
            return call()
        # Only the Studio worker owns this model instance. No SDK class patches.
        self.core.forward = self._forward
        try:
            return call()
        except ContextLimit:
            self.state = "unsupported"
            logging.info("Retrying long segment with dynamic SDK cache")
        except ReplayError:
            self.state = "fallback"
            logging.warning("Main graph unavailable, retrying entire segment with SDK")
        finally:
            self.core.forward = self.original
            self.clear()
        if self.state == "fallback":
            self.blocks.clear()
            self.attentions.clear()
            self.buffers = ()
            self.keys = self.values = self.key_buf = self.value_buf = None
        return call()


def build(torch, model):
    if (getattr(model, "voice_cuda_graph", None) != "pending"
            or torch.cuda.get_device_capability() != (8, 6)):
        return None
    core = model.model.talker.model
    cfg = core.config
    allow_17b = os.getenv("VOICE_ENABLE_17B_GRAPH", "0") == "1"
    allowed_hidden = (1024, 2048) if allow_17b else (1024,)
    if (core.training or cfg._attn_implementation != "sdpa" or cfg.sliding_window is not None
            or cfg.hidden_size not in allowed_hidden
            or (len(core.layers), cfg.num_attention_heads,
                cfg.num_key_value_heads, cfg.head_dim) != (28, 16, 8, 128)):
        return None
    low_vram = os.getenv("VOICE_LOW_VRAM_GRAPH", "0") == "1"
    if low_vram:
        attention_limit = 0
    elif cfg.hidden_size == 2048:
        attention_limit = 16
    else:
        attention_limit = MainReplay.attention_limit
    return MainReplay(torch, core, hidden_size=cfg.hidden_size, attention_limit=attention_limit)
