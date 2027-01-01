"""XenoForge ControlNet: image, preprocessor and ControlNet in one node.

The node's image area (js/controlnet_node.js) uploads the image to
input/xenoforge-inpaint-canvas/; `source` holds its file name. A connected
`image` replaces it. From it the map (edges, lines, ...) is made, and the
ControlNet is applied, see controlnet_apply.py.

ComfyUI scales a map to the output size with nearest-exact, which breaks thin
lines. So the map is made at the final size if `width` and `height` are
connected, else at about 1 megapixel in the image's proportions.

A run always makes its own map, "Preview map" only shows one and stores nothing:
quick ones come from the route below, those that need a model (controlnet_models.py)
from a small job in ComfyUI's queue with the node XenoForgeControlNetMap.

POST /xenoforge-controlnet/map  {"image": "<annotated input ref>", "preprocessor": name,
      "low_threshold", "high_threshold", "xdog_threshold", "width": 0, "height": 0}
  -> the map as PNG
"""

import asyncio
import io as bytes_io
import logging
import math

import numpy as np
import torch
from aiohttp import web
from PIL import Image, ImageOps
from scipy import ndimage

import folder_paths
import node_helpers
import nodes
from comfy_api.latest import io
from server import PromptServer

from . import controlnet_apply
from .canvas_node import _file_hash, _path
from .controlnet_models import depth_map, line_map, pose_map
from .inpaint_merge import MAX_SIZE, _resize_image
from .upscale_node import _error, input_path

TAG = "[XenoForge ControlNet]"
DISPLAY_NAME = "XenoForge ControlNet"
WIDGET_TYPE = "XENOFORGE_CONTROLNET"
MIN_SIZE = 256  # below: most likely a latent's size (1/8), not pixels
AUTO_PIXELS = 1024 * 1024

CANNY = "canny"
XDOG = "XDoG"
LINEART_STANDARD = "standard (black on white)"
DEPTH = "Depth Anything 3"
POSE = "SDPose"
HED = "HED"
ANIME = "anime"
REALISTIC = "realistic"
NONE = "none (image is a map)"
# type -> its preprocessors, first = default. Same list in js/controlnet_node.js.
TYPES = {
    "Canny": [CANNY, NONE],
    "Depth": [DEPTH, NONE],
    "OpenPose": [POSE, NONE],
    "Scribble": [XDOG, HED, NONE],
    "Lineart": [ANIME, REALISTIC, LINEART_STANDARD, NONE],
}
PREPROCESSORS = [CANNY, DEPTH, POSE, XDOG, HED, ANIME, REALISTIC, LINEART_STANDARD, NONE]
LINES = {HED: "hed", ANIME: "anime", REALISTIC: "realistic"}
WITH_MODEL = (DEPTH, POSE, *LINES)  # only inside a prompt, not in the route


# ----- maps: [H, W, 3] uint8 -> [H, W] uint8, white on black -----


def canny_map(px, low, high):
    """As OpenCV's Canny (Forge), thresholds on its scale: Sobel, |x| + |y| of
    the strongest channel, thinned, weak edges kept only if they touch a strong one."""
    low, high = min(low, high), max(low, high)
    p = np.pad(px.astype(np.int32), ((1, 1), (1, 1), (0, 0)), mode="edge")
    dx = (p[:-2, 2:] + 2 * p[1:-1, 2:] + p[2:, 2:]) - (p[:-2, :-2] + 2 * p[1:-1, :-2] + p[2:, :-2])
    dy = (p[2:, :-2] + 2 * p[2:, 1:-1] + p[2:, 2:]) - (p[:-2, :-2] + 2 * p[:-2, 1:-1] + p[:-2, 2:])
    best = (np.abs(dx) + np.abs(dy)).argmax(-1)[..., None]
    dx, dy = np.take_along_axis(dx, best, -1)[..., 0], np.take_along_axis(dy, best, -1)[..., 0]
    mag = np.pad(np.abs(dx) + np.abs(dy), 1)

    def at(y, x):
        """Magnitude of the neighbour y rows down, x columns right."""
        h, w = mag.shape
        return mag[1 + y:h - 1 + y, 1 + x:w - 1 + x]

    m = at(0, 0)
    ax, ay = np.abs(dx), np.abs(dy)
    tan = math.sqrt(2) - 1  # 22.5 degrees
    flat = ay < ax * tan
    steep = ay > ax * (tan + 2)
    same = (dx ^ dy) >= 0  # diagonal: falling or rising
    peak = np.where(
        flat, (m > at(0, -1)) & (m >= at(0, 1)),
        np.where(steep, (m > at(-1, 0)) & (m >= at(1, 0)),
                 np.where(same, (m > at(-1, -1)) & (m > at(1, 1)), (m > at(-1, 1)) & (m > at(1, -1)))))
    weak = peak & (m > low)
    labels, n = ndimage.label(weak, structure=np.ones((3, 3)))
    keep = np.zeros(n + 1, dtype=bool)
    keep[np.unique(labels[weak & (m > high)])] = True
    keep[0] = False
    return keep[labels].astype(np.uint8) * 255


