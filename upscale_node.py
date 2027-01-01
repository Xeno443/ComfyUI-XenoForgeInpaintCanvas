"""XenoForge Upscale: scale an image at the push of a button, without a run.

The node's image area (js/upscale_node.js) uploads the image to
input/xenoforge-inpaint-canvas/ like the canvas does; the `image` input holds
its file name. The "Scale image" button calls the route below, which writes
the scaled PNG to temp/. When a workflow runs, the node scales by itself with
its current settings, with the same function - the output never depends on
whether the button was pressed.

POST /xenoforge-upscale/scale  {"image": "<annotated input ref>", "method": "lanczos", "scale": 2.0, "multiple": 32}
  -> {"filename", "subfolder", "type": "temp", "width", "height"}

METHODS has one entry for now; upscale models can be added later (core's
UpscaleModelLoader / ImageUpscaleWithModel).
"""

import asyncio
import logging
import math
import os
import uuid

import numpy as np
import torch
from aiohttp import web
from PIL import Image, ImageOps

import folder_paths
import node_helpers
from comfy_api.latest import io
from server import PromptServer

from .canvas_node import _file_hash, _path
from .inpaint_merge import MAX_SIZE, _resize_image
from .save_node import _inside

TAG = "[XenoForge Upscale]"
DISPLAY_NAME = "XenoForge Upscale"
WIDGET_TYPE = "XENOFORGE_UPSCALE"
METHODS = ["lanczos"]
SCALE_MIN, SCALE_MAX = 0.1, 4.0
MULTIPLE_MAX = 128


def target_size(width, height, scale, multiple):
    """Scaled size, each side the nearest multiple of `multiple` (0 = whole
    pixels). At scale 1 rounded down, so the image is only trimmed, not
    resampled. Same rule in js/upscale_node.js targetSize()."""
    m = max(1, multiple)

    def side(v):
        n = v // m if scale == 1 else math.floor(v * scale / m + 0.5)
        return max(1, n) * m

    w, h = side(width), side(height)
    if max(w, h) > MAX_SIZE:
        raise ValueError(f"{w}x{h} is too large (at most {MAX_SIZE} pixels per side)")
    return w, h


def cover_size(w, h, tw, th, scale, multiple):
    """Size the image is scaled to before the rest is cut down to tw x th.
    Same rule in js/upscale_node.js cutPixels()."""
    if multiple <= 1:
        return tw, th  # whole pixels, nothing to cut
    if scale == 1 and w >= tw and h >= th:
        return w, h  # trim only
    f = max(tw / w, th / h)
    return max(tw, math.floor(w * f + 0.5)), max(th, math.floor(h * f + 0.5))


def scale_image(image, method, scale, multiple):
    """[1, H, W, C] image to target_size. Rounding to a multiple changes the
    proportions a little: the image is scaled to cover the size and the rest
    is cut evenly from the edges, never stretched."""
    h, w = image.shape[1:3]
    tw, th = target_size(w, h, scale, multiple)
    cw, ch = cover_size(w, h, tw, th, scale, multiple)
    out = _resize_image(image, cw, ch, method)
    x, y = (cw - tw) // 2, (ch - th) // 2
    return out[:, y:y + th, x:x + tw].clamp(0.0, 1.0)


def scale_file(path, method, scale, multiple):
    """Image file -> scaled [1, H, W, 3] tensor."""
    img = node_helpers.pillow(Image.open, path)
    img = node_helpers.pillow(ImageOps.exif_transpose, img).convert("RGB")
    image = torch.from_numpy(np.array(img).astype(np.float32) / 255.0)[None,]
    return scale_image(image, method, scale, multiple)


def _scale_to_temp(path, method, scale, multiple):
    image = scale_file(path, method, scale, multiple)[0]
    out = Image.fromarray((image.numpy() * 255.0).round().astype(np.uint8))
    folder = folder_paths.get_temp_directory()
    os.makedirs(folder, exist_ok=True)
    name = f"xenoforge_upscale_{uuid.uuid4().hex}.png"
    out.save(os.path.join(folder, name), compress_level=1)
    return {"filename": name, "subfolder": "", "type": "temp", "width": out.width, "height": out.height}


def _error(status, message):
    return web.json_response({"error": message}, status=status)


@PromptServer.instance.routes.post("/xenoforge-upscale/scale")
async def post_scale(request):
    try:
        body = await request.json()
        ref, method, scale, multiple = body["image"], body["method"], float(body["scale"]), int(body["multiple"])
    except Exception:
        return _error(400, "expected {image, method, scale, multiple}")
    if method not in METHODS:
        return _error(400, f"unknown method: {method}")
    if not SCALE_MIN <= scale <= SCALE_MAX:
        return _error(400, f"scale must be {SCALE_MIN:g} to {SCALE_MAX:g}")
    if not 0 <= multiple <= MULTIPLE_MAX:
        return _error(400, f"multiple must be 0 to {MULTIPLE_MAX}")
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
        return web.json_response(await asyncio.to_thread(_scale_to_temp, path, method, scale, multiple))
    except ValueError as e:
        return _error(400, str(e))
    except Exception as e:
        logging.exception("%s scaling failed", TAG)
        return _error(500, f"{type(e).__name__}: {e}")


class XenoForgeUpscale(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeUpscale",
            display_name=DISPLAY_NAME,
            category="image/upscaling",
            description=(
                "Paste, drop or load an image, set the scale and press Scale image - no workflow run needed. "
                "Then copy the result or send it to the Inpaint Canvas. Scales down too."
            ),
            search_aliases=["upscale", "upscaler", "downscale", "resize", "scale image", "lanczos", "enlarge"],
            inputs=[
                # The image area itself; its value is the uploaded image file.
                io.String.Input("image", default="", socketless=True, extra_dict={"widgetType": WIDGET_TYPE}),
                io.Combo.Input("upscale_method", options=METHODS, default="lanczos", tooltip="How the image is scaled"),
                io.Float.Input("scale", default=2.0, min=SCALE_MIN, max=SCALE_MAX, step=0.05, round=0.01,
                               display_mode=io.NumberDisplay.slider,
                               tooltip="Size factor, always from the original image: 2 = twice as wide and high, below 1 = smaller"),
                io.Int.Input("multiple", default=32, min=0, max=MULTIPLE_MAX, step=8,
                             tooltip="Width and height become the nearest multiple of this (32 suits SDXL); a few pixels at the edges are cut for it, nothing is stretched. 0 = off"),
            ],
            outputs=[io.Image.Output("image", display_name="image", tooltip="The scaled image (scaled in the run, the button is not needed for it)")],
        )

    @classmethod
    def validate_inputs(cls, image):
        path = _path(image)
        if path is None:
            return f"{DISPLAY_NAME}: no image - load one into the node"
        if not os.path.isfile(path):
            return f"{DISPLAY_NAME}: image file not found: {image}"
        return True

    @classmethod
    def fingerprint_inputs(cls, image, upscale_method, scale, multiple=32):
        return _file_hash(_path(image))

    @classmethod
    def execute(cls, image, upscale_method, scale, multiple=32) -> io.NodeOutput:
        return io.NodeOutput(scale_file(_path(image), upscale_method, scale, multiple))
