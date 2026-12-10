# XenoForge Inpaint Canvas

A Forge-style inpaint canvas **inside a ComfyUI node**: load an image, paint
the mask right in the workflow, and wire the node's `image` and `mask` outputs
into your inpaint setup. No extra dialog, no separate editor window.

## Features

What this pack adds on top of standard ComfyUI:

- **Paint the mask inside the node** - brush, eraser, undo / redo, zoom,
  pan and a maximized view, right in the workflow instead of the separate
  mask editor.
- **Paint-bucket fill** - Ctrl + click fills the area enclosed by your
  strokes.
- **One-click auto-mask** - mask the character or the background with a
  segmentation model, then refine it by hand.
- **Send-to loop** - send any result back into the canvas with one click
  (Preview / Save Image, Inpaint Result, any node's right-click menu), as in
  Forge's "send to inpaint".
- **Result view** - compare slider against the original, a reminder until
  the result is sent back, and a large live preview while sampling in which
  only the masked part changes.
- **Copy and paste** - copy the image or result with a button or Ctrl+C;
  paste or drop images into the canvas.
- **Keyboard-layout-proof shortcuts** - letters only, changeable in the
  settings.
- **Forge-style inpaint helpers** - "Only masked" crop and merge (padding
  in pixels, Forge's mask blur) and Forge's step modes.
- **No extra Python requirements, no model-specific code** - should work
  with any model ComfyUI can sample with; an SDXL example workflow is in
  ComfyUI's template browser.

Works with the classic node renderer and with Nodes 2.0. Every node has a
help page in ComfyUI's node help panel (select the node, then the **(i)**
button in the toolbar above it, or the node library).

## Nodes

All nodes are in the category *image/inpaint*. Click a picture for the full
size; each node also has a longer help page in ComfyUI (see above).

### XenoForge Inpaint Canvas

<p align="center"><a href="images/XenoForge_Inpaint_Canvas.png"><img src="images/thumbs/XenoForge_Inpaint_Canvas.jpg" alt="XenoForge Inpaint Canvas"></a></p>

Paint an inpaint mask directly on an image, inside the node. Load an image,
paint, and wire `image` and `mask` into your inpaint chain; the workflow
keeps image and mask (by file name) when it is saved and reopened.

- **Load image** - opens a file dialog. You can also drop a file onto the
  image area, paste with Ctrl+V, or use *Send to Inpaint Canvas* on another
  node.
- **Brush / Eraser** - paint or erase the mask (E toggles, hold Shift for a
  temporary eraser).
- **Size slider** - brush size in image pixels, 1-300 (also W + mouse wheel).
- **Undo / Redo** - undo for the canvas only (Ctrl+Z / Ctrl+Y); the number
  of steps is in the settings.
- **Clear** - removes the whole mask (Ctrl+X).
- **Copy** - copies the image (without the mask) to the clipboard as PNG
  (Ctrl+C).
- **Center** - fits the image back into the view (R).
- **Maximize** - shows the editor in the whole browser window (F, Esc to
  leave).
- **Bottom bar** - the mask size (e.g. `Mask 412×380`, the box around all
  masked pixels) and status messages.
- **Outputs** - `image`; `mask` (binary: painted coverage of 50 % or more);
  `mask_soft` (as painted - the same as `mask` apart from anti-aliased stroke
  edges until brush softness arrives).

All shortcuts: [Painting](#painting).

### XenoForge Inpaint Canvas (Auto-Mask)

<p align="center"><a href="images/XenoForge_Inpaint_Canvas_Automask.png"><img src="images/thumbs/XenoForge_Inpaint_Canvas_Automask.jpg" alt="XenoForge Inpaint Canvas (Auto-Mask)"></a></p>

The same canvas plus one-click masking of the character or the background
with a segmentation model - a quick start for a clean subject mask that you
then refine by hand.

- **Everything of the canvas node** above, plus:
- **model** - the segmentation model (which ones appear: settings; see
  [Models](#models)).
- **grow** - grows (+) or shrinks (-) the auto-mask, -32 to 32 pixels.
- **threshold** - how sure the model must be that a pixel is the subject,
  1-254 (default 128); higher = tighter mask.
- **Mask character** - replaces the mask with a mask of the main subject.
- **Mask background** - the same, inverted.
- While the model runs, the bottom bar shows a yellow **Processing ...**
  (the first use of a model downloads it).

More: [Auto-mask](#auto-mask).

### Inpaint Size from Mask

<p align="center"><a href="images/Inpaint_Size_from_Mask.png"><img src="images/thumbs/Inpaint_Size_from_Mask.jpg" alt="Inpaint Size from Mask"></a></p>

Forge's "Only masked" behaviour for *Inpaint Prepare*: a fixed padding in
pixels around the mask, and a sampling size shaped like the masked area.
Connect `context_mask`, `width` and `height` to Prepare's inputs of the
same name.

- **mask** (input) - usually the canvas node's `mask`.
- **megapixels** - target sampling size, 1.0 = 1024 x 1024; smaller areas
  are scaled up to it (that is where the extra detail comes from).
- **padding** - context around the mask in pixels per side, like Forge's
  "Only masked padding".
- **shrink_large** - also scale areas larger than the target down to it.
  Off: they are sampled at their own size, as in Forge.
- **max_aspect** - longest side / shortest side at most; thinner areas get
  extra context on the short side.
- **multiple** - rounds width / height up to a multiple of this (32 suits
  SDXL).
- **Outputs** - `width`, `height`, `context_mask` (the mask's box plus
  padding - only its outline counts).
- **Info box** - after a run: what came in and what goes out, e.g.
  `In: mask 707x299, +32 px = 771x350` / `Out: 1536x704 (1.03 MP), upscaled`.

Padding compared to Forge / A1111:
[help page](js/docs/XenoForgeInpaintSizeFromMask.md).

### Inpaint Prepare

<p align="center"><a href="images/Inpaint_Prepare.png"><img src="images/thumbs/Inpaint_Prepare.jpg" alt="Inpaint Prepare"></a></p>

Cuts the masked area out of the image and scales it to the sampling size;
**Inpaint Merge** puts the result back. Usually: canvas + Inpaint Size from
Mask → Prepare → VAE Encode / Set Latent Noise Mask → KSampler → VAE Decode
→ Merge.

- **image**, **mask** (inputs) - usually from the canvas node.
- **context_mask** (optional input) - area to include at least, from
  Inpaint Size from Mask.
- **width / height** - sampling size (fixed target; usually from Inpaint
  Size from Mask).
- **upscale_method** - how the area is scaled, here and back in Merge.
- **blend_mode** - where the soft edge between new and original lies:
  `centered` (default) runs across the mask's edge, like Forge's mask blur;
  `outside` grows the mask and lies outside it, so everything painted is
  fully replaced; `inside` lies inside the mask and nothing outside it
  changes.
- **blend_pixels** - width of the soft edge in pixels (default 16 =
  Forge's mask blur 4).
- **Outputs** - `merge_data` (for Merge), `image` (the area at width x
  height, for VAE Encode), `mask` (for Set Latent Noise Mask).

More: [help page](js/docs/XenoForgeInpaintPrepare.md).

### Inpaint Merge

<p align="center"><a href="images/Inpaint_Merge.png"><img src="images/thumbs/Inpaint_Merge.jpg" alt="Inpaint Merge"></a></p>

Scales the sampled area back and blends it into the original with
Prepare's soft edge. Pixels outside the area stay exactly as they were - no
VAE round trip there.

- **merge_data** (input) - from Inpaint Prepare.
- **image** (input) - the sampled area, from VAE Decode.
- **Output** - `image`, the full-size result (e.g. for Inpaint Result and
  Save Image).

More: [help page](js/docs/XenoForgeInpaintMerge.md).

### Inpaint Steps

<p align="center"><a href="images/Inpaint_Steps.png"><img src="images/thumbs/Inpaint_Steps.jpg" alt="Inpaint Steps"></a></p>

Forge's two img2img step modes and a seed for core *KSampler*. Connect
`steps`, `denoise` and `seed` to KSampler's inputs of the same name and set
the values here.

- **steps** - sampling steps (default 30; upper limit: *Max steps* in the
  settings).
- **denoise** - denoising strength (default 0.35).
- **exact_steps** - off: runs steps x denoise, Forge's default (11 of 30
  steps at 0.35). On: always runs the set steps (Forge's "do exactly the
  number of steps").
- **seed** - the number that starts the noise; same seed + same settings =
  same image.
- **control after / before generate** - what happens to the seed with each
  queue: *randomize*, *fixed*, *increment*, *decrement* (ComfyUI standard).
- **Outputs** - `steps`, `denoise` (slightly adjusted in steps x denoise mode
  so KSampler uses exactly Forge's schedule), `seed`.
- **Info box** - after a run: how many steps run, e.g. `Runs 11 of 30 steps`.

### Inpaint Result

<p align="center"><a href="images/Inpaint_Result.png"><img src="images/thumbs/Inpaint_Result.jpg" alt="Inpaint Result"></a></p>

Shows the inpaint result, compares it with the original, and sends it back
to the canvas for the next pass. It saves nothing permanently (like Preview
Image) - connect the result to a Save Image node as well to keep every
result.

- **result** (input) - the result, e.g. Inpaint Merge's output.
- **original** (optional input) - the original, e.g. the canvas image; adds
  the compare view.
- **Send to Inpaint Canvas** - loads the result into the canvas node. After a
  run it reads "⚠ Send to Inpaint Canvas" until the result is sent back.
- **Compare view** - the original left of a divider that follows the
  pointer, the result right of it; after a new result the divider starts at
  the left edge. Mouse wheel zooms, right-drag pans, R or double-click fits;
  the zoom is kept between runs of the same size.
- **Copy** - copies the result shown to the clipboard as PNG (Ctrl+C).
- **Center / Maximize** - as on the canvas (R, F, Esc).
- **Bottom bar** - the result size; a red "Result not applied yet" until the
  result is sent back.
- **Batch** - arrows at the bottom step through the images; the one shown is
  sent.
- **Live preview** - while sampling, the image area shows ComfyUI's live
  preview large, with the step in the bottom bar. With Inpaint Prepare in
  the workflow, the preview is blended into the original through the soft
  mask, so only the masked part changes (setting: area / full image / off).
  Quality and size follow ComfyUI's own preview settings (*Live preview
  method*, launch option `--preview-size`). VideoHelperSuite's animated
  sampling previews work too (limited to 512 px by VHS).

## Example workflow

![SDXL inpaint example workflow](example_workflows/xenoforge-inpaint-sdxl-v2.png)

An SDXL inpaint loop like Forge's *Only masked*: canvas → Inpaint Prepare →
VAE Encode → Set Latent Noise Mask → KSampler → VAE Decode → Inpaint Merge →
Inpaint Result (+ Save Image), with Inpaint Size from Mask and Inpaint Steps.
Needs only this pack and ComfyUI. The sampling and merging nodes sit in the
*Generation Subgraph*; its node shows cfg, sampler, scheduler, blend_mode
and blend_pixels, so there is no need to open it.

- **Open it:** ComfyUI's **Templates** browser lists it under this pack, or
  drag the image above (it contains the workflow) or
  [`example_workflows/xenoforge-inpaint-sdxl-v2.json`](example_workflows/xenoforge-inpaint-sdxl-v2.json)
  into ComfyUI.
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
| **Ctrl+C** | Copy the image (without the mask) to the clipboard |

On macOS use Cmd instead of Ctrl for the fill.

The letter keys above are defaults: *Settings → XenoForge Inpaint Canvas →
Shortcuts* changes eraser, brush size, center, maximize, undo, redo and
clear (letters only, so every keyboard layout works), with a *Reset to
default* button. Ctrl+C, Ctrl+V, Shift and the mouse are fixed.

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
- Live preview in Inpaint Result: area (default) / full image / off.
- Shortcuts: the letter keys of eraser, brush size, center, maximize, undo,
  redo and clear; *Reset to default* button.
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
