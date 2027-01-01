# XenoForge Save Image

**Save Image** the Forge way: Forge's folders and file names, and Forge /
A1111 generation info in the PNG - next to ComfyUI's own workflow, which is
saved as with Save Image.

## Where and how

`output/<folder>/<date>/00012-<seed>.png`

- **folder** - inside ComfyUI's output folder, default `img2img-images`
  (as Forge's img2img). Subfolders work (`inpaint/char1`).
- **date** - a folder per day (`2026-12-12`), as Forge's default.
- **00012** - Forge's running number: the highest number in that folder
  + 1. **seed** - the sampler's seed; without one the name is just `00012.png`.

*Settings → XenoForge → Save Image*: date subfolder on / off, the file name
(`00012-seed`, `00012`, `00012-seed-model`, or ComfyUI's `ComfyUI_00012_`),
and whether the Forge metadata is written.

The node shows the saved images like Save Image, with the *Send to Inpaint
Canvas* button. The bar below the image shows the file name and size of the
image shown (in a batch: the one selected) and has three buttons (in
Nodes 2.0 the bar sits above the image - ComfyUI puts images below all of a
node's widgets there):

- **Save** - as Forge's Save button: copies the image into a common folder
  for finished images, `output/images/` (*Settings → XenoForge → Save Image
  → Save button folder*). Name and metadata stay; a name already taken there
  gets `-1`, `-2`, …
- **Copy** - the saved PNG to the clipboard.
- **Open folder** - the folder in the file manager with the file selected
  (Explorer / Finder; on Linux the folder) - only when ComfyUI runs on the
  same computer as the browser (localhost or the computer's own network
  address).

## Forge metadata

The PNG gets a `parameters` text in Forge / A1111 format, which Forge's
*PNG Info* tab and other A1111-style readers understand:

```
masterpiece, best quality, 1girl, red dress
Negative prompt: worst quality
Steps: 30, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 6.5, Seed: 123456, Size: 1024x1216, Model hash: 1a2b3c4d5e, Model: myModel, Denoising strength: 0.35
```

The values are read from the workflow: from the image back to the nearest
sampler (KSampler / KSampler Advanced), its prompts (XenoForge Prompt or CLIP
Text Encode - also with its text from XenoForge Prompt's text outputs -
through nodes such as InpaintModelConditioning), its model (checkpoint /
diffusion model loader) and its settings. With **Inpaint Steps** feeding the
sampler, its steps and denoise are written - Forge's meaning of them. A
negative made with ConditioningZeroOut (Flux / Krea workflows) counts as
empty.

Without a KSampler (e.g. SamplerCustomAdvanced) no `parameters` are
written: Forge would read the remaining "Size" line as the prompt.

**Disabled blocks** - XenoForge Prompt's switched-off blocks are written too,
in their place, as comments: `/* red dress */`. Forge Neo ignores comments
when generating; other programs and websites may show or use them as part of
the prompt. *Settings → XenoForge → Save Image → Disabled prompt blocks in
Forge metadata* off: only the text that was used.

**Model hash** - as Forge Neo: the first 10 characters of the model file's
sha256; Civitai recognises the model by it. The first save with a model
reads the whole file once (10-30 s for an SDXL checkpoint, shown in the
console), then the hash comes from a cache (`user/xenoforge_hashes.json`).
*Settings → XenoForge → Calculate model hashes* off: no new hashes
are calculated, cached ones are still written.

Only what can be read for sure is written: values typed into the nodes or
coming from ComfyUI's Primitive nodes. A value from another node (a math
node, a random number node, a text file loader, …) is left out, never
guessed. Saving never
fails because of this - at worst the image has no `parameters`. ComfyUI's
own `prompt` and `workflow` are always saved (unless ComfyUI runs with
`--disable-metadata`, which turns all metadata off).
