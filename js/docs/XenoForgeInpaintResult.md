# Inpaint Result

Shows the inpaint result with a **Send to Inpaint Canvas** button, and
optionally compares it with the original.

## Inputs

- `result` - the result, e.g. Inpaint Merge's output.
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
| **Ctrl+C** / Copy | Copy the result shown to the clipboard as PNG |

R and F are the canvas's Center / Maximize keys - changeable in *Settings >
XenoForge Inpaint Canvas > Shortcuts*.

Zoom and pan are kept between runs while the image size stays the same, so
loop after loop can be compared at the same spot. The divider keeps working
while zoomed.

## Live preview

While the sampler runs, the image area shows ComfyUI's live preview large,
with the current step in the bottom bar. When the result arrives, the node
switches to it (zoom as before); a cancelled run goes back to the last
result.

With **Inpaint Prepare** in the workflow, the preview is blended into the
canvas image through Prepare's soft mask - only the masked part changes, the
rest is the real original:

- **area** (default) - the inpaint area, like Forge's live preview.
- **full image** - the same in the whole image.
- **off** - no preview.

Set in *Settings > XenoForge Inpaint Canvas > Live preview*. Without
Prepare, the plain preview image is shown.

Quality and size come from ComfyUI's own preview settings: *Settings >
Live preview method* (must not be "none"; TAESD needs its small decoder in
`models/vae_approx`) and the launch option `--preview-size` (default 512 px).
With a batch, ComfyUI previews only the first image.

With ComfyUI-VideoHelperSuite's *Display animated previews when sampling*
on, its previews are shown instead (VHS limits them to 512 px).

## Send back

**Send to Inpaint Canvas** loads the result into the canvas node for the next
pass. After a run the button reads **⚠ Send to Inpaint Canvas** and the
bottom bar shows **Result not applied yet** until the result is sent.

With a batch, the arrows at the bottom step through the images; the one shown
is sent.

**Clear result** in the node's right-click menu empties the view.

## Saving

The node saves nothing permanently (like Preview Image). To keep every
result, connect the result to a **Save Image** node as well.
