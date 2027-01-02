# Inpaint Area Preview

Shows the part of the image that is sent to the sampler, padding included,
**live while you paint the mask** - no run needed.

Use it to check how much of the surroundings the model gets to see, and to
spot a forgotten dot far away that makes the area much larger.

## Connecting it

- `source` - any output that comes after **Inpaint Prepare**, e.g. its
  `image`. If Prepare sits inside a subgraph, as in the example workflows,
  use the subgraph's output.

The node follows the connection back to Prepare and reads its settings and
those of Inpaint Size from Mask. It is not part of a run and costs no
generation time.

Image and mask can come from an Inpaint Canvas node, or from ComfyUI's
**Load Image**: then the preview follows when you save the mask in ComfyUI's
mask editor.

## The numbers

`Area 167×264 → 832×1312` in the bottom bar:

- **Left** - the area cut out of the image, padding included, in image
  pixels.
- **Right** - the size it is scaled to for sampling. Inpaint Merge scales the
  result back.

Right much larger than left: the area is enlarged, so the model can add fine
detail. About the same: it is sampled at its own size. Smaller: it is shrunk
(e.g. with `shrink_large` on).

The preview follows `padding`, `megapixels`, `blend_pixels` and the other
settings as you change them. If the area is larger than the image, the
image's edge pixels are repeated, as Prepare does.

## View

| Input | Action |
|---|---|
| Mouse wheel | Zoom at the pointer |
| Right drag | Pan |
| **R** / double-click / Center | Fit the area |
| **F** / Maximize | Maximize to the browser window (**Esc** or **F** to leave) |
| **Ctrl+C** / Copy | Copy the area to the clipboard as PNG |

## When there is no live preview

If another node changes the image or mask on the way, or calculates a value
such as `width`, the area is only known during a run. The node then says why
and shows the area of the last run.

To see only the box around the mask, without padding, right in the Inpaint
Canvas: *Settings > XenoForge > Show a rectangle around the mask*.
