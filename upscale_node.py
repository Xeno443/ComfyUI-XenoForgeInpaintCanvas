"""XenoForge Upscale: scale an image at the push of a button, in parallel to the
workflow.

The node's image area (js/upscale_node.js) uploads the image to
input/xenoforge-inpaint-canvas/ like the canvas does; the `image` input holds
its file name. The "Scale image" button stores the scaled image there too
(`result`). In a workflow run the node never scales: like Load Image it
outputs the image it shows - the scaled one, or the original if there is none.

Button, upscale_method "lanczos": the route below (CPU only, works during a
run). Button, upscale model (file in models/upscale_models/): the frontend
queues a small job of its own, made of core nodes only.

upscale_method / scale / multiple belong to the button. They are inputs only
for their widgets (model list, saved with the workflow); the frontend leaves
them out of the prompt, so changing them doesn't make a run start over.

POST /xenoforge-upscale/scale  {"image": "<annotated input ref>", "scale": 2.0, "multiple": 32}
  -> {"image": "<annotated input ref of the scaled PNG>", "width", "height"}
"""

import asyncio
import logging
import math
import os
import time

import numpy as np
import torch
from aiohttp import web
from PIL import Image, ImageOps

import folder_paths
import node_helpers
from comfy_api.latest import io
from server import PromptServer

from .canvas_node import _file_hash, _path
from .cleanup import SUBFOLDER
from .inpaint_merge import MAX_SIZE, _resize_image
from .save_node import _inside

TAG = "[XenoForge Upscale]"
DISPLAY_NAME = "XenoForge Upscale"
WIDGET_TYPE = "XENOFORGE_UPSCALE"
LANCZOS = "lanczos"
MODEL_FOLDER = "upscale_models"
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


def scale_image(image, scale, multiple):
    """[1, H, W, C] image to target_size, Lanczos. Rounding to a multiple changes the
    proportions a little: the image is scaled to cover the size and the rest
    is cut evenly from the edges, never stretched."""
    h, w = image.shape[1:3]
    tw, th = target_size(w, h, scale, multiple)
    cw, ch = cover_size(w, h, tw, th, scale, multiple)
    out = _resize_image(image, cw, ch, LANCZOS)
    x, y = (cw - tw) // 2, (ch - th) // 2
    return out[:, y:y + th, x:x + tw].clamp(0.0, 1.0)


def load_image(path):
    """Image file -> [1, H, W, 3] tensor."""
    img = node_helpers.pillow(Image.open, path)
    img = node_helpers.pillow(ImageOps.exif_transpose, img).convert("RGB")
    return torch.from_numpy(np.array(img).astype(np.float32) / 255.0)[None,]


def save_to_input(out):
    """PIL image -> PNG in the canvas' input folder; its annotated ref."""
    folder = os.path.join(folder_paths.get_input_directory(), SUBFOLDER)
    os.makedirs(folder, exist_ok=True)
    # Named as the frontend's uploads, so "Clean up canvas files" covers it.
    stamp = int(time.time() * 1000)
    while os.path.exists(os.path.join(folder, f"image-{stamp}.png")):
        stamp += 1
    name = f"image-{stamp}.png"
    out.save(os.path.join(folder, name), compress_level=1)
    return f"{SUBFOLDER}/{name} [input]"


def _scale_to_input(path, scale, multiple):
    image = scale_image(load_image(path), scale, multiple)[0]
    out = Image.fromarray((image.numpy() * 255.0).round().astype(np.uint8))
    return {"image": save_to_input(out), "width": out.width, "height": out.height}


def input_path(ref, temp=False):
    """Annotated ref from the browser -> path of an existing file in input/
    (where the nodes upload their images), with `temp` also in temp/; else None."""
    if not isinstance(ref, str):
        return None
    if ref.strip().endswith("[input]"):
        root = folder_paths.get_input_directory()
    elif temp and ref.strip().endswith("[temp]"):
        root = folder_paths.get_temp_directory()
    else:
        return None
    try:
        path = _path(ref)
    except ValueError:  # newer ComfyUI: a path outside the folder
        return None
    return path if path and _inside(os.path.abspath(root), os.path.abspath(path)) and os.path.isfile(path) else None


def _error(status, message):
    return web.json_response({"error": message}, status=status)


@PromptServer.instance.routes.post("/xenoforge-upscale/scale")
async def post_scale(request):
    try:
        body = await request.json()
        ref, scale, multiple = body["image"], float(body["scale"]), int(body["multiple"])
    except Exception:
        return _error(400, "expected {image, scale, multiple}")
    if not SCALE_MIN <= scale <= SCALE_MAX:
        return _error(400, f"scale must be {SCALE_MIN:g} to {SCALE_MAX:g}")
    if not 0 <= multiple <= MULTIPLE_MAX:
        return _error(400, f"multiple must be 0 to {MULTIPLE_MAX}")
    path = input_path(ref)
    if not path:
        return _error(404, f"image not found in input/: {ref}")
    try:
        return web.json_response(await asyncio.to_thread(_scale_to_input, path, scale, multiple))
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
                "Lanczos or an upscale model. Then copy the result or send it to the Inpaint Canvas. Scales down too."
            ),
            search_aliases=["upscale", "upscaler", "downscale", "resize", "scale image", "lanczos", "enlarge", "upscale model", "esrgan"],
            inputs=[
                # The image area itself; its value is the uploaded image file.
                io.String.Input("image", default="", socketless=True, extra_dict={"widgetType": WIDGET_TYPE}),
                # For the button only, see the module text.
                io.Combo.Input("upscale_method", options=[LANCZOS] + folder_paths.get_filename_list(MODEL_FOLDER), default=LANCZOS, optional=True,
                               tooltip="lanczos: fast, adds no detail. Or an upscale model from models/upscale_models: runs at its own factor (e.g. 4x), then Lanczos to the size set here"),
                io.Float.Input("scale", default=2.0, min=SCALE_MIN, max=SCALE_MAX, step=0.05, round=0.05, optional=True,
                               display_mode=io.NumberDisplay.slider,
                               tooltip="Size factor, always from the original image: 2 = twice as wide and high, below 1 = smaller"),
                io.Int.Input("multiple", default=32, min=0, max=MULTIPLE_MAX, step=8, optional=True,
                             tooltip="Width and height become the nearest multiple of this (32 suits SDXL); a few pixels at the edges are cut for it, nothing is stretched. 0 = off"),
                # Hidden; the scaled image file, "" = none (the original is shown).
                io.String.Input("result", default="", optional=True, socketless=True, extra_dict={"hidden": True}),
            ],
            outputs=[io.Image.Output("image", display_name="image", tooltip="The image shown in the node: the scaled one, or the original if nothing was scaled. A run never scales")],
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
    def fingerprint_inputs(cls, image, result="", upscale_method=None, scale=None, multiple=None):
        return _file_hash(_path(result or image))

    @classmethod
    def execute(cls, image, result="", upscale_method=None, scale=None, multiple=None) -> io.NodeOutput:
        return io.NodeOutput(load_image(_path(result or image)))
