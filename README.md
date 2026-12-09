# XenoForge Inpaint Canvas

A Forge-style inpaint canvas **inside a ComfyUI node**: load an image, paint
the mask right in the workflow, and wire the node's `image` and `mask` outputs
into your inpaint setup. No extra dialog, no separate editor window.

> **The example workflows need
> [ComfyUI-Inpaint-CropAndStitch](https://github.com/lquesada/ComfyUI-Inpaint-CropAndStitch)**
> (Inpaint Crop / Inpaint Stitch). Install it as well to use them.

Works with the classic node renderer and with Nodes 2.0. Every node has a
help page in ComfyUI's node help panel (select the node, then the **(i)**
button in the toolbar above it, or the node library).

## Nodes

All nodes are in the category *image/inpaint*.

### XenoForge Inpaint Canvas

The canvas: brush, eraser, fill, zoom, undo. Outputs `image` (IMAGE), `mask`
(MASK, binary: painted alpha >= 0.5) and `mask_soft` (MASK, as painted). A
brush softness setting is planned for a later version; until then both mask
outputs are the same, apart from the anti-aliased stroke edges. The workflow
stores only the file names, so reopening a workflow brings back the image
and the mask.

### XenoForge Inpaint Canvas (Auto-Mask)

The same canvas plus one-click character / background masking with a
segmentation model (see [Auto-mask](#auto-mask)). Same outputs.

### Inpaint Size from Mask

Gives *Inpaint Crop* Forge's "Only masked" behaviour:
- `context_mask` -> Crop's `optional_context_mask`: the mask's bounding box
  plus `padding` pixels per side, like Forge's "Only masked padding". Set
  Crop's `context_from_mask_extend_factor` to 1.0.
- `width` / `height` -> Crop's `output_target_width` / `output_target_height`:
  shaped like that area, so a tall mask gets a tall crop instead of a square
  one. Small areas are scaled up to `megapixels` (1.0 = 1024 x 1024); larger
  ones keep their own size unless `shrink_large` is on. `max_aspect` limits
  very thin areas; set `multiple` the same as Crop's `output_padding`.
- The node shows what it received and what it outputs (also in the console).

### Inpaint Steps

Gives core KSampler Forge's two img2img
step modes: by default it runs steps x denoise (Forge's default, e.g. 17 of
28 steps at denoise 0.6); `exact_steps` on always runs the set steps
(Forge's "do exactly the number of steps"). Wire its `steps`, `denoise` and
`seed` outputs into KSampler; the seed has the usual random / fixed control.
In steps x denoise mode the `denoise` output is slightly adjusted so
KSampler uses exactly Forge's schedule. The node shows how many steps run.

### Inpaint Result

Shows the result with a "Send to Inpaint Canvas" button. Connect `result` (e.g. Inpaint Stitch's output) and,
optionally, `original` (e.g. the canvas image) for a compare slider: the
original is shown left of a divider that follows the pointer. Mouse wheel
zooms at the cursor, right-drag pans, R or double-click fits, F maximizes
(Esc leaves); the divider keeps working while zoomed. The bottom bar shows
the result size and has Center / Maximize, as on the canvas; after a run it
also shows a red "Result not applied yet" until the result is sent back.
Works in both node renderers. It saves nothing permanently (like Preview
Image): wire the result into Save Image as well to keep every result.

## Example workflow

![SDXL inpaint example workflow](example_workflows/xenoforge-inpaint-sdxl.png)

An SDXL inpaint loop like Forge's *Only masked*: canvas → Inpaint Crop →
VAE Encode → Set Latent Noise Mask → KSampler → VAE Decode → Inpaint Stitch →
Inpaint Result (+ Save Image), with Inpaint Size from Mask and Inpaint Steps.

- **Open it:** ComfyUI's **Templates** browser lists it under this pack, or
  drag the image above (it contains the workflow) or
  [`example_workflows/xenoforge-inpaint-sdxl.json`](example_workflows/xenoforge-inpaint-sdxl.json)
  into ComfyUI.
- **Needs** [ComfyUI-Inpaint-CropAndStitch](https://github.com/lquesada/ComfyUI-Inpaint-CropAndStitch)
  for Inpaint Crop / Stitch.
- Pick your SDXL checkpoint in *Load Checkpoint* (the workflow has the
  placeholder `your_sdxl_model.safetensors`), load an image into the canvas,
  paint, queue, then **Send to Inpaint Canvas** for the next pass.

## Getting an image in

- **Load image** button, drag and drop a file onto the canvas, or **paste**
  (Ctrl+V while the pointer is over it).
- **Send to Inpaint Canvas**: a button on Preview Image / Save Image nodes, and
  an entry in the right-click menu of any node that shows an image. It goes to
  the canvas node that feeds into that node; if there is none, to the only
  canvas, otherwise you get a menu. With a batch, select an image in the grid
  first. The button hides itself while the workflow has no canvas node.
- An image of the same size keeps the current mask (like Forge); a different
  size clears it.

## Painting

Shortcuts work while the pointer is over the node's canvas area. They use
only letters, modifiers and the mouse wheel, so they work on any keyboard
layout.

| Input | Action |
|---|---|
| Left drag | Paint |
| Shift held / **E** | Erase (temporary / toggle) |
| **W** + wheel | Brush size |
| **Ctrl + click** | Fill the connected unpainted area (bounded by your strokes) |
| **Ctrl + Shift + click** | Erase the connected painted area |
| Wheel | Zoom at the pointer |
| Right drag | Pan |
| **R** | Re-center |
| **F** | Maximize to the browser window (**Esc** or **F** to leave) |
| **Ctrl+Z** / **Ctrl+Y** | Undo / redo (canvas only) |
| **Ctrl+X** | Clear the mask |

On macOS use Cmd instead of Ctrl for the fill.

The bottom bar shows the mask size (e.g. `Mask 412×380`): the
box around all masked areas, in image pixels. Use it to see at a glance
whether the inpaint area is far smaller or larger than your model's native
resolution.

Unsaved painting survives ComfyUI's own workflow undo and switching workflow
tabs (kept in the browser until the page is reloaded).

## Auto-mask

The Auto-Mask node has these settings and buttons below the canvas:

| Control | Effect |
|---|---|
| **Mask character** | Replaces the mask with a mask of the main subject |
| **Mask background** | The same, inverted |
| **Model** | Segmentation model |
| **Grow** | Grows (+) or shrinks (-) the mask, -32 to 32 pixels |
| **Threshold** | Model confidence needed to count as subject, 1 to 254 |

The model runs once per image and model; switching character / background
and moving the sliders reuses that result. Each auto-mask is one undo step,
and the result is ordinary paint you can edit. If a workflow is running, the
mask request waits for it to finish. These are salient-object models: they
mask what stands out, which is usually (not always) the character.

### Models

Weights download on first use into standard ComfyUI model folders (they also
work with `extra_model_paths.yaml`):

| Model | Size | Folder |
|---|---|---|
| BiRefNet-V2 DIS5K | 0.6 GB | `models/BiRefNet/BiRefNet-V2-DIS5K/` |
| BiRefNet-V2 lite | 0.07 GB | `models/BiRefNet/BiRefNet-V2_lite-DIS5K/` |
| BiRefNet-V2 HRSOD | 0.6 GB | `models/BiRefNet/BiRefNet-V2-HRSOD/` |
| BiRefNet (ComfyUI core) | 0.4 GB | `models/background_removal/birefnet.safetensors` (shared with ComfyUI's *Load Background Removal Model*) |
| InSPyReNet base / fast | 0.4 GB each | `models/inspyrenet/` |

The BiRefNet models need nothing beyond ComfyUI itself. **InSPyReNet needs the
optional Python package `transparent-background`** (not installed by this
pack, because it brings its own OpenCV and other packages). If it is missing,
the InSPyReNet models are greyed out in the settings; to use them, install it
into ComfyUI's Python (`pip install transparent-background`) and restart.

## Settings

*Settings → XenoForge Inpaint Canvas*:

- Mask overlay color, opacity and style (solid, checkerboard in the overlay
  color, black / white checkerboard): display only, the mask outputs don't
  change.
- Undo steps (default 16, max 50).
- Show the "Send to Inpaint Canvas" button on Preview / Save Image /
  Inpaint Result nodes. After a run the button reads "⚠ Send to Inpaint
  Canvas" until the result is sent back.
- Abort when the mask is empty (default on): the run stops before it starts
  if the canvas mask is empty; Inpaint Size from Mask checks it too.
- Max steps (default 50): upper limit of the steps field on Inpaint Steps.
- Auto-mask: default model and which models appear in the dropdown.

## Install

- **ComfyUI-Manager**: *Custom Nodes Manager* → search "XenoForge Inpaint
  Canvas" → Install, or *Install via Git URL* with
  `https://github.com/Xeno443/ComfyUI-XenoForgeInpaintCanvas`.
- **Manually**: clone the repository into `ComfyUI/custom_nodes/`.

Then restart ComfyUI. There are no Python requirements.

## Notes

- Each changed mask is saved as a PNG in `input/xenoforge-inpaint-canvas/`
  when the workflow is queued (like ComfyUI's own mask editor).
- Canvas nodes inside subgraphs are not offered as send-to targets yet.
- The Auto-Mask buttons call a server route of this pack directly (not a
  queue job), so they work only in the ComfyUI web UI. Saved workflows run
  anywhere, including headless / API: the nodes just read the saved files.

## License

MIT, see [LICENSE](LICENSE). Third-party code in `automask/birefnet_v2/`:

- BiRefNet-V2 model code by Peng Zheng
  ([BiRefNet-V2](https://github.com/ZhengPeng7/BiRefNet-V2)), MIT.
- An extract of the DINOv3 backbone from
  [timm](https://github.com/huggingface/pytorch-image-models) by Ross
  Wightman, Apache License 2.0 (see `automask/birefnet_v2/NOTICE`).

Model weights are not part of this repository:

- **BiRefNet-V2** uses a DINOv3 backbone, so the **DINOv3 License** applies to
  its weights (`LICENSE-DINOv3.md`, downloaded with them). It allows
  commercial use but has use restrictions and is not an OSI open-source
  license.
- **BiRefNet (ComfyUI core)**: from the
  [Comfy-Org/BiRefNet](https://huggingface.co/Comfy-Org/BiRefNet) repository.
- **InSPyReNet**: through the
  [transparent-background](https://github.com/plemeri/transparent-background)
  library, MIT.
