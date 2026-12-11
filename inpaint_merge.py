"""Inpaint Prepare / Inpaint Merge: cut the masked area out of the image, scale
it to the sampling size, and after sampling scale it back and blend it in.

Own code. Meant to follow Inpaint Size from Mask (context_mask, width,
height), but works on its own: without context_mask the area is the mask's
bounding box (plus the soft edge), shaped to width / height.

Prepare:
1. The mask is used as given, grey included (e.g. strokes painted below
   100 % brush opacity = "change this a bit"; with Differential Diffusion
   grey acts as a per-pixel denoise strength). Only values below MASK_FLOOR
   are dropped (faint noise from segmentation masks would otherwise widen
   the area). A hard mask gives the same result as before. Two masks are
   made from it: the sampled mask keeps the grey; the blend mask (Merge's
   paste-back) by default treats every painted pixel as 1, so grey counts
   only once, in the sampler (setting "Grey paste-back", hidden input
   grey_paste_back: "as_mask" keeps the grey there too). By blend_mode:
   - outside:  sampled = mask grown by blend_pixels; the soft edge runs
     from the mask's edge outwards, so the masked area is fully replaced.
   - centered: sampled = the mask itself; the soft edge runs across the
     mask's edge, half inside, half outside.
   - inside:   sampled = the mask itself; the soft edge runs from the
     mask's edge inwards, nothing outside the mask is mixed.
   Grow / shrink are max / min filters, so grey areas keep their value.
   The soft edge is a Gaussian with sigma = blend_pixels / 4 (16 = the
   strength of webui's mask blur 4).
2. Area = everything sampled or blended, plus context_mask's outline.
3. The area is widened on its short side to width:height, centred, and
   shifted back inside the image. Only if it is larger than the image in
   that direction, the image is padded with its edge pixels (the padding is
   sampled and cut away again by Merge).
4. Image and sampled mask are cut out and scaled to width x height.

Merge scales the sampled result back to the area's size and blends it into
the original with the soft mask; pixels outside the area stay untouched.
"""

import math
import os
import uuid

import torch
import torch.nn.functional as F
from PIL import Image

import comfy.utils
import folder_paths
from comfy_api.latest import io

from .inpaint_size import _bbox

UPSCALE_METHODS = ["lanczos"]
BLEND_MODES = ["outside", "centered", "inside"]
MAX_SIZE = 16384  # nodes.MAX_RESOLUTION
MASK_FLOOR = 0.02  # mask values below this count as 0 (canvas strokes are >= 5 %)
GREY_PASTE_BACK = ["full", "as_mask"]  # see blend_masks

MergeData = io.Custom("XENOFORGE_MERGE")


def _dilate(mask, radius):
    """Grow a [B, H, W] mask by radius px (square neighbourhood)."""
    if radius <= 0:
        return mask
    return F.max_pool2d(mask[:, None], 2 * radius + 1, stride=1, padding=radius)[:, 0]


def _blur(mask, sigma):
    """Gaussian blur of a [B, H, W] mask (separable, edge pixels repeated)."""
    if sigma <= 0:
        return mask
    radius = max(1, math.ceil(3 * sigma))
    x = torch.arange(-radius, radius + 1, dtype=torch.float32)
    kernel = torch.exp(-(x * x) / (2 * sigma * sigma))
    kernel = kernel / kernel.sum()
    m = mask[:, None]
    m = F.conv2d(F.pad(m, (radius, radius, 0, 0), mode="replicate"), kernel.view(1, 1, 1, -1))
    m = F.conv2d(F.pad(m, (0, 0, radius, radius), mode="replicate"), kernel.view(1, 1, -1, 1))
    return m[:, 0].clamp(0.0, 1.0)


def _resize_mask(mask, width, height):
    if mask.shape[-1] == width and mask.shape[-2] == height:
        return mask
    return F.interpolate(mask[:, None], size=(height, width), mode="bilinear", antialias=True, align_corners=False)[:, 0].clamp(0.0, 1.0)


def _resize_image(image, width, height, method):
    """[B, H, W, C] image to width x height."""
    if image.shape[2] == width and image.shape[1] == height:
        return image
    return comfy.utils.common_upscale(image.movedim(-1, 1), width, height, method, "disabled").movedim(1, -1)


