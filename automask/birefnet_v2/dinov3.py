"""DINOv3 ViT backbone of BiRefNet-V2 - inference-only extract of timm.

Extracted from timm 1.0.31 (https://github.com/huggingface/pytorch-image-models):
  models/eva.py               Eva, EvaBlock, EvaAttention
  layers/pos_embed_sincos.py  RotaryEmbeddingDinoV3, _build_grid ('centered'),
                              apply_rot_embed_cat, rope_rotate_half
  layers/mlp.py               Mlp, SwiGLU
  layers/patch_embed.py       PatchEmbed
  models/_features.py         FeatureGetterNet (module naming only)
Copyright 2019 Ross Wightman. Licensed under the Apache License 2.0 - see
NOTICE in this folder.

Changes (why: timm < 1.0.23 has no / a broken DINOv3, and ComfyUI's
transformers pins timm <= 1.0.19 - plan.md 3.5):
  - only the configurations BiRefNet-V2 uses: DINOv3 S/S+/B/L-16, rope_type
    'dinov3', rotate-half layout, 4 register tokens, layer scale, GELU MLP
    (S+: SwiGLU),
    no absolute position embedding, fused qkv without bias, eval only (no
    dropout / drop path / coordinate augmentation / grad checkpointing);
  - no model registry, builder, pretrained loading or classifier head;
  - forward = FeatureGetterNet(norm=False, NCHW) over forward_intermediates.
Module and parameter names are unchanged, so the released BiRefNet-V2 weights
(`bb.model.*`) load key for key; the math follows timm line by line.
"""

import math

import torch
import torch.nn as nn
import torch.nn.functional as F

# Backbone key (BiRefNet-V2 config "bb") -> ViT size and the blocks whose
# outputs feed the decoder (as in BiRefNet-V2's DINO_V3_TIMM_MODELS).
CONFIGS = {
    "dino_v3_s": dict(embed_dim=384, num_heads=6, out_indices=(3, 5, 7, 11)),
    "dino_v3_s_plus": dict(embed_dim=384, num_heads=6, out_indices=(3, 5, 7, 11), swiglu_align_to=8),
    "dino_v3_b": dict(embed_dim=768, num_heads=12, out_indices=(3, 5, 7, 11)),
    "dino_v3_l": dict(embed_dim=1024, num_heads=16, out_indices=(5, 11, 17, 23)),
}

PATCH_SIZE = 16
NUM_REG_TOKENS = 4
ROPE_TEMPERATURE = 100.0
LN_EPS = 1e-5
MLP_RATIO = 4.0


def rope_rotate_half(x):
    # x: [x0 x1 x2 x3 x4 x5] -> [-x3 -x4 -x5 x0 x1 x2]
    x1, x2 = x.chunk(2, dim=-1)
    return torch.cat([-x2, x1], dim=-1)


def apply_rot_embed_cat(x, emb):
    """Half layout; emb = [sin, cos] concatenated. Math in the promoted dtype,
    result cast back to x's dtype (as timm)."""
    sin_emb, cos_emb = emb.chunk(2, -1)
    out = x * cos_emb + rope_rotate_half(x) * sin_emb
    return out.to(dtype=x.dtype)


