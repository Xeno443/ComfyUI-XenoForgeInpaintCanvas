# XenoForge Inpaint Canvas (Auto-Mask)

The XenoForge Inpaint Canvas plus one-click masking of the character or the
background with a segmentation model. Painting, shortcuts, outputs and the
empty-mask check are the same as on the plain canvas node.

## Controls

| Control | Effect |
|---|---|
| **Mask character** | Replaces the mask with a mask of the main subject |
| **Mask background** | The same, inverted |
| **Model** | Segmentation model |
| **Grow** | Grows (+) or shrinks (-) the mask, -32 to 32 pixels |
| **Threshold** | Model confidence needed to count as subject, 1 to 254 |

The model runs once per image and model; switching character / background
and moving the sliders reuses that result. Each auto-mask is one undo step,
and the result is ordinary paint you can edit. While a workflow is running,
the request waits for it to finish.

These are salient-object models: they mask what stands out, which is usually
(not always) the character.

## Models

Weights download on first use into standard ComfyUI model folders:

| Model | Size |
|---|---|
| BiRefNet-V2 DIS5K | 0.6 GB |
| BiRefNet-V2 lite | 0.07 GB |
| BiRefNet-V2 HRSOD | 0.6 GB |
| BiRefNet (ComfyUI core) | 0.4 GB |
| InSPyReNet base / fast | 0.4 GB each |

InSPyReNet needs the optional Python package `transparent-background`;
without it those models are greyed out in the settings. Which models appear
in the dropdown, and the default, are set in *Settings > XenoForge Inpaint
Canvas*.
