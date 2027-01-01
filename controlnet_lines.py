"""Line models of XenoForge ControlNet, in the processing Forge uses them with:
lineart "realistic" and "anime", and HED for scribbles.

The networks follow the layer names of the published weights:
  realistic  Informative Drawings, Caroline Chan et al. (MIT)
  anime      Anime2Sketch, Xiaoyu Xiang et al. (MIT)
  HED        ControlNetHED, Lvmin Zhang (Apache 2.0)
See LICENSE. Input everywhere: [1, 3, H, W], 0-1, on the model's device; output:
[H, W] uint8 on the CPU, white lines on black.
"""

import math

import numpy as np
import torch
import torch.nn.functional as F
from scipy import ndimage
from torch import nn


def _norm(channels):
    return nn.InstanceNorm2d(channels)


class _Residual(nn.Module):
    def __init__(self, n):
        super().__init__()
        self.conv_block = nn.Sequential(
            nn.ReflectionPad2d(1), nn.Conv2d(n, n, 3), _norm(n), nn.ReLU(True),
            nn.ReflectionPad2d(1), nn.Conv2d(n, n, 3), _norm(n))

    def forward(self, x):
        return x + self.conv_block(x)


class RealisticLines(nn.Module):
    def __init__(self):
        super().__init__()
        self.model0 = nn.Sequential(nn.ReflectionPad2d(3), nn.Conv2d(3, 64, 7), _norm(64), nn.ReLU(True))
        self.model1 = nn.Sequential(
            nn.Conv2d(64, 128, 3, 2, 1), _norm(128), nn.ReLU(True),
            nn.Conv2d(128, 256, 3, 2, 1), _norm(256), nn.ReLU(True))
        self.model2 = nn.Sequential(*[_Residual(256) for _ in range(3)])
        self.model3 = nn.Sequential(
            nn.ConvTranspose2d(256, 128, 3, 2, 1, 1), _norm(128), nn.ReLU(True),
            nn.ConvTranspose2d(128, 64, 3, 2, 1, 1), _norm(64), nn.ReLU(True))
        self.model4 = nn.Sequential(nn.ReflectionPad2d(3), nn.Conv2d(64, 1, 7), nn.Sigmoid())

    def forward(self, x):
        for part in (self.model0, self.model1, self.model2, self.model3, self.model4):
            x = part(x)
        return x

    def lines(self, x):
        h, w = x.shape[-2:]
        # The network gives multiples of 4.
        out = self(F.pad(x, (0, -w % 4, 0, -h % 4), mode="replicate"))[0, 0, :h, :w]
        return 255 - _bytes(out)


class _Skip(nn.Module):
    """One level of the U-Net: down, the level below, up; joined with its input."""

    def __init__(self, outer, inner, below=None, top=False):
        super().__init__()
        self.top = top
        down = nn.Conv2d(3 if top else outer, inner, 4, 2, 1)
        up = nn.ConvTranspose2d(inner * 2 if below else inner, outer, 4, 2, 1)
        if top:
            parts = [down, below, nn.ReLU(True), up, nn.Tanh()]
        elif below is None:
            parts = [nn.LeakyReLU(0.2, True), down, nn.ReLU(True), up, _norm(outer)]
        else:
            parts = [nn.LeakyReLU(0.2, True), down, _norm(inner), below, nn.ReLU(True), up, _norm(outer)]
        self.model = nn.Sequential(*parts)

    def forward(self, x):
        return self.model(x) if self.top else torch.cat([x, self.model(x)], 1)


class AnimeLines(nn.Module):
    def __init__(self):
        super().__init__()
        level = _Skip(512, 512)
        for outer, inner in ((512, 512), (512, 512), (512, 512), (256, 512), (128, 256), (64, 128)):
            level = _Skip(outer, inner, level)
        self.model = _Skip(1, 64, level, top=True)

    def load_state_dict(self, sd, *args, **kwargs):
        return super().load_state_dict({k.replace("module.", ""): v for k, v in sd.items()}, *args, **kwargs)

    def lines(self, x):
        h, w = x.shape[-2:]
        size = [256 * math.ceil(v / 256) for v in (h, w)]  # 8 levels: multiples of 256
        x = F.interpolate(x, size=size, mode="bicubic", align_corners=False).clamp(0, 1)
        out = self.model(x * 2 - 1) * 0.5 + 0.5
        return 255 - _bytes(F.interpolate(out, size=(h, w), mode="bilinear", antialias=True, align_corners=False)[0, 0])


class _Edges(nn.Module):
    def __init__(self, inner, outer, count):
        super().__init__()
        self.convs = nn.Sequential(*[nn.Conv2d(inner if i == 0 else outer, outer, 3, padding=1) for i in range(count)])
        self.projection = nn.Conv2d(outer, 1, 1)

    def forward(self, x):
        for conv in self.convs:
            x = F.relu(conv(x))
        return x, self.projection(x)


class HedScribble(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm = nn.Parameter(torch.zeros(1, 3, 1, 1))
        self.block1 = _Edges(3, 64, 2)
        self.block2 = _Edges(64, 128, 2)
        self.block3 = _Edges(128, 256, 3)
        self.block4 = _Edges(256, 512, 3)
        self.block5 = _Edges(512, 512, 3)

    def lines(self, x):
        size = x.shape[-2:]
        x = x * 255.0 - self.norm
        edges = []
        for i, block in enumerate((self.block1, self.block2, self.block3, self.block4, self.block5)):
            x, e = block(F.max_pool2d(x, 2) if i else x)
            edges.append(F.interpolate(e, size=size, mode="bilinear", align_corners=False))
        return scribble(_bytes(torch.stack(edges).mean(0).sigmoid()[0, 0]))


def _bytes(x):
    return (x.float().cpu().numpy() * 255.0).clip(0, 255).astype(np.uint8)


def scribble(edges):
    """Soft edges -> thick strokes: only the ridges, then widened."""
    x = ndimage.gaussian_filter(edges.astype(np.float32), 3.0, mode="mirror")
    ridge = np.zeros(x.shape, dtype=bool)
    for line in ([[0, 0, 0], [1, 1, 1], [0, 0, 0]], [[0, 1, 0]] * 3, np.eye(3), np.eye(3)[::-1]):
        ridge |= ndimage.maximum_filter(x, footprint=np.array(line, dtype=bool), mode="constant", cval=-np.inf) == x
    strokes = (ridge & (x > 127)).astype(np.float32) * 255
    return (ndimage.gaussian_filter(strokes, 3.0, mode="mirror", truncate=3.0).round() > 4).astype(np.uint8) * 255


MODELS = {"realistic": RealisticLines, "anime": AnimeLines, "hed": HedScribble}