class RotaryEmbeddingDinoV3(nn.Module):
    """timm RotaryEmbeddingDinoV3 with temperature periods, 'separate'
    coordinate normalization, 'ij' indexing, grid offset 0, rotate_half."""

    def __init__(self, dim, temperature=ROPE_TEMPERATURE):
        super().__init__()
        self.dim = dim  # head dim
        self.temperature = float(temperature)
        self.register_buffer("periods", self._compute_periods(), persistent=False)

    def _compute_periods(self, device="cpu"):
        n = self.dim // 4
        exponents = 2.0 * torch.arange(n, device="cpu", dtype=torch.float32) / (self.dim // 2)
        return (self.temperature ** exponents).to(device=device, dtype=torch.float32)

    def _apply(self, fn, *args, **kwargs):
        module = super()._apply(fn, *args, **kwargs)
        # periods stay float32 even if the module is cast to a lower precision
        if torch.finfo(self.periods.dtype).bits < 32:
            self.register_buffer("periods", self._compute_periods(device=self.periods.device), persistent=False)
        return module

    def get_embed(self, shape):
        """(H*W, 2 * dim): [sin, cos] for the patch grid `shape` = (H, W)."""
        t = [torch.arange(0.5, s, dtype=torch.float32) / float(s) for s in shape]
        grid = torch.stack(torch.meshgrid(t, indexing="ij"), dim=-1).to(dtype=torch.float32)
        grid = 2.0 * grid - 1.0  # [0, 1] -> [-1, 1]
        coords = grid.flatten(0, -2)  # (HW, 2)
        coords = coords[:, :, None].to(device=self.periods.device, dtype=self.periods.dtype)
        angles = 2 * math.pi * coords / self.periods[None, None, :]
        angles = angles.flatten(1)  # (HW, dim // 2)
        sin = angles.sin()
        cos = angles.cos()
        sin = torch.cat([sin, sin], dim=-1)  # rotate-half layout
        cos = torch.cat([cos, cos], dim=-1)
        return torch.cat([sin, cos], dim=-1)


class PatchEmbed(nn.Module):
    def __init__(self, embed_dim, in_chans=3, patch_size=PATCH_SIZE):
        super().__init__()
        self.proj = nn.Conv2d(in_chans, embed_dim, kernel_size=patch_size, stride=patch_size, bias=True)

    def forward(self, x):
        return self.proj(x).permute(0, 2, 3, 1)  # NHWC (timm: dynamic_img_size output_fmt)


class Mlp(nn.Module):
    def __init__(self, in_features, hidden_features):
        super().__init__()
        self.fc1 = nn.Linear(in_features, hidden_features)
        self.act = nn.GELU()
        self.fc2 = nn.Linear(hidden_features, in_features)

    def forward(self, x):
        return self.fc2(self.act(self.fc1(x)))


class SwiGLU(nn.Module):
    """timm SwiGLU (split fc1, SiLU gate, no norm) - DINOv3 S+/16 (swiglu_mlp)."""

    def __init__(self, in_features, hidden_features, align_to=0):
        super().__init__()
        if align_to:
            hidden_features = hidden_features + (-hidden_features % align_to)
        self.fc1_g = nn.Linear(in_features, hidden_features)
        self.fc1_x = nn.Linear(in_features, hidden_features)
        self.act = nn.SiLU()
        self.fc2 = nn.Linear(hidden_features, in_features)

    def forward(self, x):
        return self.fc2(self.act(self.fc1_g(x)) * self.fc1_x(x))


class EvaAttention(nn.Module):
    def __init__(self, dim, num_heads, num_prefix_tokens):
        super().__init__()
        self.num_heads = num_heads
        self.num_prefix_tokens = num_prefix_tokens
        self.qkv = nn.Linear(dim, dim * 3, bias=False)
        self.proj = nn.Linear(dim, dim)

    def forward(self, x, rope):
        B, N, C = x.shape
        qkv = self.qkv(x).reshape(B, N, 3, self.num_heads, -1).permute(2, 0, 3, 1, 4)
        q, k, v = qkv.unbind(0)  # B, heads, N, head_dim
        npt = self.num_prefix_tokens
        q = torch.cat([q[:, :, :npt, :], apply_rot_embed_cat(q[:, :, npt:, :], rope)], dim=2).type_as(v)
        k = torch.cat([k[:, :, :npt, :], apply_rot_embed_cat(k[:, :, npt:, :], rope)], dim=2).type_as(v)
        x = F.scaled_dot_product_attention(q, k, v)
        x = x.transpose(1, 2).reshape(B, N, C)
        return self.proj(x)


class EvaBlock(nn.Module):
    def __init__(self, dim, num_heads, num_prefix_tokens, swiglu_align_to=None):
        super().__init__()
        self.norm1 = nn.LayerNorm(dim, eps=LN_EPS)
        self.attn = EvaAttention(dim, num_heads, num_prefix_tokens)
        self.gamma_1 = nn.Parameter(torch.ones(dim))
        self.norm2 = nn.LayerNorm(dim, eps=LN_EPS)
        hidden = int(dim * MLP_RATIO)
        self.mlp = SwiGLU(dim, hidden, swiglu_align_to) if swiglu_align_to is not None else Mlp(dim, hidden)
        self.gamma_2 = nn.Parameter(torch.ones(dim))

    def forward(self, x, rope):
        x = x + self.gamma_1 * self.attn(self.norm1(x), rope)
        x = x + self.gamma_2 * self.mlp(self.norm2(x))
        return x


class DinoV3(nn.Module):
    """timm Eva in the DINOv3 configuration, blocks truncated after the last
    used index (timm prune_intermediate_layers; final norm pruned too)."""

    def __init__(self, embed_dim, num_heads, depth, swiglu_align_to=None):
        super().__init__()
        self.num_prefix_tokens = 1 + NUM_REG_TOKENS
        self.patch_embed = PatchEmbed(embed_dim)
        self.cls_token = nn.Parameter(torch.zeros(1, 1, embed_dim))
        self.reg_token = nn.Parameter(torch.zeros(1, NUM_REG_TOKENS, embed_dim))
        self.rope = RotaryEmbeddingDinoV3(embed_dim // num_heads)
        self.blocks = nn.ModuleList([
            EvaBlock(embed_dim, num_heads, self.num_prefix_tokens, swiglu_align_to) for _ in range(depth)
        ])

    def forward_intermediates(self, x, indices):
        B = x.shape[0]
        x = self.patch_embed(x)  # B, H, W, C
        _, H, W, C = x.shape
        x = x.reshape(B, -1, C)
        rope = self.rope.get_embed((H, W))
        x = torch.cat([self.cls_token.expand(B, -1, -1), self.reg_token.expand(B, -1, -1), x], dim=1)
        intermediates = []
        for i, blk in enumerate(self.blocks):
            x = blk(x, rope)
            if i in indices:
                intermediates.append(x)
        npt = self.num_prefix_tokens
        return [y[:, npt:].reshape(B, H, W, -1).permute(0, 3, 1, 2).contiguous() for y in intermediates]


class DinoV3Features(nn.Module):
    """Stands in for timm.create_model(<dinov3>, features_only=True,
    dynamic_img_size=True, out_indices=...): the backbone sits under `.model`
    like in timm's FeatureGetterNet; returns the NCHW block outputs."""

    def __init__(self, bb_name):
        super().__init__()
        if bb_name not in CONFIGS:
            raise ValueError(f"unsupported BiRefNet-V2 backbone {bb_name!r} (supported: {', '.join(CONFIGS)})")
        cfg = CONFIGS[bb_name]
        self.out_indices = tuple(cfg["out_indices"])
        self.model = DinoV3(cfg["embed_dim"], cfg["num_heads"], depth=max(self.out_indices) + 1,
                            swiglu_align_to=cfg.get("swiglu_align_to"))

    def forward(self, x):
        return self.model.forward_intermediates(x, self.out_indices)
