# Inpaint Size from Mask

Gives **Inpaint Crop** ([ComfyUI-Inpaint-CropAndStitch](https://github.com/lquesada/ComfyUI-Inpaint-CropAndStitch))
the behaviour of Forge / A1111's **Inpaint area: Only masked**: crop around
the mask with a fixed padding in pixels, sample at a model-friendly size
shaped like that crop, stitch the result back.

## Wiring

| Output | Connect to (Inpaint Crop) |
|---|---|
| `context_mask` | `optional_context_mask` |
| `width` | `output_target_width` |
| `height` | `output_target_height` |

Set Inpaint Crop's **`context_from_mask_extend_factor` to 1.0** - the padding
comes from this node.

## Padding compared to webui

| Forge / A1111 | ComfyUI with this node |
|---|---|
| Only masked padding, pixels (default 32) | `padding` on this node (default 32) |
| Mask blur 4 | Inpaint Crop `mask_blend_pixels` 32 |
| Width / height set by hand (or by Inpaint Mask Tools) | `width` / `height` from this node |

- **Padding:** webui adds a fixed number of pixels around the mask. Inpaint
  Crop only has a relative factor (1.2 = +10 % of the mask size per side), so
  this node does the pixel version and hands the area to Crop.
- **Mask blur:** Crop's `mask_blend_pixels` 32 blurs as strongly as webui's
  mask blur 4 (same Gaussian strength), but first grows the mask by about
  6 px, so the blend sits slightly outside the painted area.

## What the context mask is for

Inpaint Crop gets two masks:

- **`mask`** (from the canvas): what is inpainted and stitched back.
- **`optional_context_mask`** (from this node): "crop at least this area".
  Only its outline counts - it is a rectangle: the mask's bounding box plus
  `padding` px per side, kept inside the image. It is a mask only because
  that is the one way Crop accepts an area from outside.

Crop uses the larger of its own area and this rectangle; with its factor at
1.0 (and a blend smaller than about 1.4 x the padding) the crop is exactly
the rectangle.

## Size

- The crop is sampled at `megapixels` (1.0 = 1024 x 1024) with the crop's
  own aspect ratio, rounded up to `multiple` - a tall mask gets a tall crop
  instead of a square one. Set `multiple` the same as Crop's `output_padding`.
- Small areas are scaled **up** to the target (that is where the extra detail
  comes from). Larger areas keep their own size, as in webui - unless
  `shrink_large` is on (SDXL tends to give artifacts far above ~1 MP).
- `max_aspect` (2.5) limits very thin areas; they get extra context on the
  short side.

## Info box

After a run the node shows what it received and what it outputs, e.g.

```
In:  mask 707x299, +32 px = 771x350 (0.26 MP)
Out: 1536x704 (1.03 MP), upscaled
```

It is also written to the console. After a browser reload it is empty until
the next run (as Preview Image).

## Crop-style relative padding instead

To use Inpaint Crop's own padding: set `padding` here to **0** (or leave
`context_mask` unconnected) and Crop's `context_from_mask_extend_factor`
**above 1**. `width` / `height` still fit: the factor keeps the area's aspect
ratio (only Crop's clipping at the image edge shifts it slightly). One
inaccuracy: for large areas with `shrink_large` off, this node takes the bare
mask box as the area's own size, while Crop's crop is the factor larger, so
Crop scales down a little. Small areas are unaffected.

## Empty mask

With *Settings > XenoForge Inpaint Canvas > Abort when the mask is empty* on
(default), the node stops the run if its mask is empty (a fallback for masks
that don't come from the canvas; the canvas checks before the run starts).
