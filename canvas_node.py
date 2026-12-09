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
BINARY_THRESHOLD = 0.5  # = Forge's 128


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
            io.Boolean.Input("require_mask", default=True, socketless=True, extra_dict={"hidden": True}),
        ],
        outputs=[
            io.Image.Output("image", display_name="image"),
            io.Mask.Output("mask", display_name="mask", tooltip=f"Binary: painted alpha >= {BINARY_THRESHOLD}"),
            io.Mask.Output("mask_soft", display_name="mask_soft", tooltip="As painted. The brush has no softness setting yet (planned for a later version), so for now this is the same as mask apart from the anti-aliased stroke edges"),
        ],
    )


EMPTY_MASK_ERROR = (
    "the mask is empty - paint a mask, or turn off "
    "'Abort when the mask is empty' in Settings > XenoForge Inpaint Canvas"
)


def mask_file_empty(mask):
    """True if the mask file is missing or has no pixel >= BINARY_THRESHOLD
    (the `mask` output would be all zeros)."""
    path = _path(mask)
    if not path or not os.path.isfile(path):
        return True
    m = node_helpers.pillow(Image.open, path).convert("RGBA").getchannel("A")
    return m.point(lambda a: 255 if a >= BINARY_THRESHOLD * 255 else 0).getbbox() is None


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


def _execute(image, mask):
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

    binary = (soft >= BINARY_THRESHOLD).float()
    return io.NodeOutput(image_t, binary, soft)


class XenoForgeInpaintCanvas(io.ComfyNode):
    DISPLAY_NAME = "XenoForge Inpaint Canvas"

    @classmethod
    def define_schema(cls):
        return _schema("XenoForgeInpaintCanvas", cls.DISPLAY_NAME, "Paint an inpaint mask on an image right in the node.")

    @classmethod
    def validate_inputs(cls, image, mask, require_mask=True):
        return _validate(cls.DISPLAY_NAME, image, mask, require_mask)

    @classmethod
    def fingerprint_inputs(cls, image, mask, require_mask=True):
        return _fingerprint(image, mask)

    @classmethod
    def execute(cls, image, mask, require_mask=True) -> io.NodeOutput:
        return _execute(image, mask)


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
    def validate_inputs(cls, image, mask, require_mask=True):
        return _validate(cls.DISPLAY_NAME, image, mask, require_mask)

    @classmethod
    def fingerprint_inputs(cls, image, mask, require_mask=True):
        return _fingerprint(image, mask)

    @classmethod
    def execute(cls, image, mask, require_mask=True) -> io.NodeOutput:
        return _execute(image, mask)
