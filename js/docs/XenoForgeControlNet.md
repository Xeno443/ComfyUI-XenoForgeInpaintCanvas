# XenoForge ControlNet

ControlNet in one node: drop an image in, pick what should be taken over from
it, done. The node makes the map (edges, depth, pose, ...) and applies the
ControlNet. For **SDXL** (also Illustrious and NoobAI) and **Anima**.

## Use

1. Wire **model**, **positive** and **negative** through the node, between the
   prompt and the sampler.
2. Get an image in: paste (Ctrl+V with the pointer over the image area), drop
   a file on it, *Load image*, or connect the `image` input.
3. Pick the **type** and a **control_model** that fits your base model.
4. Optional: **Preview map** shows what the ControlNet will get, without a run.
5. Run the workflow.

For two ControlNets put two of these nodes in a row. To switch one off, bypass
it (Ctrl+B).

## Types

| type | takes over | preprocessor | settings |
|---|---|---|---|
| **Canny** | edges, in detail | canny | low / high threshold: lower = more lines |
| **Depth** | shapes and distances | Depth Anything 3 | brightness: higher = more of the background counts |
| **OpenPose** | only the pose | SDPose | draw hands, draw face |
| **Scribble** | rough shapes | XDoG, HED | threshold (XDoG): lower = more strokes |
| **Lineart** | lines, in detail | anime, realistic, standard | |

- **none (image is a map)** - for an image that is a map already: white lines
  on black, a depth map (near = white) or an OpenPose skeleton.
- **Lineart standard** is for drawings with dark lines on a light background.
  For colored images use *anime* or *realistic*.
- **OpenPose** also finds several characters, and drawn and animal ones. It
  gives only the pose, so describe the rest in the prompt, also "sitting" for a
  sitting pose. Depth keeps body shape, ears and tails too.

## Strength

- **weight** - 1 = normal, 0 = off. Lower it if the result sticks too closely to
  the image.
- **start / end** - the part of the sampling in which the ControlNet works,
  from 0 to 1. An `end` of 0.3 to 0.5 fixes the composition and leaves the
  details to the model.

## ControlNet files

The files are not included. The list shows `models/controlnet` and
`models/model_patches`.

- **SDXL, Illustrious, NoobAI** - one file for all types:
  [controlnet-union-sdxl-1.0 ProMax](https://huggingface.co/xinsir/controlnet-union-sdxl-1.0)
  (`diffusion_pytorch_model_promax.safetensors`, 2.4 GB), into
  `models/controlnet`. Files for a single type work too.
- **Anima** - small files from
  [Comfy-Org/Anima-LLLite](https://huggingface.co/Comfy-Org/Anima-LLLite), into
  `models/model_patches`:
  - Lineart, Canny, Scribble: `anima-lllite-any-test-like-v2`
  - Depth: `anima-lllite-depth-1`
  - OpenPose: `anima-lllite-pose-1` has hardly any effect in our tests; use Depth
    or Lineart for poses.

The node remembers the file for each type. If a file name belongs to another
type, the line above `control_model` turns yellow. A file that doesn't fit the
connected model stops the run with a message.

## Size

The map should have the size of the final image; otherwise ComfyUI scales it
roughly, which can break thin lines.

- **width**, **height** (optional) - the final size in pixels, e.g. from
  ComfyUI's *Resolution Selector*, wired to Empty Latent Image as well. The image
  is scaled to cover this size and the rest is cut off evenly; nothing is
  stretched.
- Not connected: about 1 megapixel in the image's proportions. Fine if the image
  has the proportions of your output.

## Image area

- Three buttons: **image**, **map**, and the map **over the image**. *Settings →
  XenoForge → ControlNet* sets how new maps open; the buttons switch until the
  next map.
- Once a preview is there, it follows the settings.
- With the `image` input connected, image and map appear as soon as a run has
  reached the node. After that *Preview map* works there too.
- Mouse wheel = zoom, right-drag = pan; *Copy*, *Center* and *Maximize* as on the
  Inpaint Canvas.

## Outputs

- **model**, **positive**, **negative** - for the sampler.
- **map** - the map as an image, e.g. for Save Image.

## Good to know

- The preprocessor models are downloaded on first use: Depth Anything 3
  (1.3 GB), SDPose with person detection (1.9 GB), Lineart anime (208 MB) and
  realistic (16 MB), HED (28 MB).
- *Preview map* with one of these models runs as a small job in the queue and
  waits for a running workflow. Canny, XDoG and Lineart standard work at once.
- Depth, OpenPose and Anima need a recent ComfyUI; the node says so if something
  is missing.
- Inpainting: connect the `image` of Inpaint Prepare, so the map shows the
  same area.
- Image and map are saved as PNGs in `input/xenoforge-inpaint-canvas/` and come
  back after a reload. *Settings → XenoForge → Canvas files* removes old ones.
- Right-click menu: *Clear image* empties the node.
