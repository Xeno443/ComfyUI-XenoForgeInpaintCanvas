# Inpaint Size from Mask

Gives **Inpaint Prepare** the behaviour of Forge / A1111's **Inpaint area:
Only masked**: crop around the mask with a fixed padding in pixels, sample at
a model-friendly size shaped like that crop, merge the result back.

## Wiring

| Output | Connect to (Inpaint Prepare) |
|---|---|
| `context_mask` | `context_mask` |
| `width` | `width` |
| `height` | `height` |

## Compared to webui

| Forge / A1111 | ComfyUI with this node |
|---|---|
| Only masked padding, pixels (default 32) | `padding` on this node (default 32) |
| Mask blur 4 | Inpaint Prepare `blend_mode` centered, `blend_pixels` 16 |
| Width / height set by hand (or by Inpaint Mask Tools) | `width` / `height` from this node |

## What the context mask is for

Inpaint Prepare gets two masks:

- **`mask`** (from the canvas' `hard_mask` or `soft_mask`): what is
  inpainted and merged back.
- **`context_mask`** (from this node): "include at least this area". Only
  its outline counts - it is a rectangle: the mask's bounding box plus
  `padding` px per side, kept inside the image.

Prepare's area is this rectangle, widened if the soft edge (`blend_pixels`)
reaches further than `padding`.

## Size

- The area is sampled at `megapixels` (1.0 = 1024 x 1024) with its own
  aspect ratio, rounded up to `multiple` - a tall mask gets a tall area
  instead of a square one.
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

## Empty mask

With *Settings > XenoForge Inpaint Canvas > Abort when the mask is empty* on
(default), the node stops the run if its mask is empty (a fallback for masks
that don't come from the canvas; the canvas checks before the run starts).
