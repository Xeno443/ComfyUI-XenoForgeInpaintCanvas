# XenoForge

Forge-style comfort for ComfyUI. At its heart is an inpaint canvas **inside a
node**: load an image, paint the mask right in the workflow, and wire the
node's `image` and mask outputs into your inpaint setup. No extra dialog, no
separate editor window. Around it: ControlNet in one node, a prompt node,
Forge-style saving, upscaling and background removal.

(Until 0.6 this pack was called "XenoForge Inpaint Canvas".)

## Features

What this pack adds on top of standard ComfyUI:

- **Paint the mask inside the node** - brush, eraser, undo / redo, zoom,
  pan and a maximized view, right in the workflow instead of the separate
  mask editor.
- **Paint-bucket fill** - Ctrl + click fills the area enclosed by your
  strokes.
- **Soft masks** - a brush opacity slider paints "change this a bit"; with
  ComfyUI's Differential Diffusion each area gets its own denoise strength.
- **One-click auto-mask** - mask the character or the background with a
  segmentation model, then refine it by hand.
- **Send-to loop** - send any result back into the canvas with one click
  (Preview / Save Image, Inpaint Result, any node's right-click menu), as in
  Forge's "send to inpaint".
- **Result view** - compare slider against the original with optional
  large live preview during sampling (full image or bbox).
- **See the inpaint area while you paint** - a preview of exactly what is sent
  to the sampler, padding included, without a run.
- **Forge-style inpaint helpers** - "Only masked" crop and merge (padding
  in pixels, Forge's mask blur) and Forge's step modes.
- **ControlNet in one node** - image, preprocessor, map preview and ControlNet
  together: Canny, Depth, OpenPose, Scribble and Lineart for SDXL and Anima,
  without other node packs.
- **Prompt node with switchable blocks** - one block per character or
  area, switched on and off with a click or Alt + number, so you inpaint one
  part at a time without retyping the prompt. With tag autocomplete.
- **Forge-style saving** - Forge's folders and file names
  (`img2img-images/<date>/00012-<seed>.png`) and Forge / A1111 generation
  info in the PNG.
- **Upscale by button** - paste an image, pick Lanczos or an upscale model,
  set the scale, press the button, copy it or send it to the canvas, all
  without running the workflow.
- **Remove the background by button** - paste an image, press the button, copy
  the cut-out with transparency, also without running the workflow.
- **Lock the view** - stops the mouse wheel from zooming the workflow by accident
  while you paint.
- **No extra Python requirements, and inpainting for any model** - the inpaint
  nodes should work with any model ComfyUI can sample with (ControlNet: SDXL
  and Anima); SDXL and Krea 2 example workflows are in ComfyUI's template
  browser.

Works with the classic node renderer and with Nodes 2.0. Every node has a
help page in ComfyUI's node help panel (select the node, then the **(i)**
button in the toolbar above it, or the node library).

## Nodes

The inpaint nodes are in the category *image/inpaint*, XenoForge Prompt in
*model/conditioning* (next to CLIP Text Encode), XenoForge ControlNet in
*model/conditioning/controlnet*, XenoForge Save Image in
*image* (next to Save Image), XenoForge Upscale in *image/upscaling*,
XenoForge Remove Background in *image/background removal*, XenoForge Lock View in *utils*. Click a picture for the full size; each node also has a longer help page in ComfyUI (see above).

### XenoForge Inpaint Canvas

<p align="center"><a href="images/XenoForge_Inpaint_Canvas.png"><img src="images/thumbs/XenoForge_Inpaint_Canvas.jpg" alt="XenoForge Inpaint Canvas"></a></p>

Paint an inpaint mask directly on an image, inside the node. Load an image,
paint, and wire `image` and `soft_mask` (or `hard_mask`) into your inpaint
chain; the workflow keeps image and mask (by file name) when it is saved and
reopened.

- **Load image** - opens a file dialog. You can also drop a file onto the
  image area, paste with Ctrl+V, or use *Send to Inpaint Canvas* on another
  node.
- **Brush / Eraser** - paint or erase the mask (E toggles, hold Shift for a
  temporary eraser).
- **Size slider** - brush size in image pixels, 1-300 (also W + mouse wheel).
- **Opacity slider** - how strongly a stroke masks, 5-100 % (also A + mouse
  wheel). One stroke does not build up on itself; overlapping strokes do.
  The fill uses it too; the eraser always erases fully.
- **Undo / Redo** - undo for the canvas only (Ctrl+Z / Ctrl+Y); the number
  of steps is in the settings.
- **Clear** - removes the whole mask (Ctrl+X).
- **Copy** - copies the image (without the mask) to the clipboard as PNG
  (Ctrl+C).
- **Center** - fits the image back into the view (R).
- **Maximize** - shows the editor in the whole browser window (F, Esc to
  leave).
- **Bottom bar** - the mask size (e.g. `Mask 412×380`, the box around all
  masked pixels) and status messages. The yellow rectangle over
  the image is this box (*Settings → Show a rectangle around the mask*).
- **Right-click menu** (title bar or grey area) - *Clear image* empties the
  node (image and mask), e.g. before sharing a workflow.
- **Outputs** - `image`; `soft_mask` (as painted, grey where you painted
  below 100 %); `hard_mask` (every painted pixel fully masked, whatever its
  opacity; *Settings → Hard mask* can leave out faint strokes). With 100 %
  strokes both are the same.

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

- **mask** (input) - the canvas node's `soft_mask` or `hard_mask`.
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
- **Grey masks** (e.g. `soft_mask`) - the grey goes to the sampler as it is
  ("change this a bit"; with Differential Diffusion a per-area denoise
  strength). Merge then pastes the whole painted area back fully, so the
  grey counts once (*Settings → Grey paste-back*).

More: [help page](js/docs/XenoForgeInpaintPrepare.md). How blending, grey
masks and Differential Diffusion work, in plain English:
[docs/inpaint-masks-explained.md](docs/inpaint-masks-explained.md).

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
- **Right-click menu** - *Clear result* empties the view.
- **Live preview** - while sampling, the image area shows ComfyUI's live
  preview large, with the step in the bottom bar. With Inpaint Prepare in
  the workflow, the preview is blended into the original through the soft
  mask, so only the masked part changes (setting: area / full image / off).
  Quality and size follow ComfyUI's own preview settings (*Live preview
  method*, launch option `--preview-size`). VideoHelperSuite's animated
  sampling previews work too (limited to 512 px by VHS).

