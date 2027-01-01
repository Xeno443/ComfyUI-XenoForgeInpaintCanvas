# XenoForge Upscale

Scales an image up or down at the push of a button, with Lanczos or an
upscale model. Use it in a workflow to upscale an image **without having to
run the whole workflow**.

## Use

1. Get an image in: paste (Ctrl+V with the pointer over the image area), drop
   a file on it, or *Load image*.
2. Set **scale**: 2 = twice as wide and high, below 1 = smaller (0.1 to 4).
   The bar shows the size before and after, e.g. `832×1216 → 1664×2432`, live
   while you change the settings.
3. Press **Scale image**. The target size turns from yellow to green: the
   image shown now has it.
4. *Copy* (or Ctrl+C) copies the image shown; *Send to Inpaint Canvas* puts it
   straight into the canvas (the button is there when the workflow has one).

Every press scales the original again, not the image shown: 2 and then 1.5
gives 1.5 times the original size, not 3 times. So you can try several values
without the image getting softer each time.

To scale a result further, make it the new original: **Apply** (⇤) in the bar,
left of *Copy*. Ctrl+Z (pointer outside the node) brings the old
original back.

**multiple** (default 32, suits SDXL) - width and height become the nearest
multiple of this. The image is scaled to cover that size and the few extra
pixels are cut evenly from the edges; nothing is stretched. When something is
cut, the bar shows it behind the size: `H −22` = 22 pixels of the
height, `W` = width (the tooltip says where). 0 = off. With scale 1 the image
is only trimmed, not resampled; an image that already fits stays unchanged.

**upscale_method**

- `lanczos` (default) - instant. Makes the image larger, doesn't add detail.
- **An upscale model** - every file in `ComfyUI/models/upscale_models/` (press
  R after adding one). The model always runs at its own factor, e.g. 4x;
  Lanczos then brings the result to the size you set. So the time depends on
  the image and the model, not on `scale`.

With an upscale model the button sends a small job of its own to ComfyUI's
queue, next in line. The open workflow isn't run or changed. If one is
running, the job waits for it; the bar shows the progress. Cancel it like any
job in ComfyUI. Each one appears in the job history.

## In a workflow

The node works in parallel to the workflow. A run never scales anything: like
Load Image, the `image` output hands out the image the node shows - the scaled
one, or the original if you haven't scaled it. Changing `scale` without
pressing the button changes nothing for a run.

The button updates only this node. Connected nodes (e.g. Preview Image) get
the new image when the workflow runs.

## Image area

Mouse wheel = zoom, right-drag = pan, *Center* and *Maximize* as on the
Inpaint Canvas (same keys).

## Good to know

- Original and scaled image are saved with the workflow and come back after a
  reload. Both are PNGs in `input/xenoforge-inpaint-canvas/`; each press of the
  button adds one. *Settings → XenoForge → Canvas files* removes old ones.
- Transparent images lose their transparency.
- Right-click menu: *Clear image* empties the node.
- At most 16384 pixels per side.