def _blurred(px, sigma):
    return ndimage.gaussian_filter(px.astype(np.float32), (sigma, sigma, 0), mode="mirror")


def xdog_map(px, threshold):
    """Forge's scribble_xdog: thick strokes where the picture is darker than its
    surroundings. Lower threshold = more strokes."""
    darker = (_blurred(px, 5.0) - _blurred(px, 0.5)).min(-1)
    return (2 * darker > threshold).astype(np.uint8) * 255


def lineart_map(px):
    """Forge's lineart_standard: a drawing with dark lines on light ground."""
    x = px.astype(np.float32)
    d = (_blurred(px, 6.0) - x).min(-1).clip(0, 255)
    strong = d[d > 8]
    d *= 127 / max(16.0, float(np.median(strong)) if strong.size else 16.0)
    return d.clip(0, 255).astype(np.uint8)


# ----- size -----


def auto_size(w, h):
    """About 1 megapixel in the image's proportions, multiples of 8. An image
    that is near that already keeps its size."""
    f = math.sqrt(AUTO_PIXELS / (w * h))
    if 0.8 <= f <= 1.25:
        f = 1.0
    return tuple(min(MAX_SIZE, max(8, math.floor(v * f / 8 + 0.5) * 8)) for v in (w, h))


def check_size(width, height):
    """(width, height), or None if neither is set."""
    if not width and not height:
        return None
    if not width or not height:
        raise ValueError("connect both width and height, or none of them")
    if min(width, height) < MIN_SIZE or max(width, height) > MAX_SIZE:
        raise ValueError(
            f"{width}x{height} can't be the image size in pixels ({MIN_SIZE} to {MAX_SIZE}). "
            "Get Image/Video Latent Size gives the latent's size, which is 8 or 16 times smaller")
    return width, height


def fit(image, size):
    """[B, H, W, 3] image scaled to cover size; the rest is cut evenly from the edges."""
    w, h = size
    ih, iw = image.shape[1:3]
    f = max(w / iw, h / ih)
    cw, ch = max(w, math.floor(iw * f + 0.5)), max(h, math.floor(ih * f + 0.5))
    x, y = (cw - w) // 2, (ch - h) // 2
    return _resize_image(image, cw, ch, "lanczos")[:, y:y + h, x:x + w].clamp(0.0, 1.0)


# ----- image -> map -----


def flatten(image, black):
    """[B, H, W, 3 or 4] -> RGB; transparent parts become white (a picture) or
    black (a map: nothing there)."""
    if image.shape[-1] < 4:
        return image[..., :3]
    a = image[..., 3:4]
    return image[..., :3] * a + (0.0 if black else 1.0) * (1 - a)


def load_rgba(path):
    img = node_helpers.pillow(Image.open, path)
    img = node_helpers.pillow(ImageOps.exif_transpose, img).convert("RGBA")
    return torch.from_numpy(np.array(img).astype(np.float32) / 255.0)[None,]


def prepare(image, preprocessor, size):
    """[B, H, W, C] image -> RGB at the size of its map. size None: see auto_size;
    an image that is a map already then stays as it is."""
    is_map = preprocessor == NONE
    image = flatten(image.cpu().float(), black=is_map)
    if size is None and is_map:
        return image
    return fit(image, size or auto_size(image.shape[2], image.shape[1]))


def make_map(image, preprocessor, low_threshold=100, high_threshold=200, xdog_threshold=32, brightness=1.0, hands=True, face=True):
    """Image from prepare() -> map of the same shape."""
    if preprocessor not in PREPROCESSORS:
        raise ValueError(f"unknown preprocessor: {preprocessor}")
    if preprocessor == NONE:
        return image
    if preprocessor == DEPTH:
        return depth_map(image, brightness)
    if preprocessor == POSE:
        return pose_map(image, hands, face)
    if preprocessor in LINES:
        return line_map(image, LINES[preprocessor])
    maps = []
    for one in image:
        px = (one.numpy() * 255.0).round().astype(np.uint8)
        if preprocessor == CANNY:
            maps.append(canny_map(px, low_threshold, high_threshold))
        elif preprocessor == XDOG:
            maps.append(xdog_map(px, xdog_threshold))
        else:
            maps.append(lineart_map(px))
    return torch.from_numpy(np.stack(maps).astype(np.float32) / 255.0)[..., None].repeat(1, 1, 1, 3)