### Inpaint Area Preview

<p align="center"><a href="images/Inpaint_Area_Preview.png"><img src="images/thumbs/Inpaint_Area_Preview.jpg" alt="Inpaint Area Preview"></a></p>

Shows the part of the image that is sent to the sampler, padding included,
live while you paint the mask - no run needed. A forgotten dot far away that
makes the area much larger shows up at once.

- **source** (input) - any output that comes after Inpaint Prepare, e.g. its
  `image`, or the output of a subgraph that contains it (as in the example
  workflows). The node follows the connection back to Prepare; it is not part
  of a run.
- **Bottom bar** - e.g. `Area 167×264 → 832×1312`: the area in image pixels →
  the size it is sampled at. The larger the right side compared to the left,
  the more detail the model can add.
- **Works with** the Inpaint Canvas nodes and with ComfyUI's Load Image: then
  it follows when you save the mask in ComfyUI's mask editor.
- **Copy / Center / Maximize** - as on Inpaint Result.
- If a value is only known during a run (e.g. a width calculated by another
  node), the node says so and shows the area of the last run.

More: [help page](js/docs/XenoForgeInpaintAreaPreview.md).

### XenoForge Prompt

<p align="center"><a href="images/Prompt.png"><img src="images/thumbs/Prompt.jpg" alt="XenoForge Prompt"></a></p>

Positive and negative prompt built from blocks you switch on and off. Made
for inpainting one character or area at a time: keep every character's tags
in the node and switch on only the ones you are working on. Replaces the two
CLIP Text Encode nodes (positive and negative).

- **BASE** - the always-on part of each prompt (quality tags, scene).
- **Blocks** - below BASE, one per character, background, etc. Click a row
  to open it, click it again to close it; *+ block* adds one, ✕ deletes it
  (Ctrl+Z brings it back), drag ≡ to reorder, rename it while it is open.
  The header buttons open / close all blocks.
- **On / off** - click the dot, or Alt + its number (Alt+1 … Alt+0, works
  anywhere in the window, for the prompt node used last). Shift+click or
  Alt+Shift+number = **solo**: only this block on in its section.
- **Negative section** - its own BASE and blocks, switched independently.
- **Linked blocks** - ⛓ links a block to others: it then counts only while
  at least one of them is on. For tags between characters such as
  *holding hands*: linked to both characters, it drops out when you work on
  neither. A dashed dot = switched on, but waiting for its links. Links that
  would form a circle are greyed out.
