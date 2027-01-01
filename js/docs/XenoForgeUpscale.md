# XenoForge Upscale

Scales an image up or down at the push of a button - **no workflow run
needed**. Made for the step between two inpaint rounds: fix the large errors
near the model's native size, scale the whole image up here, then inpaint the
details - without opening another workflow for the upscale.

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

Scaling always starts from the original: pressing again or trying another
scale never adds up and loses no quality.

**multiple** (default 32, suits SDXL) - width and height become the nearest
multiple of this. The image is scaled to cover that size and the few extra
pixels are cut evenly from the edges; nothing is stretched. When something is
cut, the bar shows it behind the size: `H −22` = 22 pixels of the
height, `W` = width (the tooltip says where). 0 = off. With scale 1 the image
is only trimmed, not resampled; an image that already fits stays unchanged.

**upscale_method** - `lanczos`. It makes the image larger, it doesn't add
detail.

## In a workflow

The `image` output gives the scaled image when the workflow runs. The node
then scales by itself with its current settings; the button isn't needed for
that.

## Image area

Mouse wheel = zoom, right-drag = pan, *Center* and *Maximize* as on the
Inpaint Canvas (same keys).

## Good to know

- The original is saved with the workflow (a PNG in
  `input/xenoforge-inpaint-canvas/`, covered by *Settings → XenoForge → Canvas
  files*). The scaled image is a temporary file: after a page reload press
  *Scale image* again.
- Transparent images lose their transparency.
- Right-click menu: *Clear image* empties the node.
- At most 16384 pixels per side.
