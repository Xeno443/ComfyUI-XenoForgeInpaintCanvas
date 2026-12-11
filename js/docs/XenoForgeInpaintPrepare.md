# Inpaint Prepare

Cuts the masked area out of the image and scales it to the sampling size.
After sampling, **Inpaint Merge** scales the result back and blends it into
the original - pixels outside the area stay exactly as they were.

## Wiring

| Input | Usually from |
|---|---|
| `image`, `mask` | the canvas node (`image`, `hard_mask` or `soft_mask`) |
| `context_mask`, `width`, `height` | Inpaint Size from Mask |

| Output | Connect to |
|---|---|
| `merge_data` | Inpaint Merge `merge_data` |
| `image` | VAE Encode |
| `mask` | Set Latent Noise Mask |

## Grey masks

The mask is used as given, grey included - for example the canvas node's
`soft_mask` with strokes painted below 100 % brush opacity. Grey means
"change this a bit": it reaches the sampler through `mask`. With a
**Differential Diffusion** node on the model, grey acts as a per-pixel
denoise strength (cleaner than the sampler's normal mixing). Values below
2 % are ignored.

Merge then pastes the whole painted area back fully (with the soft edge),
so the grey counts once - in the sampler. *Settings > XenoForge Inpaint
Canvas > Grey paste-back > As painted* pastes grey areas back only partly
instead (grey then counts twice). A hard mask gives the same result either
way.

## Settings

- **width / height** - the sampling size. The area is widened on its short
  side to this aspect ratio, then scaled to exactly this size. It is a fixed
  target: with Inpaint Size from Mask connected, the size follows the mask
  (small areas scaled up, large ones at their own size). Left at 1024 x 1024
  without it, every area becomes square and is scaled to 1024 x 1024 - up or
  down.
- **upscale_method** - how the area is scaled, here and back in Merge.
- **blend_mode** - where the soft edge lies:
  - `outside` - the mask is grown by `blend_pixels`; the soft edge runs from
    the mask's edge outwards. Everything you painted is fully replaced.
  - `centered` - the soft edge runs across the mask's edge, half inside,
    half outside. Only the mask itself is sampled. 16 looks like Forge's
    mask blur 4.
  - `inside` - the soft edge runs from the mask's edge inwards. Only the
    mask is sampled and nothing outside it changes, pixel for pixel.
- **blend_pixels** - width of the soft edge in pixels (0 = hard edge).

## The area

Everything that is sampled or blended, plus the outline of `context_mask`.
Without `context_mask` there is no extra context beyond the soft edge, which
usually gives worse results - use Inpaint Size from Mask's `padding` for that.

If the area can't reach the target shape inside the image (e.g. a mask over
the full height of a wide image with a wide target), the image is extended
with its edge pixels; that part is sampled and cut away again by Merge.

## Empty mask

The whole image is used as the area. Stopping on an empty mask is done by
the canvas node and Inpaint Size from Mask (setting *Abort when the mask is
empty*).
