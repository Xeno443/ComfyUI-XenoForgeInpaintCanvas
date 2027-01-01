"""Segmentation backend: image file -> raw soft mask (PIL "L", same size).

Ported from ForgeNeo-inpaintAutoMask (MIT), with Comfy's model management
instead of Forge's. One model is kept in RAM on the CPU and moved to the GPU
only for a run; switching model drops the previous one. Raw masks are cached
per (file hash, model), so toggling character / background or re-tuning grow /
threshold needs no re-run - that post-processing happens in the browser.

Blocking: call raw_mask() from a worker thread, never from aiohttp's loop.
"""

import hashlib
import logging
import threading
import time
from collections import OrderedDict

from PIL import Image, ImageOps

import comfy.model_management as mm

from . import models

TAG = "[XenoForge Inpaint Canvas]"
VRAM_REQUIRED = 4 * 1024**3
CACHE_SIZE = 8
QUEUE_POLL_S = 0.5

_lock = threading.Lock()
_runner = None
_runner_key = None
_cache = OrderedDict()


class InspyrenetRunner:
    """transparent-background library, weights from models/inspyrenet/."""

    def __init__(self, mode, ckpt):
        try:
            from transparent_background import Remover
        except ImportError as e:
            raise RuntimeError(
                f"the transparent-background package is not installed ({e}). "
                "Install it into ComfyUI's Python: pip install transparent-background"
            ) from e

        # With ckpt given the library loads that file (no download, no own folder).
        self.remover = Remover(mode=mode, device="cpu", ckpt=ckpt)

    def predict(self, image, device):
        r = self.remover
        r.model.to(device)
        r.device = device
        try:
            return r.process(image, type="map").convert("L")
        finally:
            r.model.to("cpu")
            r.device = "cpu"


class CoreBiRefNetRunner:
    """ComfyUI core's BiRefNet (comfy.bg_removal_model), file from
    models/background_removal/. Driven like the other runners (to the GPU for
    the run, back afterwards) instead of through its ModelPatcher: we run in a
    worker thread outside the queue (plan.md 3.5, model lifecycle)."""

    # Newer ComfyUI no longer has these on the model object (they are fixed
    # values in its encode_image).
    SIZE = 1024
    MEAN = [0.485, 0.456, 0.406]
    STD = [0.229, 0.224, 0.225]

    def __init__(self, path):
        import comfy.bg_removal_model

        bg = comfy.bg_removal_model.load(path)
        if bg is None:
            raise RuntimeError(f"{path} is not a valid core background removal model")
        self.bg = bg
        self.offload = mm.text_encoder_offload_device()

    def predict(self, image, device):
        import numpy as np
        import torch
        import torch.nn.functional as F

        import comfy.clip_model

        bg = self.bg
        w, h = image.size
        x = torch.from_numpy(np.array(image).astype(np.float32) / 255.0)[None,]  # (1, H, W, 3)
        bg.model.to(device)
        try:
            with torch.inference_mode():
                pv = comfy.clip_model.clip_preprocess(
                    x.to(device), size=getattr(bg, "image_size", self.SIZE), mean=getattr(bg, "image_mean", self.MEAN),
                    std=getattr(bg, "image_std", self.STD), crop=False)
                out = bg.model(pixel_values=pv)
                out = F.interpolate(out, size=(h, w), mode="bicubic", antialias=False)
                pred = out.sigmoid()[0, 0].float().cpu().numpy()
        finally:
            bg.model.to(self.offload)
        return Image.fromarray((pred * 255).clip(0, 255).astype(np.uint8))  # 2-D uint8 -> "L"


class BiRefNetV2Runner:
    """BiRefNet-V2 (birefnet_v2/, DINOv3 from the timm extract), folder from
    models/BiRefNet/<repo>/. Ported from ForgeNeo-inpaintAutoMask."""

    MEAN = (0.485, 0.456, 0.406)
    STD = (0.229, 0.224, 0.225)

    def __init__(self, wdir):
        import json
        import os

        from safetensors.torch import load_file

        from .birefnet_v2.model import BiRefNetV2, BiRefNetV2Config

        with open(os.path.join(wdir, "config.json"), encoding="utf-8") as f:
            config = BiRefNetV2Config(**json.load(f))
        model = BiRefNetV2(config)
        model.load_state_dict(load_file(os.path.join(wdir, "model.safetensors")), strict=True)
        # Must stay float32: fp16 gives NaN, the model autocasts to bf16 on CUDA itself.
        self.model = model.float().eval()
        self.size = tuple(config.size)  # (W, H)

    def predict(self, image, device):
        import numpy as np
        import torch

        x = torch.from_numpy(np.array(image.resize(self.size, Image.BILINEAR))).float()
        mean = torch.tensor(self.MEAN).view(1, 3, 1, 1)
        std = torch.tensor(self.STD).view(1, 3, 1, 1)
        x = ((x.permute(2, 0, 1).unsqueeze(0) / 255.0) - mean) / std

        self.model.to(device)
        try:
            with torch.inference_mode():
                pred = self.model(x.to(device))[-1].sigmoid()[0, 0].float().cpu().numpy()
        finally:
            self.model.to("cpu")

        mask = Image.fromarray((pred * 255).clip(0, 255).astype(np.uint8))
        return mask.resize(image.size, Image.BILINEAR)


def _get_runner(key):
    global _runner, _runner_key

    if _runner_key != key:
        _runner = None
        _runner_key = None

        m = models.MODELS[key]
        path = models.weights_path(key)
        logging.info(f"{TAG} loading {m['label']} from {path}")
        if m["kind"] == "inspyrenet":
            _runner = InspyrenetRunner(m["mode"], path)
        elif m["kind"] == "core-birefnet":
            _runner = CoreBiRefNetRunner(path)
        elif m["kind"] == "birefnet-v2":
            _runner = BiRefNetV2Runner(path)
        else:
            raise KeyError(key)
        _runner_key = key

    return _runner


def _wait_for_prompt():
    """Wait while Comfy executes a prompt instead of competing for VRAM
    (Forge used its queue_lock; Comfy has none - poll the prompt queue)."""
    from server import PromptServer

    queue = PromptServer.instance.prompt_queue
    while True:
        running, _queued = queue.get_current_queue_volatile()
        if not running:
            return
        time.sleep(QUEUE_POLL_S)


def unload():
    global _runner, _runner_key
    with _lock:
        _runner = None
        _runner_key = None
        _cache.clear()


def raw_mask(path, key):
    """path: image file. Returns (L mask, cached)."""
    if key not in models.MODELS:
        raise KeyError(key)

    with open(path, "rb") as f:
        digest = hashlib.sha1(f.read()).hexdigest()
    cache_key = (digest, key)

    with _lock:
        if cache_key in _cache:
            _cache.move_to_end(cache_key)
            return _cache[cache_key], True

        image = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
        runner = _get_runner(key)

        _wait_for_prompt()
        device = mm.get_torch_device()
        mm.free_memory(VRAM_REQUIRED, device)
        try:
            mask = runner.predict(image, device)
        finally:
            mm.soft_empty_cache()

        _cache[cache_key] = mask
        while len(_cache) > CACHE_SIZE:
            _cache.popitem(last=False)

        return mask, False