def _map_png(path, preprocessor, size, *args):
    out = make_map(prepare(load_rgba(path), preprocessor, size), preprocessor, *args)[0]
    buffer = bytes_io.BytesIO()
    Image.fromarray((out.numpy() * 255.0).round().astype(np.uint8)).save(buffer, "PNG", compress_level=1)
    return buffer.getvalue()


@PromptServer.instance.routes.post("/xenoforge-controlnet/map")
async def post_map(request):
    try:
        b = await request.json()
        ref, preprocessor = b["image"], b["preprocessor"]
        settings = [int(b[k]) for k in ("low_threshold", "high_threshold", "xdog_threshold")]
        width, height = int(b.get("width") or 0), int(b.get("height") or 0)
    except Exception:
        return _error(400, "expected {image, preprocessor, low_threshold, high_threshold, xdog_threshold, width, height}")
    if preprocessor in WITH_MODEL:
        return _error(400, f"{preprocessor} needs a job in the queue")
    path = input_path(ref, temp=True)
    if not path:
        return _error(404, f"image not found: {ref}")
    try:
        png = await asyncio.to_thread(_map_png, path, preprocessor, check_size(width, height), *settings)
        return web.Response(body=png, content_type="image/png")
    except ValueError as e:
        return _error(400, str(e))
    except Exception as e:
        logging.exception("%s map failed", TAG)
        return _error(500, f"{type(e).__name__}: {e}")


def map_ui(hint, image=None):
    """Own ui keys (not "images"): the image area shows them, not the frontend.
    image: a connected one, which the browser doesn't have."""
    def save(x, name):
        return nodes.PreviewImage().save_images(x[:1], name)["ui"]["images"]

    ui = {"map_images": save(hint, "xenoforge.map")}
    if image is not None:
        ui["source_images"] = save(image, "xenoforge.source")
    return ui


class XenoForgeControlNetMap(io.ComfyNode):
    """The preview job's node, hidden from the node search."""

    @classmethod
    def define_schema(cls):
        # Older ComfyUI versions don't have is_dev_only.
        hidden = "is_dev_only" if "is_dev_only" in io.Schema.__dataclass_fields__ else "is_deprecated"
        return io.Schema(
            node_id="XenoForgeControlNetMap",
            display_name="XenoForge ControlNet Map (internal)",
            category="model/conditioning/controlnet",
            description="Used by XenoForge ControlNet's Preview map button.",
            is_output_node=True,
            inputs=[
                io.String.Input("source"),
                io.Combo.Input("preprocessor", options=list(WITH_MODEL)),
                io.Float.Input("brightness", default=1.0, min=0.5, max=2.0, step=0.05),
                io.Boolean.Input("hands", default=True),
                io.Boolean.Input("face", default=True),
                io.Int.Input("width", default=0, min=0, max=MAX_SIZE),
                io.Int.Input("height", default=0, min=0, max=MAX_SIZE),
            ],
            outputs=[],
            **{hidden: True},
        )

    @classmethod
    def validate_inputs(cls, source):
        return True if input_path(source, temp=True) else f"image not found: {source}"

    @classmethod
    def execute(cls, source, preprocessor, brightness, hands, face, width, height) -> io.NodeOutput:
        image = prepare(load_rgba(_path(source)), preprocessor, check_size(width, height))
        hint = make_map(image, preprocessor, brightness=brightness, hands=hands, face=face)
        return io.NodeOutput(ui=map_ui(hint))