- **Tag autocomplete** - suggestions at the cursor while typing; arrows,
  Tab / Enter to insert, Esc to close; arrow-down on the last one or
  *▾ more* shows more. A danbooru / e621 tag list is included; your own
  lists (tagcomplete CSV format) go in `ComfyUI/user/xenoforge_tags/`.
- **Comments and random choice** - as in ComfyUI's own prompt box: `/* … */`
  and `//` comments are removed, `{red|blue}` picks one option per run.
  Lines starting with `#` are comments too (as in Forge Neo).
- **clip** (optional input) - without it the node only builds the text
  (`positive_text` / `negative_text`), e.g. for other encode nodes; using a
  conditioning output without clip stops the run with a clear message.
- **base_positive / base_negative** (optional inputs) - text from another
  node replaces that BASE.
- **Ø neg** - an empty negative becomes a zeroed-out conditioning (as
  ConditioningZeroOut) instead of an encoded empty text; for models that
  ignore the negative, e.g. Flux at CFG 1. Dimmed while the negative has
  text (it only acts on an empty one).
- **Outputs** - `positive`, `negative` (conditioning), `positive_text`,
  `negative_text` (the text that was encoded).

### XenoForge Save Image

<p align="center"><a href="images/Save_Image.png"><img src="images/thumbs/Save_Image.jpg" alt="XenoForge Save Image"></a></p>

