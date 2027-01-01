"""XenoForge Remove Background: cut out the subject at the push of a button, in
parallel to the workflow (same principle as upscale_node.py).

The node's image area (js/remove_background_node.js) uploads the image to
input/xenoforge-inpaint-canvas/; the `image` input holds its file name. The
"Remove background" button calls the route below, which runs an auto-mask model
(automask/) and stores the cut-out there too, full size (`result`). In a
workflow run the node never removes anything: it outputs the image it shows -
the cut-out (RGBA, cropped if the switch is on), or the original.

`threshold` and `clean_up` belong to the button, as the settings of Upscale:
inputs only for their widgets, left out of the prompt by the frontend.

POST /xenoforge-remove-background/remove  {"image": "<annotated input ref>", "model": key, "threshold": 0, "clean_up": true}
  -> {"image": "<annotated input ref of the cut-out PNG>", "width", "height"}
"""

import asyncio
import logging
import os

import numpy as np
import torch
from aiohttp import web
from PIL import Image, ImageOps

import folder_paths
import node_helpers
from comfy_api.latest import io
from server import PromptServer

from .automask import models
from .canvas_node import _file_hash, _path
from .save_node import _inside
from .upscale_node import save_to_input

TAG = "[XenoForge Remove Background]"
DISPLAY_NAME = "XenoForge Remove Background"
WIDGET_TYPE = "XENOFORGE_REMOVE_BACKGROUND"
# Crop to subject. Same values in js/remove_background_node.js subjectBox().
CROP_MIN_ALPHA = 13  # of 255, about 5 %: fainter specks don't count
CROP_MARGIN = 8  # px kept around the subject
THRESHOLD_MAX = 254  # as on the Auto-Mask node; 0 = soft edges
# clean_up: mask values up to the first are gone, from the second on fully
# opaque. Models leave a faint haze and hardly ever give a full 255.
CLEAN_LOW, CLEAN_HIGH = 12, 240


def _blur(x, r):
    """Box blur (mean over 2r+1, less at the borders) of [H, W, C], any radius."""
    for dim in (0, 1):
        n = x.shape[dim]
        zero = torch.zeros_like(x.narrow(dim, 0, 1))
        total = torch.cat((zero, x.cumsum(dim)), dim)
        i = torch.arange(n)
        lo, hi = (i - r).clamp(min=0), (i + r + 1).clamp(max=n)
        count = (hi - lo).to(x.dtype).view((-1, 1, 1) if dim == 0 else (1, -1, 1))
        x = (total.index_select(dim, hi) - total.index_select(dim, lo)) / count
    return x