class XenoForgeControlNet(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        slider = io.NumberDisplay.slider
        return io.Schema(
            node_id="XenoForgeControlNet",
            display_name=DISPLAY_NAME,
            category="model/conditioning/controlnet",
            description=(
                "ControlNet in one node: drop an image in, pick the type, and it makes the map and applies the ControlNet. "
                "Goes between the prompt and the sampler. For two ControlNets put two of these in a row."
            ),
            search_aliases=["controlnet", "control net", "canny", "scribble", "lineart", "depth", "openpose", "preprocessor", "xdog"],
            enable_expand=True,
            inputs=[
                # Same order as the outputs: a bypassed node passes them on by position.
                io.Model.Input("model", tooltip="Anima: the ControlNet is added here. SDXL: passed on unchanged"),
                io.Conditioning.Input("positive"),
                io.Conditioning.Input("negative"),
                # The image area itself; its value is the uploaded image file.
                io.String.Input("source", default="", socketless=True, extra_dict={"widgetType": WIDGET_TYPE}),
                io.Combo.Input("type", options=list(TYPES), default="Canny", socketless=True,
                               tooltip="What the ControlNet follows. Must fit the ControlNet model; a union model (ProMax) can do all of them"),
                # The frontend shows only the ones of the type, and only their settings.
                io.Combo.Input("preprocessor", options=PREPROCESSORS, default=CANNY, socketless=True,
                               tooltip="Makes the map from the image. none: the image is a map already (white on black)"),
                io.Int.Input("low_threshold", default=100, min=0, max=256, step=1, display_mode=slider, socketless=True,
                             tooltip="Edges weaker than this are dropped. Between low and high: kept if they continue a strong edge"),
                io.Int.Input("high_threshold", default=200, min=0, max=256, step=1, display_mode=slider, socketless=True,
                             tooltip="Edges stronger than this are always kept. Lower = more lines"),
                io.Int.Input("xdog_threshold", default=32, min=1, max=64, step=1, display_mode=slider, socketless=True,
                             tooltip="Lower = more strokes"),
                io.Float.Input("brightness", default=1.0, min=0.5, max=2.0, step=0.05, round=0.05, display_mode=slider, socketless=True,
                               tooltip="Middle tones of the depth map. Higher = more of the background counts, lower = mostly what is in front"),
                io.Boolean.Input("hands", default=True, socketless=True, label_on="on", label_off="off", tooltip="Draw the hands. Off = the model decides how they look"),
                io.Boolean.Input("face", default=True, socketless=True, label_on="on", label_off="off", tooltip="Draw the face points. Off helps if the face should look different"),
                io.Combo.Input("control_model", options=controlnet_apply.file_list(),
                               tooltip="ControlNet file, must fit your base model. SDXL (also Illustrious / NoobAI): from models/controlnet. Anima: LLLite files from models/model_patches, one per type"),
                # round, not step, is what a dragged slider snaps to.
                io.Float.Input("weight", default=1.0, min=0.0, max=2.0, step=0.05, round=0.05, display_mode=slider,
                               tooltip="Strength of the ControlNet. 0 = off"),
                io.Float.Input("start", default=0.0, min=0.0, max=1.0, step=0.05, round=0.05, display_mode=slider,
                               tooltip="Share of the sampling after which the ControlNet starts. 0 = from the beginning"),
                io.Float.Input("end", default=1.0, min=0.0, max=1.0, step=0.05, round=0.05, display_mode=slider,
                               tooltip="Share of the sampling after which it stops. 1 = until the end"),
                io.Image.Input("image", optional=True, tooltip="Used instead of the image in the node, e.g. the image of Inpaint Prepare"),
                io.Int.Input("width", optional=True, force_input=True,
                             tooltip="Width of the final image in pixels: the map is made at exactly this size. Not connected: about 1 megapixel in the image's proportions"),
                io.Int.Input("height", optional=True, force_input=True, tooltip="Height of the final image in pixels, see width"),
            ],
            outputs=[
                io.Model.Output("model", display_name="model"),
                io.Conditioning.Output("positive", display_name="positive"),
                io.Conditioning.Output("negative", display_name="negative"),
                io.Image.Output("map", display_name="map", tooltip="The map the ControlNet gets"),
            ],
        )

    # Only source and image: ComfyUI repeats a message for every input named here.
    # A connected image arrives as None, one that is not connected with the default.
    @classmethod
    def validate_inputs(cls, source, image=""):
        if image is None:
            return True
        path = _path(source)
        if path is None:
            return f"{DISPLAY_NAME}: no image - load one into the node or connect one"
        return True if input_path(source) else f"{DISPLAY_NAME}: image file not found: {source}"

    @classmethod
    def fingerprint_inputs(cls, source):
        return _file_hash(_path(source))

    @classmethod
    def execute(cls, model, positive, negative, source, type, preprocessor, low_threshold, high_threshold, xdog_threshold,
                brightness, hands, face, control_model, weight, start, end, image=None, width=None, height=None) -> io.NodeOutput:
        if preprocessor not in TYPES[type]:
            raise ValueError(f"{type} has no preprocessor {preprocessor}")
        if start >= end:
            raise ValueError("end must be larger than start")
        size = check_size(width, height)
        if weight:
            controlnet_apply.check(model, control_model)  # before the work
        connected = image is not None
        image = prepare(image if connected else load_rgba(_path(source)), preprocessor, size)
        hint = make_map(image, preprocessor, low_threshold, high_threshold, xdog_threshold, brightness, hands, face)
        ui = map_ui(hint, image if connected else None)
        if weight == 0:
            return io.NodeOutput(model, positive, negative, hint, ui=ui)
        model, positive, negative, graph = controlnet_apply.apply(model, positive, negative, hint, control_model, type, weight, start, end)
        return io.NodeOutput(model, positive, negative, hint, ui=ui, expand=graph)