Save Image with Forge's folders, file names and metadata, in the category
*image*. Saves to `output/<folder>/<date>/00012-<seed>.png` (folder default
`img2img-images`, running number as in Forge) and writes Forge / A1111
generation info (`parameters`: prompts, steps, sampler, schedule type, CFG,
seed, size, model hash, model, denoising strength) into the PNG, next to
ComfyUI's own workflow. The model hash is calculated as in Forge Neo (sha256,
Civitai matches models by it) on the first save with a model, then cached. The values are read from the workflow (nearest KSampler, its
prompts, model and settings - Inpaint Steps' values when it feeds the
sampler); anything that can't be read for sure is left out. Without a
KSampler (e.g. SamplerCustomAdvanced) no Forge info is written. Shows the image
with the *Send to Inpaint Canvas* button, like Save Image, and a bar (as in
Inpaint Result) with the file name and size, *Save* (copies the image into
`output/images/` for finished ones, as Forge's Save button), *Copy* and *Open
folder* (shows the file in Explorer / Finder when ComfyUI runs on the same
computer).

### XenoForge Upscale

<p align="center"><a href="images/XenoForge_Upscale.png"><img src="images/thumbs/XenoForge_Upscale.jpg" alt="XenoForge Upscale"></a></p>

Scales an image up or down (0.1 to 4 times) at the push of a button, with
Lanczos or an upscale model from `models/upscale_models/`. Use it in a
workflow to upscale an image without having to run the whole workflow.

Paste, drop or load an image, set the scale, press *Scale image*, then copy
the result or send it to the Inpaint Canvas. The bar shows the size before and
after, live: yellow = not scaled yet, green = done. Every press scales the
original again, not the image shown; to scale a result further, make it the
new original with *Apply* in the bar. Width and height are rounded to a
*multiple* (default 32, 0 = off) by cutting a few pixels at the edges, without
stretching; the bar shows how many and on which side.

It works in parallel to the workflow: a run never scales anything. Like Load
Image, the `image` output hands out the image the node shows - the scaled one,
or the original if you haven't scaled it.

An upscale model always runs at its own factor (e.g. 4x), then Lanczos brings
the result to the size you set. The button sends it to ComfyUI's queue as a
small job of its own: it waits for a running workflow, shows its progress in
the bar and can be cancelled like any job.

### XenoForge Remove Background

<p align="center"><a href="images/XenoForge_rembg.png"><img src="images/thumbs/XenoForge_rembg.jpg" alt="XenoForge Remove Background"></a></p>

Cuts the subject out of an image at the push of a button; the background
becomes transparent. Paste, drop or load an image, pick a model (the same as
for the [auto-mask](#auto-mask)), press *Remove background*, then copy the
result. Soft edges such as hair stay soft, and the old background color is
taken out of them.

*threshold* 0 (default) gives soft edges; higher values give hard edges and
remove faint remains of the background.

*clean_up* (default on) removes the faint haze models leave in the background
and makes the subject fully opaque.

*crop_to_subject* cuts off the empty area around the subject and can be
switched after the removal; off, the cut-out keeps the size of the original.

It works in parallel to the workflow: a run never removes anything, the node
hands out the image it shows. The `image` output has transparency (Save Image
writes a transparent PNG), `mask` is the subject.

### XenoForge ControlNet

<p align="center"><a href="images/XenoForge_ControlNet.png"><img src="images/thumbs/XenoForge_ControlNet.jpg" alt="XenoForge ControlNet"></a></p>

ControlNet without wiring up five nodes: paste, drop or load an image (or
connect one), pick a type, and put the node between the prompt and the sampler.
*Preview map* shows what the ControlNet gets, without a run, also as an overlay
on the image, and follows the settings.

| Type | Preprocessors |
|---|---|
| Canny | canny |
| Depth | Depth Anything 3 |
| OpenPose | SDPose (several characters, also drawn and animal ones) |
| Scribble | XDoG, HED |
| Lineart | anime, realistic, standard |

Each type also takes a finished map (*none (image is a map)*). *weight*, *start*
and *end* set how strongly and how long the ControlNet works. With *width* and
*height* connected, the map is made at exactly the final size.

ControlNet files you need:

- **SDXL, Illustrious, NoobAI:** the
  [ProMax union file](https://huggingface.co/xinsir/controlnet-union-sdxl-1.0)
  (`diffusion_pytorch_model_promax.safetensors`, 2.4 GB) in `models/controlnet`
  covers all types.
- **Anima:** [Anima-LLLite](https://huggingface.co/Comfy-Org/Anima-LLLite) files
  (7-22 MB) in `models/model_patches`, one per type. Lineart, Canny and Depth
  follow well in our tests, OpenPose hardly has any effect.

Other base models stop with a message. The preprocessor models are downloaded
on first use (Depth 1.3 GB, OpenPose 1.9 GB, the line models 16-208 MB). Depth,
OpenPose and Anima need a recent ComfyUI.

### XenoForge Lock View

<p align="center"><a href="images/XenoForge_Lock.png"><img src="images/thumbs/XenoForge_Lock.jpg" alt="XenoForge Lock View"></a></p>

Two buttons that lock and unlock zoom and position of the workflow, so the
mouse wheel can't zoom it by accident while you work in an image area. Nodes
stay usable, and the images inside the nodes still zoom and pan.

The lock isn't saved. Switching to another workflow or deleting the node
unlocks.

## Example workflows

Two examples with the same layout, one for SDXL and one for Krea 2. Both
are in ComfyUI's **Templates** browser under this pack.

### SDXL

![SDXL inpaint example workflow](example_workflows/xenoforge-inpaint-sdxl-v3.png)

An SDXL inpaint loop like Forge's *Only masked*: canvas (Auto-Mask) →
Inpaint Prepare → VAE Encode → Set Latent Noise Mask → KSampler → VAE
Decode → Inpaint Merge → Inpaint Result (+ Save Image), with Inpaint Size
from Mask and Inpaint Steps. Needs only this pack and ComfyUI. The sampling
and merging nodes sit in the *Generation Subgraph*; its node shows cfg,
sampler, scheduler, blend_mode and blend_pixels, so there is no need to open
it.

The canvas' `soft_mask` is connected and a **Differential Diffusion** node
sits in front of the KSampler (inside the subgraph): strokes painted below
100 % brush opacity change their area less - the lower the opacity, the
later in the run the area starts to change. With 100 % strokes it works
exactly like a hard mask. More: [Inpaint masks explained](docs/inpaint-masks-explained.md)
(section 10).

- **Open it:** ComfyUI's **Templates** browser lists it under this pack, or
  drag the image above (it contains the workflow) or
  [`example_workflows/xenoforge-inpaint-sdxl-v3.json`](example_workflows/xenoforge-inpaint-sdxl-v3.json)
  into ComfyUI.
- Pick your SDXL checkpoint in *Load Checkpoint* (the workflow has the
  placeholder `your_sdxl_model.safetensors`), load an image into the canvas,
  paint, queue, then **Send to Inpaint Canvas** for the next pass.

### Krea 2

![Krea 2 inpaint example workflow](example_workflows/xenoforge-inpaint-krea2-v3.png)

The same loop for Krea 2 Turbo, with the settings of ComfyUI's own Krea 2
template: 8 steps, CFG 1, euler / simple, the negative prompt zeroed out
(ConditioningZeroOut - at CFG 1 a negative prompt has no effect). Inpaint
Steps runs at denoise 0.5, Inpaint Size from Mask at 1.5 MP with 128 px
padding.

- **Models** (ComfyUI's standard Krea 2 files): `krea2_turbo_int8_convrot.safetensors`
  (*Load Diffusion Model*), `qwen3vl_4b_bf16.safetensors` (*Load CLIP*, type
  krea2), `qwen_image_vae.safetensors` (*Load VAE*).
- **Open it:** Templates browser, or drag the image above or
  [`example_workflows/xenoforge-inpaint-krea2-v3.json`](example_workflows/xenoforge-inpaint-krea2-v3.json)
  into ComfyUI. Krea 2 likes plain sentences as prompts.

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
| **A** + wheel | Brush opacity |
| **Ctrl + click** | Fill the connected unpainted area (bounded by your strokes), at the brush opacity |
| **Ctrl + Shift + click** | Erase the connected painted area |
| Wheel | Zoom at the pointer |
| Right drag | Pan |
| **R** | Re-center |
| **F** | Maximize to the browser window (**Esc** or **F** to leave) |
| **Ctrl+Z** / **Ctrl+Y** | Undo / redo (canvas only) |
| **Ctrl+X** | Clear the mask |
| **Ctrl+C** | Copy the image (without the mask) to the clipboard |

On macOS use Cmd instead of Ctrl for the fill.

The letter keys above are defaults: *Settings → XenoForge →
Shortcuts* changes eraser, brush size, brush opacity, center, maximize,
undo, redo and clear (letters only, so every keyboard layout works), with a *Reset to
default* button. Ctrl+C, Ctrl+V, Shift and the mouse are fixed.

The bottom bar shows the mask size (e.g. `Mask 412×380`): the
box around all masked areas, in image pixels. Use it to see at a glance
whether the inpaint area is far smaller or larger than your model's native
resolution. The yellow rectangle over the image shows the box; the area
with padding is shown by [Inpaint Area Preview](#inpaint-area-preview).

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

All in *Settings → XenoForge*, one section per node:

**Inpaint Canvas / Inpaint Result / Inpaint Steps**

- Mask overlay color, opacity and style (solid, checkerboard in the overlay
  color, black / white checkerboard): display only, the mask outputs don't
  change.
- Show a rectangle around the mask (default on) and its color: the box around
  everything painted, without padding. Display only.
- Undo steps (default 16, max 50).
- Show the "Send to Inpaint Canvas" button on Preview / Save Image /
  Inpaint Result nodes. After a run the button reads "⚠ Send to Inpaint
  Canvas" until the result is sent back.
- Abort when the mask is empty (default on): the run stops before it starts
  if nothing is painted on the canvas; Inpaint Size from Mask checks it too.
- Hard mask (default 0): strokes below this brush opacity are left out of
  the canvas' `hard_mask` (50 = as Forge). `soft_mask` always keeps them.
- Grey paste-back (default *Fully*): how Inpaint Prepare's blend mask treats
  grey mask areas. *Fully* = the whole painted area is pasted back and the
  grey only steers the sampler; *As painted* = grey areas are pasted back
  only partly (the grey counts twice). Hard masks give the same result
  either way. Details: [docs/inpaint-masks-explained.md](docs/inpaint-masks-explained.md),
  section 10.
- Canvas files: *Clean up now…* deletes the canvas' saved images and masks
  older than the set number of days (default 7) from
  `input/xenoforge-inpaint-canvas/`, after a confirmation with count and
  size. Files used by the open workflows are kept; other saved workflows
  that use deleted files open without their image / mask.
- Max steps (default 50): upper limit of the steps field on Inpaint Steps.
- Live preview in Inpaint Result: area (default) / full image / off.
- Shortcuts: the letter keys of eraser, brush size, brush opacity, center,
  maximize, undo, redo and clear; *Reset to default* button.
- Auto-mask: default model and which models appear in the dropdown.

**ControlNet**

- Open maps as (default *Overlay*): how a new map is shown, over the image or
  on its own.

**Prompt**

- Block separator between BASE and the blocks (default `\n` = line break;
  e.g. `, ` for one line).
- Switching a block off closes it (default on).
- Autocomplete: tag list and extra list (shown first, e.g. model-specific
  quality tags; *none* turns either off), suggestions shown at once (1-15,
  default 5), replace underscores with spaces, escape parentheses, tag
  separator added after an inserted tag (default `, `; empty = none), tags
  you use often first (counted in the browser).

**Save Image**

- Date subfolder (default on): a folder per day below the node's folder.
- File name: `00012-1234567890.png` (Forge, default), `00012.png`,
  `00012-1234567890-model.png` or `ComfyUI_00012_.png` (ComfyUI's naming).
- Write Forge metadata (default on): the `parameters` text; ComfyUI's
  workflow is saved either way.
- Disabled prompt blocks in Forge metadata (default on): XenoForge Prompt's
  switched-off blocks are written too, as comments (`/* ... */`). Forge Neo
  ignores them when generating; other programs and websites may show or use
  them as part of the prompt.
- Calculate model hashes (default on): the first save with a model reads the
  file once (10-30 s for an SDXL checkpoint) and caches the hash in
  `user/xenoforge_hashes.json`. Off: no new hashes, cached ones still used.
- Save button folder (default `images`): where *Save* puts finished images,
  inside the output folder.

## Install

- **ComfyUI-Manager**: *Custom Nodes Manager* → search "XenoForge" →
  Install, or *Install via Git URL* with
  `https://github.com/Xeno443/ComfyUI-XenoForgeInpaintCanvas`.
- **Manually**: clone the repository into `ComfyUI/custom_nodes/`.

Then restart ComfyUI. Needs ComfyUI 0.11 or newer; there are no Python
requirements.

## Notes

- Each loaded image and each changed mask is saved as a PNG in
  `input/xenoforge-inpaint-canvas/` (masks when the workflow is queued, like
  ComfyUI's own mask editor). They add up over time: *Settings → XenoForge
  → Canvas files → Clean up now…* removes old ones.
- Canvas nodes inside subgraphs are not offered as send-to targets yet.
- The Auto-Mask buttons call a server route of this pack directly (not a
  queue job), so they work only in the ComfyUI web UI. Saved workflows run
  anywhere, including headless / API: the nodes just read the saved files.

## Credits

The canvas, its shortcuts and the inpaint helpers are modelled on the
inpaint canvas and "Only masked" inpainting of
[Stable Diffusion WebUI Forge](https://github.com/lllyasviel/stable-diffusion-webui-forge)
and [Forge Neo](https://github.com/Haoming02/sd-webui-forge-classic/tree/neo).
This pack is written from scratch for ComfyUI and contains no Forge code.

XenoForge Prompt's autocomplete follows
[a1111-sd-webui-tagcomplete](https://github.com/DominikDoom/a1111-sd-webui-tagcomplete)
(tag list format, type colours, keys). The included
`tags/extra-quality-tags-noob.csv` comes from that project (MIT, see
`tags/LICENSE-tagcomplete.txt`); the main
list `tags/DBRE6_combi_tags_2024_12_01.csv` was made by the pack author from
danbooru and e621 tag data.

## License

MIT, see [LICENSE](LICENSE). Third-party code in `automask/birefnet_v2/`:

- BiRefNet-V2 model code by Peng Zheng
  ([BiRefNet-V2](https://github.com/ZhengPeng7/BiRefNet-V2)), MIT.
- An extract of the DINOv3 backbone from
  [timm](https://github.com/huggingface/pytorch-image-models) by Ross
  Wightman, Apache License 2.0 (see `automask/birefnet_v2/NOTICE`).

`controlnet_lines.py` follows the networks of
[Informative Drawings](https://github.com/carolineec/informative-drawings) (MIT),
[Anime2Sketch](https://github.com/Mukosame/Anime2Sketch) (MIT) and
[ControlNetHED](https://github.com/lllyasviel/ControlNet) (Apache License 2.0).

Model weights are not part of this repository:

- **BiRefNet-V2** uses a DINOv3 backbone, so the **DINOv3 License** applies to
  its weights (`LICENSE-DINOv3.md`, downloaded with them). It allows
  commercial use but has use restrictions and is not an OSI open-source
  license.
- **BiRefNet (ComfyUI core)**: from the
  [Comfy-Org/BiRefNet](https://huggingface.co/Comfy-Org/BiRefNet) repository.
- **ControlNet preprocessors**: Depth Anything 3 (Apache 2.0) and SDPose (MIT)
  from Comfy-Org, the line models from
  [lllyasviel/Annotators](https://huggingface.co/lllyasviel/Annotators). The
  Anima ControlNet files are under Anima's non-commercial license.
- **InSPyReNet**: through the
  [transparent-background](https://github.com/plemeri/transparent-background)
  library, MIT.