def _place(start, size, new_size, limit):
    """Start of a span of new_size centred on [start, start + size), kept
    inside [0, limit) - or centred on the image if it doesn't fit."""
    pos = start - (new_size - size) // 2
    if new_size <= limit:
        return min(max(pos, 0), limit - new_size)
    return -((new_size - limit) // 2)


def blend_masks(mask, blend_mode, blend_pixels, grey_paste_back="full"):
    """-> (sampled mask, soft blend mask), both [B, H, W]. Grey in the mask is
    kept in the sampled mask (see the module docstring). The blend mask is
    built from p: with grey_paste_back "full" every painted pixel counts as 1
    (grey only steers the sampler), with "as_mask" p is the grey mask itself.
    For a hard mask both give the same result."""
    m = mask.clamp(0.0, 1.0)
    m = torch.where(m < MASK_FLOOR, torch.zeros_like(m), m)
    p = (m > 0).to(m.dtype) if grey_paste_back == "full" else m
    if blend_pixels <= 0:
        return m, p
    sigma = blend_pixels / 4
    if blend_mode == "centered":
        return m, _blur(p, sigma)
    if blend_mode == "inside":
        # Mirror of outside: Gaussian centred blend_pixels / 2 inside the
        # edge, fading from 0 at the mask's edge to 1 further in; nothing
        # outside the mask is mixed.
        shrunk = 1.0 - _dilate(1.0 - p, round(blend_pixels / 2))
        blend = torch.minimum(_blur(shrunk, sigma), p)
        return m, blend
    # outside: Gaussian centred blend_pixels / 2 outside the edge, so it fades
    # from 1 at the mask's edge to 0 at the sampled area's edge.
    sampled = _dilate(m, blend_pixels)
    blend = _blur(_dilate(p, round(blend_pixels / 2)), sigma)
    blend = torch.maximum(torch.minimum(blend, _dilate(p, blend_pixels)), p)
    return sampled, blend


def prepare(image, mask, context_mask, width, height, upscale_method, blend_mode, blend_pixels, grey_paste_back="full"):
    """-> (merge data, cropped image, cropped sampled mask)."""
    image = image.cpu().float()
    img_h, img_w = image.shape[1:3]
    mask = mask.cpu().float()
    if mask.ndim == 2:
        mask = mask[None]
    mask = _resize_mask(mask, img_w, img_h)

    sampled, blend = blend_masks(mask, blend_mode, blend_pixels, grey_paste_back)

    area = torch.maximum(sampled, (blend > 0.004).float())
    if context_mask is not None:
        context = context_mask.cpu().float()
        if context.ndim == 2:
            context = context[None]
        area = torch.cat([area, _resize_mask(context, img_w, img_h)], dim=0)
    box = _bbox(area)
    x1, y1, x2, y2 = box if box is not None else (0, 0, img_w, img_h)
    box_w, box_h = x2 - x1, y2 - y1

    # Widen the short side to the target aspect ratio.
    if box_w * height < box_h * width:
        new_w, new_h = max(box_w, round(box_h * width / height)), box_h
    else:
        new_w, new_h = box_w, max(box_h, round(box_w * height / width))
    x = _place(x1, box_w, new_w, img_w)
    y = _place(y1, box_h, new_h, img_h)

    # Pad with edge pixels where the area sticks out of the image.
    pad = (max(0, -x), max(0, x + new_w - img_w), max(0, -y), max(0, y + new_h - img_h))
    if any(pad):
        src = F.pad(image.movedim(-1, 1), pad, mode="replicate").movedim(1, -1)
        sampled = F.pad(sampled[:, None], pad, value=1.0)[:, 0]
        blend = F.pad(blend[:, None], pad, value=1.0)[:, 0]
    else:
        src = image
    cx, cy = x + pad[0], y + pad[2]
    crop_image = src[:, cy:cy + new_h, cx:cx + new_w]
    crop_sampled = sampled[:, cy:cy + new_h, cx:cx + new_w]
    crop_blend = blend[:, cy:cy + new_h, cx:cx + new_w]

    out_image = _resize_image(crop_image, width, height, upscale_method).clamp(0.0, 1.0)
    out_mask = _resize_mask(crop_sampled, width, height)

    data = {
        "image": image,
        "box": (x, y, new_w, new_h),
        "blend": crop_blend,
        "upscale_method": upscale_method,
    }
    return data, out_image, out_mask


def area_preview_info(data):
    """For Inpaint Result's live preview (js/inpaint_result.js): the area's
    position, the image size and the soft mask as a temp PNG (like Preview
    Image's files: in ComfyUI's temp folder, cleared at startup)."""
    x, y, w, h = data["box"]
    img_h, img_w = data["image"].shape[1:3]
    mask = (data["blend"][0].clamp(0.0, 1.0) * 255).round().to(torch.uint8).numpy()
    filename = f"xenoforge.areamask_{uuid.uuid4().hex[:12]}.png"
    Image.fromarray(mask, mode="L").save(os.path.join(folder_paths.get_temp_directory(), filename), compress_level=1)
    return {
        "x": int(x), "y": int(y), "w": int(w), "h": int(h),
        "img_w": int(img_w), "img_h": int(img_h),
        "mask": {"filename": filename, "subfolder": "", "type": "temp"},
    }


def merge(data, inpainted):
    """Scale inpainted back to the area and blend it into the original."""
    original = data["image"]
    x, y, box_w, box_h = data["box"]
    blend = data["blend"]
    img_h, img_w, channels = original.shape[1:]

    new = _resize_image(inpainted.cpu().float(), box_w, box_h, data["upscale_method"]).clamp(0.0, 1.0)
    if new.shape[-1] > channels:
        new = new[..., :channels]
    elif new.shape[-1] < channels:
        new = new[..., :1].expand(-1, -1, -1, channels)

    count = new.shape[0]
    out = original[torch.arange(count) % original.shape[0]].clone()
    soft = blend[torch.arange(count) % blend.shape[0]]

    # Part of the area that lies inside the image (the rest is padding).
    ix1, iy1 = max(0, x), max(0, y)
    ix2, iy2 = min(img_w, x + box_w), min(img_h, y + box_h)
    ox, oy = ix1 - x, iy1 - y
    w, h = ix2 - ix1, iy2 - iy1
    b = soft[:, oy:oy + h, ox:ox + w, None]
    region = out[:, iy1:iy2, ix1:ix2]
    out[:, iy1:iy2, ix1:ix2] = b * new[:, oy:oy + h, ox:ox + w] + (1.0 - b) * region
    return out


class XenoForgeInpaintPrepare(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeInpaintPrepare",
            display_name="Inpaint Prepare",
            category="image/inpaint",
            description=(
                "Cuts the masked area out of the image and scales it to width x height for sampling. "
                "Connect merge_data to Inpaint Merge to put the result back. "
                "width / height / context_mask usually come from Inpaint Size from Mask."
            ),
            inputs=[
                io.Image.Input("image"),
                io.Mask.Input("mask", tooltip="What is inpainted. Grey is kept (e.g. the canvas' soft_mask): grey = change this a bit; with Differential Diffusion on the model it acts as a per-pixel denoise strength"),
                io.Mask.Input(
                    "context_mask", optional=True,
                    tooltip="Area to include at least (only its outline counts), e.g. from Inpaint Size from Mask. Without it: the mask's outline plus the soft edge",
                ),
                io.Int.Input("width", default=1024, min=64, max=MAX_SIZE, step=8, tooltip="Sampling width. The area is widened to this aspect ratio"),
                io.Int.Input("height", default=1024, min=64, max=MAX_SIZE, step=8, tooltip="Sampling height"),
                io.Combo.Input("upscale_method", options=UPSCALE_METHODS, default="lanczos", tooltip="How the area is scaled, here and back in Inpaint Merge"),
                io.Combo.Input(
                    "blend_mode", options=BLEND_MODES, default="centered",
                    tooltip=(
                        "outside: the mask is grown by blend_pixels and the soft edge lies outside it - the masked area is fully replaced. "
                        "centered: the soft edge runs across the mask's edge, half inside, half outside; only the mask itself is sampled. "
                        "inside: the soft edge lies inside the mask; only the mask is sampled and nothing outside it changes"
                    ),
                ),
                io.Int.Input("blend_pixels", default=16, min=0, max=256, step=2, tooltip="Width of the soft edge in pixels. 0 = hard edge"),
                # Hidden; the frontend sends the "Grey paste-back" setting here.
                io.Combo.Input("grey_paste_back", options=GREY_PASTE_BACK, default="full", optional=True, socketless=True, extra_dict={"hidden": True}),
            ],
            outputs=[
                MergeData.Output("merge_data", display_name="merge_data", tooltip="For Inpaint Merge"),
                io.Image.Output("image", display_name="image", tooltip="The area, scaled to width x height"),
                io.Mask.Output("mask", display_name="mask", tooltip="What to sample in the area, e.g. for Set Latent Noise Mask"),
            ],
        )

    @classmethod
    def execute(cls, image, mask, width, height, upscale_method, blend_mode, blend_pixels, context_mask=None, grey_paste_back="full") -> io.NodeOutput:
        data, out_image, out_mask = prepare(image, mask, context_mask, width, height, upscale_method, blend_mode, blend_pixels, grey_paste_back)
        # Own ui key: the frontend ignores it; Inpaint Result reads it.
        return io.NodeOutput(data, out_image, out_mask, ui={"xf_area": [area_preview_info(data)]})


class XenoForgeInpaintMerge(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeInpaintMerge",
            display_name="Inpaint Merge",
            category="image/inpaint",
            description="Scales the sampled area back and blends it into the original image (from Inpaint Prepare). Pixels outside the area stay untouched.",
            inputs=[
                MergeData.Input("merge_data", tooltip="From Inpaint Prepare"),
                io.Image.Input("image", tooltip="The sampled area, e.g. from VAE Decode"),
            ],
            outputs=[
                io.Image.Output("image", display_name="image"),
            ],
        )

    @classmethod
    def execute(cls, merge_data, image) -> io.NodeOutput:
        return io.NodeOutput(merge(merge_data, image))
