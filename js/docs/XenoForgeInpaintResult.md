# Inpaint Result

Shows the inpaint result with a **Send to Inpaint Canvas** button, and
optionally compares it with the original.

## Inputs

- `result` - the result, e.g. Inpaint Stitch's output.
- `original` (optional) - the original, e.g. the canvas node's image. Adds
  the compare view.

## Compare view

With `original` connected, the original is shown left of a white divider,
the result right of it. The divider follows the pointer - no dragging. After
a new result the divider sits at the left edge, so the result is fully
visible.

| Input | Action |
|---|---|
| Mouse wheel | Zoom at the pointer |
| Right drag | Pan |
| **R** / double-click / Center | Fit the image |
| **F** / Maximize | Maximize to the browser window (**Esc** or **F** to leave) |

Zoom and pan are kept between runs while the image size stays the same, so
loop after loop can be compared at the same spot. The divider keeps working
while zoomed.

## Send back

**Send to Inpaint Canvas** loads the result into the canvas node for the next
pass. After a run the button reads **⚠ Send to Inpaint Canvas** and the
bottom bar shows **Result not applied yet** until the result is sent.

With a batch, the arrows at the bottom step through the images; the one shown
is sent.

## Saving

The node saves nothing permanently (like Preview Image). To keep every
result, connect the result to a **Save Image** node as well.
