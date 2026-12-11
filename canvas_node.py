"""The canvas node: image + painted mask from two files in input/ -> IMAGE, MASK.

The canvas (js/forge_inpaint_canvas.js) uploads the image once when it is
loaded and the mask (an RGBA PNG, mask = alpha) when the workflow is queued
and the mask changed. The node only stores the two filenames.
"""

import hashlib
import os

import numpy as np
import torch
from PIL import Image, ImageOps

import folder_paths
import node_helpers
from comfy_api.latest import io

WIDGET_TYPE = "FORGE_INPAINT_CANVAS"
HARD_MASK_TOOLTIP = (
    "Hard mask: every painted pixel fully masked. Strokes below the % in "
    "Settings > XenoForge Inpaint Canvas > Hard mask are left out (default 0 = none, 50 = as Forge)"
)


def _path(ref):
    """Annotated filename ("sub/name.png [input]") -> absolute path, or None."""
    if not ref or not ref.strip():
        return None
    return folder_paths.get_annotated_filepath(ref.strip())


def _file_hash(path):
    if not path or not os.path.isfile(path):
        return ""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        h.update(f.read())
    return h.hexdigest()


# Shared by every canvas node variant. The variants are separate io.ComfyNode
# classes (not subclasses of each other): GET_SCHEMA caches values such as
# _DESCRIPTION on the class, which a subclass would inherit.


def _schema(node_id, display_name, description):
    return io.Schema(
        node_id=node_id,
        display_name=display_name,
        category="image/inpaint",
        description=description,
        inputs=[
            # Managed by the canvas; hidden in the UI.
            io.String.Input("image", default="", socketless=True, extra_dict={"hidden": True}),
            # The canvas widget itself; its value is the mask file.
            io.String.Input("mask", default="", socketless=True, extra_dict={"widgetType": WIDGET_TYPE}),
            # Hidden; the frontend sends the "Abort on empty mask" setting here.
            io.Boolean.Input("require_mask", default=True, optional=True, socketless=True, extra_dict={"hidden": True}),
            # Hidden; the frontend sends the "Hard mask" setting here (%).
            io.Int.Input("hard_mask_drop", default=0, min=0, max=100, optional=True, socketless=True, extra_dict={"hidden": True}),
        ],
        outputs=[
            io.Image.Output("image", display_name="image"),
            io.Mask.Output("hard_mask", display_name="hard_mask", tooltip=HARD_MASK_TOOLTIP),
            io.Mask.Output("soft_mask", display_name="soft_mask", tooltip="As painted, with grey values: strokes painted below 100 % brush opacity give a partial mask (e.g. for Differential Diffusion)"),
        ],
    )


EMPTY_MASK_ERROR = (
    "the mask is empty - paint a mask, or turn off "
    "'Abort when the mask is empty' in Settings > XenoForge Inpaint Canvas"
)


def mask_file_empty(mask):
    """True if the mask file is missing or has no painted pixel at all (alpha
    0 everywhere). Faint strokes count: `soft_mask` carries them even when the
    hard mask leaves them out (Hard mask setting above 0)."""
    path = _path(mask)
    if not path or not os.path.isfile(path):
        return True
    m = node_helpers.pillow(Image.open, path).convert("RGBA").getchannel("A")
    return m.getbbox() is None


def _validate(display_name, image, mask, require_mask):
    path = _path(image)
    if path is None:
        return f"{display_name}: no image - load one into the canvas"
    if not os.path.isfile(path):
        return f"{display_name}: image file not found: {image}"
    if require_mask and mask_file_empty(mask):
        return f"{display_name}: {EMPTY_MASK_ERROR}"
    return True


def _fingerprint(image, mask):
    return _file_hash(_path(image)) + ":" + _file_hash(_path(mask))


def _hard_mask(soft, drop_percent):
    """Hard mask: 1 where painted, 0 elsewhere; strokes below drop_percent are
    left out. Compared in 8-bit alpha steps: 50 % -> alpha >= 128 (Forge),
    0 % -> alpha >= 1 (anything painted)."""
    drop = min(max(int(drop_percent or 0), 0), 100)
    level = max(1, round(drop * 255 / 100))
    return (torch.round(soft * 255) >= level).float()


def _execute(image, mask, hard_mask_drop):
    img = node_helpers.pillow(Image.open, _path(image))
    img = node_helpers.pillow(ImageOps.exif_transpose, img).convert("RGB")
    w, h = img.size
    image_t = torch.from_numpy(np.array(img).astype(np.float32) / 255.0)[None,]

    soft = torch.zeros((1, h, w), dtype=torch.float32)
    mask_path = _path(mask)
    if mask_path and os.path.isfile(mask_path):
        m = node_helpers.pillow(Image.open, mask_path).convert("RGBA")
        if m.size != (w, h):
            m = m.resize((w, h), Image.BILINEAR)
        soft = torch.from_numpy(np.array(m.getchannel("A")).astype(np.float32) / 255.0)[None,]

    return io.NodeOutput(image_t, _hard_mask(soft, hard_mask_drop), soft)


class XenoForgeInpaintCanvas(io.ComfyNode):
    DISPLAY_NAME = "XenoForge Inpaint Canvas"

    @classmethod
    def define_schema(cls):
        return _schema("XenoForgeInpaintCanvas", cls.DISPLAY_NAME, "Paint an inpaint mask on an image right in the node.")

    @classmethod
    def validate_inputs(cls, image, mask, require_mask=True, hard_mask_drop=0):
        return _validate(cls.DISPLAY_NAME, image, mask, require_mask)

    @classmethod
    def fingerprint_inputs(cls, image, mask, require_mask=True, hard_mask_drop=0):
        return _fingerprint(image, mask)

    @classmethod
    def execute(cls, image, mask, require_mask=True, hard_mask_drop=0) -> io.NodeOutput:
        return _execute(image, mask, hard_mask_drop)


class XenoForgeInpaintCanvasAutoMask(io.ComfyNode):
    """Same canvas plus the auto-mask bar (character / background via a
    segmentation model, run by the /xenoforge-inpaint-canvas/mask route)."""

    DISPLAY_NAME = "XenoForge Inpaint Canvas (Auto-Mask)"

    @classmethod
    def define_schema(cls):
        return _schema(
            "XenoForgeInpaintCanvasAutoMask",
            cls.DISPLAY_NAME,
            "Paint an inpaint mask on an image right in the node, or let a segmentation model mask the character / background.",
        )

    @classmethod
    def validate_inputs(cls, image, mask, require_mask=True, hard_mask_drop=0):
        return _validate(cls.DISPLAY_NAME, image, mask, require_mask)

    @classmethod
    def fingerprint_inputs(cls, image, mask, require_mask=True, hard_mask_drop=0):
        return _fingerprint(image, mask)

    @classmethod
    def execute(cls, image, mask, require_mask=True, hard_mask_drop=0) -> io.NodeOutput:
        return _execute(image, mask, hard_mask_drop)
