# XenoForge Remove Background

Cuts the subject out of an image at the push of a button, **without having to
run the workflow**. The background becomes transparent.

## Use

1. Get an image in: paste (Ctrl+V with the pointer over the image area), drop
   a file on it, or *Load image*.
2. Pick a **model**.
3. Press **Remove background**. A checkerboard shows where the image is now
   transparent.
4. *Copy* (or Ctrl+C) copies the image shown, as a PNG with transparency.

Every press starts from the original image, so you can try several models and
settings.

**threshold** (default 0) - 0 = soft edges: where the model is unsure, the
image is partly transparent. Best for hair. Above 0 the edges are hard: pixels
the model is at least this sure about (1 to 254) stay fully visible, the rest
is removed. Use it when faint remains of the background are left or parts of
the subject are slightly see-through. Press *Remove background* again after
changing it; this is quick, because the model's result is usually still
remembered.

**clean_up** (default on) - removes the faint haze that models leave in the
background (below about 5 % opacity) and makes the subject fully opaque
(above about 94 %). Everything between stays soft. Only for threshold 0;
press *Remove background* again after changing it. Turn it off if very fine,
faint parts such as thin hair or smoke go missing.

**crop_to_subject** (default off) - cuts off the empty area around the
subject, leaving a margin of 8 pixels. Nothing is scaled. The bar shows the
new size in green, e.g. `832×1216 → 611×1100`. You can switch it after the
removal; the model doesn't run again. Off = the cut-out keeps the size of the
original, and the subject stays where it was.

**model** - the same models as on the Auto-Mask node. *Settings → XenoForge*
has the default model and which ones are listed. The first use of a model
downloads it. If a workflow is running, the removal waits for it to finish.
The models look for what stands out, which is usually (not always) the
character.

## In a workflow

A run never removes anything: like Load Image, the node hands out the image it
shows - the cut-out, or the original if you haven't removed anything.

- **image** - the cut-out with transparency. Save Image writes it as a
  transparent PNG. Nodes that ignore transparency show black instead of the
  background; a node that can't handle it at all needs ComfyUI's *Split Image
  with Alpha* in between.
- **mask** - the subject (white), same size as `image`. All white for an
  original without transparency.

## Image area

Mouse wheel = zoom, right-drag = pan, *Center* and *Maximize* as on the
Inpaint Canvas (same keys).

## Good to know

- With threshold 0 soft edges such as hair stay soft. The old background color
  is taken out of the edges, so there is hardly any colored fringe on a new
  background.
- The background is really gone from the cut-out, not only hidden.
- Original and cut-out are saved with the workflow and come back after a
  reload. Both are PNGs in `input/xenoforge-inpaint-canvas/`; each press of the
  button adds one. *Settings → XenoForge → Canvas files* removes old ones.
- The Inpaint Canvas has no transparency, so there is no *Send to Inpaint
  Canvas* here.
- Right-click menu: *Clear image* empties the node.