def subject_colors(image, alpha):
    """Colors of the subject alone: in half-transparent pixels (hair, soft
    edges) the old background is still mixed in and would show as a fringe.
    Blur-fusion foreground estimation (Forte 2021, "Approximate Fast
    Foreground Colour Estimation"), a wide pass and a fine one.
    image [H, W, 3], alpha [H, W, 1], both 0-1, float64."""
    eps = 1e-5
    fg, bg = image, image
    for r in (max(6, max(image.shape[:2]) // 12), 6):
        a = _blur(alpha, r)
        fg_mean = _blur(fg * alpha, r) / (a + eps)
        bg_mean = _blur(bg * (1 - alpha), r) / (1 - a + eps)
        fg = (fg_mean + alpha * (image - alpha * fg_mean - (1 - alpha) * bg_mean)).clamp(0, 1)
        bg = bg_mean
    return fg


def clean_mask(mask):
    """"L" mask with the haze removed and the subject fully opaque; what is
    between keeps its soft course."""
    m = np.asarray(mask).astype(np.float32)
    m = (m - CLEAN_LOW) / (CLEAN_HIGH - CLEAN_LOW)
    return Image.fromarray((m.clip(0, 1) * 255.0).round().astype(np.uint8))


def cut_out(image, mask, threshold=0):
    """RGBA image + "L" mask (subject = 255) -> RGBA cut-out, same size.
    threshold 0: the mask is the opacity; above: pixels with at least this
    mask value are kept, the rest goes (hard edge). Fully transparent pixels
    become black: the background is gone, not just hidden."""
    px = np.array(image)
    old = px[..., 3].astype(np.uint16)
    alpha = ((old * np.asarray(mask, dtype=np.uint16) + 127) // 255).astype(np.uint8)
    soft = (alpha > 0) & (alpha < 255)
    if soft.any():
        rgb = torch.from_numpy(px[..., :3].astype(np.float64) / 255.0)
        a = torch.from_numpy(alpha.astype(np.float64) / 255.0)[..., None]
        colors = (subject_colors(rgb, a).numpy() * 255.0).round().astype(np.uint8)
        px[soft, :3] = colors[soft]  # opaque pixels stay untouched
    if threshold:  # after the colors: edge pixels that are kept need them too
        alpha = np.where(np.asarray(mask) >= threshold, px[..., 3], 0).astype(np.uint8)
    px[alpha == 0] = 0
    px[..., 3] = alpha
    return Image.fromarray(px)


def subject_box(alpha):
    """(left, top, right, bottom) around the subject plus margin, or None."""
    hit = alpha >= CROP_MIN_ALPHA
    rows, cols = np.flatnonzero(hit.any(1)), np.flatnonzero(hit.any(0))
    if not len(rows):
        return None
    h, w = alpha.shape
    return (max(0, int(cols[0]) - CROP_MARGIN), max(0, int(rows[0]) - CROP_MARGIN),
            min(w, int(cols[-1]) + 1 + CROP_MARGIN), min(h, int(rows[-1]) + 1 + CROP_MARGIN))


def _open_rgba(path):
    img = node_helpers.pillow(Image.open, path)
    return node_helpers.pillow(ImageOps.exif_transpose, img).convert("RGBA")


def _remove(path, key, threshold, clean_up):
    from .automask import segment  # heavy imports on first use

    mask, _cached = segment.raw_mask(path, key)
    if clean_up and not threshold:  # hard edges have neither problem
        mask = clean_mask(mask)
    out = cut_out(_open_rgba(path), mask, threshold)
    if subject_box(np.asarray(out)[..., 3]) is None:
        raise ValueError("nothing left at this threshold - try a lower one" if threshold else "the model found no subject in this image")
    return {"image": save_to_input(out), "width": out.width, "height": out.height}


def _error(status, message):
    return web.json_response({"error": message}, status=status)


@PromptServer.instance.routes.post("/xenoforge-remove-background/remove")
async def post_remove(request):
    try:
        body = await request.json()
        ref, key, threshold = body["image"], body["model"], int(body.get("threshold", 0))
        clean_up = bool(body.get("clean_up", True))
    except Exception:
        return _error(400, "expected {image, model, threshold, clean_up}")
    if not 0 <= threshold <= THRESHOLD_MAX:
        return _error(400, f"threshold must be 0 to {THRESHOLD_MAX}")
    if not isinstance(key, str) or key not in models.MODELS:
        return _error(400, f"unknown model: {key}")
    missing = models.missing_package(key)
    if missing:
        return _error(400, f"{models.MODELS[key]['label']} needs the Python package {missing} (not installed)")
    # Only files in input/ (where the node uploads its image).
    if not isinstance(ref, str) or not ref.strip().endswith("[input]"):
        return _error(400, "image must be in input/")
    try:
        path = _path(ref)
    except ValueError:  # newer ComfyUI: a path outside the folder
        path = None
    if not path or not _inside(os.path.abspath(folder_paths.get_input_directory()), os.path.abspath(path)) or not os.path.isfile(path):
        return _error(404, f"image not found: {ref}")
    try:
        return web.json_response(await asyncio.to_thread(_remove, path, key, threshold, clean_up))
    except ValueError as e:
        return _error(400, str(e))
    except Exception as e:
        logging.exception("%s failed (%s)", TAG, key)
        return _error(500, f"{type(e).__name__}: {e}")


class XenoForgeRemoveBackground(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeRemoveBackground",
            display_name=DISPLAY_NAME,
            category="image/background removal",
            description=(
                "Paste, drop or load an image and press Remove background - no workflow run needed. "
                "Then copy the cut-out (transparent PNG) or use it in the workflow."
            ),
            search_aliases=["remove background", "background removal", "rembg", "cut out", "cutout", "transparent", "birefnet", "inspyrenet"],
            inputs=[
                # The image area itself; its value is the uploaded image file.
                # (The model list is added by the frontend, as on the Auto-Mask node.)
                io.String.Input("image", default="", socketless=True, extra_dict={"widgetType": WIDGET_TYPE}),
                # For the button only, see the module text.
                io.Int.Input("threshold", default=0, min=0, max=THRESHOLD_MAX, step=1, optional=True, socketless=True,
                             display_mode=io.NumberDisplay.slider,
                             tooltip="0 = soft edges (best for hair). Higher = hard edges: only pixels the model is at least this sure about are kept. Press Remove background to apply"),
                io.Boolean.Input("clean_up", default=True, optional=True, socketless=True, label_on="on", label_off="off",
                                 tooltip="Removes the faint haze models leave in the background and makes the subject fully opaque; edges stay soft. Only for threshold 0. Press Remove background to apply"),
                io.Boolean.Input("crop_to_subject", default=False, optional=True, socketless=True, label_on="on", label_off="off",
                                 tooltip="Cut off the empty area around the subject. Off = the cut-out keeps the size of the original. Can be switched after the removal"),
                # Hidden; the cut-out file (full size), "" = none (the original is shown).
                io.String.Input("result", default="", optional=True, socketless=True, extra_dict={"hidden": True}),
            ],
            outputs=[
                io.Image.Output("image", display_name="image", tooltip="The image shown in the node: the cut-out with transparency, or the original if nothing was removed. A run never removes anything"),
                io.Mask.Output("mask", display_name="mask", tooltip="The subject (white) of the image output, same size. All white without a cut-out"),
            ],
        )

    @classmethod
    def validate_inputs(cls, image, result=""):
        ref = result or image
        path = _path(ref)
        if path is None:
            return f"{DISPLAY_NAME}: no image - load one into the node"
        if not os.path.isfile(path):
            return f"{DISPLAY_NAME}: image file not found: {ref}"
        return True

    @classmethod
    def fingerprint_inputs(cls, image, threshold=0, clean_up=True, crop_to_subject=False, result=""):
        return f"{_file_hash(_path(result or image))}|{bool(result and crop_to_subject)}"

    @classmethod
    def execute(cls, image, threshold=0, clean_up=True, crop_to_subject=False, result="") -> io.NodeOutput:
        px = np.array(_open_rgba(_path(result or image)))
        if result and crop_to_subject:
            box = subject_box(px[..., 3])
            if box:
                left, top, right, bottom = box
                px = px[top:bottom, left:right]
        out = torch.from_numpy(px.astype(np.float32) / 255.0)[None,]
        mask = out[..., 3]
        # Without any transparency a plain RGB image, as every node expects it.
        return io.NodeOutput(out if bool((mask < 1).any()) else out[..., :3], mask)
