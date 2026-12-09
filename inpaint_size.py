"""Inpaint Size from Mask: Forge-style "Only masked" crop area and a sampling
width / height that follows its shape (the idea of Forge's "Inpaint Mask
Tools" autoadjust; own code).

Meant for Inpaint Crop (CropAndStitch pack):
- `context_mask` -> Crop's optional_context_mask: the mask's bounding box
  plus `padding` px per side (clamped to the image), i.e. Forge's "Only
  masked padding" in pixels. Crop's own context factor is set to 1.0.
- `width` / `height` -> Crop's output_target_width / _height: the context
  box's aspect ratio, scaled to `megapixels`. Crop widens its crop to the
  target's aspect ratio; with the box's own ratio that widening is nil, so a
  tall mask gets a tall crop instead of a square one.
"""

import logging
import math

import torch

from comfy_api.latest import io, ui

from .canvas_node import EMPTY_MASK_ERROR

MEGAPIXEL = 1024 * 1024  # 1.0 = 1024 x 1024, as Comfy's ImageScaleToTotalPixels
MAX_SIZE = 16384  # nodes.MAX_RESOLUTION
MIN_SIZE = 64  # Inpaint Crop's minimum target size


def _round_up(value, multiple):
    return min(MAX_SIZE, max(MIN_SIZE, math.ceil(value / multiple) * multiple))


def _bbox(mask):
    """(x1, y1, x2, y2) of everything masked in any batch item, or None."""
    img_h, img_w = mask.shape[-2:]
    masked = mask.reshape(-1, img_h, img_w).amax(dim=0) > 0
    cols = torch.nonzero(masked.any(dim=0)).flatten()
    rows = torch.nonzero(masked.any(dim=1)).flatten()
    if cols.numel() == 0:
        return None
    return cols[0].item(), rows[0].item(), cols[-1].item() + 1, rows[-1].item() + 1


def inpaint_size(mask, megapixels, padding, shrink_large, max_aspect, multiple):
    """-> (width, height, context_mask, info lines)."""
    img_h, img_w = mask.shape[-2:]
    context = torch.zeros((1, img_h, img_w), dtype=torch.float32)
    bbox = _bbox(mask)
    if bbox is None:
        # Crop falls back to the whole image.
        x1, y1, x2, y2 = 0, 0, img_w, img_h
        received = f"In:  no mask - whole image {img_w}x{img_h}"
    else:
        x1, y1, x2, y2 = bbox
        mask_w, mask_h = x2 - x1, y2 - y1
        x1, y1 = max(0, x1 - padding), max(0, y1 - padding)
        x2, y2 = min(img_w, x2 + padding), min(img_h, y2 + padding)
        context[:, y1:y2, x1:x2] = 1.0
        received = f"In:  mask {mask_w}x{mask_h}, +{padding} px = {x2 - x1}x{y2 - y1} ({(x2 - x1) * (y2 - y1) / MEGAPIXEL:.2f} MP)"

    w, h = float(x2 - x1), float(y2 - y1)
    notes = []
    # Very thin areas: widen the short side (Crop adds that as context).
    if w / h > max_aspect:
        h = w / max_aspect
        notes.append(f"aspect capped {max_aspect:g}:1")
    elif h / w > max_aspect:
        w = h / max_aspect
        notes.append(f"aspect capped 1:{max_aspect:g}")
    target = megapixels * MEGAPIXEL
    if w * h < target:
        notes.append("upscaled")
    elif shrink_large:
        notes.append("shrunk")
    else:
        notes.append("own size")
    if w * h < target or shrink_large:
        scale = math.sqrt(target / (w * h))
        w, h = w * scale, h * scale
    width, height = _round_up(w, multiple), _round_up(h, multiple)
    output = f"Out: {width}x{height} ({width * height / MEGAPIXEL:.2f} MP), {', '.join(notes)}"
    return width, height, context, [received, output]


class XenoForgeInpaintSizeFromMask(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeInpaintSizeFromMask",
            display_name="Inpaint Size from Mask",
            category="image/inpaint",
            description=(
                "Forge-style 'Only masked' for Inpaint Crop: context_mask = mask bounding box + padding px "
                "(-> optional_context_mask, Crop's context factor 1.0); width / height shaped like that area "
                "(-> output_target_width / _height). Small areas are scaled up to the target megapixels; "
                "large ones keep their own size unless shrink_large is on."
            ),
            inputs=[
                io.Mask.Input("mask"),
                io.Float.Input(
                    "megapixels", default=1.0, min=0.1, max=4.0, step=0.1, round=0.01,
                    tooltip="Target size. 1.0 = 1024 x 1024 (SDXL). Smaller areas are scaled up to this",
                ),
                io.Int.Input(
                    "padding", default=32, min=0, max=1024, step=4,
                    tooltip="Context around the mask in pixels per side, as Forge's 'Only masked padding'. Set Inpaint Crop's context_from_mask_extend_factor to 1.0",
                ),
                io.Boolean.Input(
                    "shrink_large", default=False,
                    tooltip="Also scale areas larger than the target down to it. Off = they are sampled at their own size (as Forge)",
                ),
                io.Float.Input(
                    "max_aspect", default=2.5, min=1.0, max=4.0, step=0.1, round=0.01,
                    tooltip="Longest side / shortest side at most. Thinner areas get extra context on the short side",
                ),
                io.Int.Input(
                    "multiple", default=32, min=8, max=128, step=8,
                    tooltip="Round width / height up to a multiple of this. Set the same as Inpaint Crop's output_padding",
                ),
                # Hidden; the frontend sends the "Abort on empty mask" setting
                # here (fallback for masks that don't come from the canvas).
                io.Boolean.Input("require_mask", default=True, socketless=True, extra_dict={"hidden": True}),
            ],
            outputs=[
                io.Int.Output("width", display_name="width"),
                io.Int.Output("height", display_name="height"),
                io.Mask.Output("context_mask", display_name="context_mask", tooltip="Mask bounding box + padding, for Inpaint Crop's optional_context_mask"),
            ],
        )

    @classmethod
    def execute(cls, mask, megapixels, padding, shrink_large, max_aspect, multiple, require_mask=True) -> io.NodeOutput:
        if require_mask and _bbox(mask) is None:
            raise ValueError(f"Inpaint Size from Mask: {EMPTY_MASK_ERROR}")
        width, height, context, lines = inpaint_size(mask, megapixels, padding, shrink_large, max_aspect, multiple)
        info = "\n".join(lines)
        logging.info("[Inpaint Size from Mask] %s", " | ".join(lines))
        # Shown in the node by js/info_text.js (onExecuted).
        return io.NodeOutput(width, height, context, ui=ui.PreviewText(info))
