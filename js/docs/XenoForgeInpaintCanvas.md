# XenoForge Inpaint Canvas

A Forge-style inpaint canvas inside the node: load an image, paint the mask,
and wire `image` and `hard_mask` (or `soft_mask`) into your inpaint setup.

## Outputs

- `image` - the loaded image.
- `hard_mask` - every painted pixel fully masked, whatever its brush
  opacity. *Settings > XenoForge > Hard mask* can leave out
  faint strokes (e.g. 50 = as Forge: below 50 % opacity left out; default 0).
- `soft_mask` - as painted, with grey values: strokes painted below 100 %
  brush opacity give a partial mask.

## Getting an image in

- **Load image**, drag and drop a file onto the canvas, or paste (Ctrl+V
  with the pointer over it).
- **Send to Inpaint Canvas** on Preview Image / Save Image / Inpaint Result,
  or in the right-click menu of any node showing an image.
- An image of the same size keeps the mask (as Forge); another size clears it.
- **Clear image** in the node's right-click menu (title bar or grey area)
  empties the node - image and mask - e.g. before sharing a workflow.

## Painting

Shortcuts act while the pointer is over the canvas area.

| Input | Action |
|---|---|
| Left drag | Paint |
| Shift held / **E** | Erase (temporary / toggle) |
| **W** + wheel | Brush size |
| **A** + wheel | Brush opacity (5-100 %; one stroke does not build up on itself, the eraser always erases fully) |
| **Ctrl + click** | Fill the connected unpainted area (bounded by your strokes), at the brush opacity |
| **Ctrl + Shift + click** | Erase the connected painted area |
| Wheel | Zoom at the pointer |
| Right drag | Pan |
| **R** / Center | Re-center |
| **F** / Maximize | Maximize to the browser window (**Esc** or **F** to leave) |
| **Ctrl+C** / Copy | Copy the image (without the mask) to the clipboard as PNG |
| **Ctrl+Z** / **Ctrl+Y** | Undo / redo (canvas only) |
| **Ctrl+X** | Clear the mask |

The letter keys are defaults - *Settings > XenoForge >
Shortcuts* changes E, W, A, R, F and the letters of Ctrl+Z / Y / X (letters
only), with a *Reset to default* button. Ctrl+C, Ctrl+V, Shift and the mouse
are fixed. Button tooltips show the current keys.

The bottom bar shows the mask size (e.g. `Mask 412×380`): the box around all
masked areas, in image pixels. The yellow rectangle over the image is this
box; *Settings > XenoForge > Show a rectangle around the mask* turns it off,
and its color can be changed there too. It has no padding; **Inpaint Area Preview** shows the area with
padding.

## Empty mask

With *Settings > XenoForge > Abort when the mask is empty* on
(default), queueing with an empty mask (nothing painted at all) stops before
anything runs, with a message. Any stroke counts as painted, however faint.
Turn it off to pass an empty mask on.

## Typical inpaint chain

Canvas → Inpaint Prepare → VAE Encode → Set Latent Noise Mask → KSampler →
VAE Decode → Inpaint Merge → Inpaint Result. This matches Forge's *Only
masked* with *masked content: original*; **Inpaint Size from Mask** gives
Prepare webui-style padding and size, **Inpaint Steps** webui-style steps.
