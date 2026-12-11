# Mask blur / blend, explained simply

How Forge, Crop-and-Stitch and our Inpaint Prepare / Merge put the
regenerated area back into the image, and what their blur / blend numbers
mean. Section 9: grey masks during sampling and Differential Diffusion.

## 1. The basic loop

1. Cut out a box around the mask (the mask plus some context).
2. Scale it up to the model's size and regenerate the masked part.
3. Scale the result back down and paste it into the original image.

Step 3 is where the blur / blend matters.

## 2. The mask is a layer mask

Rebuild it in Krita:

1. Bottom layer: the **original** image.
2. Top layer: the **new** image (the regenerated box).
3. A **layer mask** on the top layer: white where you painted, black
   elsewhere. You see the new image only inside your mask, with a hard edge.
4. **Gaussian blur on that layer mask** - only the mask, never the images.
   The mask's hard edge becomes a grey gradient.
5. Where the mask is grey, the top layer is partly transparent, so the
   original shows through.

That is all the "mask blur" is. Per pixel the paste-back does:

```
result = alpha x new + (1 - alpha) x original
```

with alpha = the mask's grey value:

| Mask | Result |
|---|---|
| black (outside) | 100 % original |
| white (fully inside) | 100 % new |
| grey, e.g. 30 % | 30 % new + 70 % original |

Everything in the regenerated box outside the mask - including the context
around it - is thrown away (100 % original). Pixels outside the box are not
touched at all.

## 3. Why you only see the fade inside the mask

A blur always spreads to both sides, so the mask's grey zone lies on both
sides of your mask line (left column in the pictures).

But the visible fade is only inside (right column):

- **Inside the mask** new (orange) and original (blue) differ - mixing them
  shows a fade.
- **Outside the mask** nothing was generated, so "new" is (almost) the same
  as the original - mixing identical pixels changes nothing.

### Why the outer half exists at all

Mostly as a side effect: a blur can't spread in one direction only. It does
help a little, because right outside the mask the "new" image is not exactly
the original:

- **The VAE is lossy:** encode + decode shifts colours slightly and softens
  fine detail, even where nothing was generated.
- **8 x 8 blocks:** the sampler works on a grid of 8 x 8-pixel blocks, so new
  content can creep a few pixels past your mask line; the VAE decoder also
  builds each pixel from its neighbours.

Example, one row of pixels across the mask line (new image 104 near the
edge, original 100):

| | inside | | line | | | | outside |
|---|---|---|---|---|---|---|---|
| hard mask (blur 0) | 104 | 104 | 104 | **100** | 100 | 100 | 100 |
| soft mask (blur) | 104 | 104 | 103 | 102 | 101 | 100 | 100 |

Hard: a small step exactly along the mask line - on smooth areas (skin,
sky) it can show as a faint line. Soft: the difference fades out over a few
pixels. The difference is usually only a few colour levels, so this effect
is small; the inside fade is what you notice.

## 4. Reading the pictures

- **Left column:** the mask (white = new, black = original). Invisible in
  practice.
- **Right column:** the result. Orange = new content, blue = original.
- **Cyan line:** your mask's edge (left of it = painted).
- **Dashed yellow line:** edge of the area that is actually regenerated,
  where it differs from your mask.

Simplified: outside the regenerated area the new image is drawn as exactly
the original (no VAE shift, no creeping) - see section 3.

## 5. Forge - mask blur

![Forge mask blur values](images/forge_blur_values.png)

- Only your mask is regenerated (no yellow line).
- The number is the **strength** of the Gaussian blur, not a width in
  pixels. The visible fade reaches about **2 x the number** into your mask
  (blur 4 ~ 8 px, blur 16 ~ 32 px).
- Nothing visible happens outside the mask.
- Effect: the higher the value, the further in from your mask edge the old
  image still shows through.

## 6. Crop-and-Stitch - mask_blend_pixels

![Crop-and-Stitch blend values](images/cropnstitch_blend_values.png)

- First **grows** the mask a little, then **blurs** it; the sampler gets this
  soft, grown mask, so the regenerated area reaches a few pixels past your
  mask (yellow line). The paste-back blurs it once more.
- The number is called "pixels", but the code divides it down before use:
  blend 32 grows by only ~6 px and blurs with strength 4 (twice).
- Visible result for **32**: a fade about 16 px wide, from ~4 px inside your
  mask to ~12 px outside - mostly outside, slightly inside. In between
  Forge's style and our "outside" mode.
- The soft sampler mask is drawn approximately (partly generated = partly
  orange); real results depend on the sampler.

### What the 32 means, and why it isn't exact pixels

The 32 is never used as a distance. The code feeds it into two small
formulas, one per step:

1. **Grow:** 32 / 4 x 1.5 + 1 = 13 -> a 13 px square "stamp" put on every
   mask pixel -> the edge moves out by about **6 px** (half the stamp).
2. **Blur:** 32 / 2 / 4 = **4** -> the blur strength (same scale as Forge's
   mask blur), applied twice.

Why it's called "32 pixels" (a guess - the code doesn't say): it probably
means the **whole soft zone** where the mask is not pure white or black,
including the very faint outer ends of the blur. Counted that way the zone
is roughly 32 px (about -11 to +23 around the edge). What you **see** is
narrower - only where the mix is clearly visible, ~16 px; the faint ends
are 1-2 % of colour difference. Like a soft brush in Krita: "size 32"
includes the barely visible fringe.

Short version - three units for the same thing:

- Crop-and-Stitch 32 = size of the whole soft zone incl. invisible fringes
  (its own formulas).
- Forge 4 = blur strength.
- Ours = visible fade width - the only one that matches what you see.

## 7. Ours - blend_mode + blend_pixels

The number is the **visible width of the fade in pixels**.

### outside

![Ours outside values](images/ours_outside_values.png)

- Your mask is grown by `blend_pixels` and that whole area is regenerated
  (yellow line); the sampler gets a hard mask.
- The fade runs from your mask edge to the yellow line - fully outside.
- Everything you painted is fully new; the old image never shows through
  inside your mask.

### centered

![Ours centered values](images/ours_centered_values.png)

- Works like Forge: only your mask is regenerated, the fade straddles the
  edge, visibly only the inner half.
- `centered` N = Forge mask blur N / 4 (16 = Forge's default 4).

### inside

![Ours inside values](images/ours_inside_values.png)

- Only your mask is regenerated; the fade runs from your mask edge
  **inwards** by `blend_pixels`.
- Outside the mask nothing is mixed at all - the original stays exact,
  pixel for pixel (not even the small VAE colour shift of section 3).
- At the mask line it is 100 % original (Forge / centered: about half and
  half there). Paint the mask a little larger, as with Forge.
- Closest to Forge's blur 4: **inside 8** - same visible width (~8 px into
  the mask), but it starts from fully original at the line instead of half.
  The exact Forge match is `centered` 16.

## 8. Side by side

| | Regenerated | Visible fade | Number means |
|---|---|---|---|
| Forge, mask blur 4 | the mask | ~8 px inside the mask | blur strength |
| Crop-and-Stitch, blend 32 | mask + a few px | ~4 px inside to ~12 px outside | its own formula |
| Ours outside 24 | mask + 24 px | 24 px outside the mask | fade width |
| Ours centered 16 | the mask | ~8 px inside the mask (= Forge 4) | fade width |
| Ours inside 8 | the mask | 8 px inside the mask, nothing outside | fade width |

Our default: `centered` 16 = Forge's mask blur 4. (An earlier estimate that
Crop-and-Stitch 32 matches `outside` 24 compared only the paste-back masks
and missed Crop-and-Stitch's soft sampler mask.)

## 9. Grey masks, the sampler and Differential Diffusion

Sections 1-8 are about the paste-back. This part is about what happens
before it, during sampling - and what grey in the mask means there.

### 9.1 Grey = "change this a bit"

A mask can have grey, not only black and white: 30 % = change a little,
80 % = change a lot. Grey comes from the canvas opacity slider (`soft_mask`),
from a blurred edge, or from soft auto-mask outputs.

The mask is used twice, at two different moments:

1. **During sampling** - the KSampler decides where it may draw.
2. **After sampling** - the stitcher (Inpaint Merge) pastes the result back
   (sections 1-8).

### 9.2 Set Latent Noise Mask vs. InpaintModelConditioning - and neither

**For normal (non-inpaint) models both nodes have the same effect**: the
same noise mask reaches the KSampler, grey included - so sampling and
Differential Diffusion behave exactly the same with either.

- **Set Latent Noise Mask**:  
  only attaches the mask to the latent (the "noise mask", see 9.3). Works
  with any model. Grey is kept.
- **InpaintModelConditioning**:  
  does the VAE Encode itself (replaces VAE Encode + Set Latent Noise Mask)
  and attaches the same noise mask (its `noise_mask` switch, grey kept).
  On top, it attaches to both prompts a copy of the image with the masked
  part blanked out, plus the mask (rounded at 50 %).  
  **Only** dedicated **inpaint models** (inpainting checkpoints, Flux Fill,
  ...) use that extra input; normal models ignore it. So for a normal model
  it's the same result, just slower (it encodes twice).
- **Neither**:  
  the latent reaches the KSampler without a mask, so the whole latent (the
  whole cut-out area) is redrawn as far as denoise allows - nothing is held
  to the original during sampling. Merge still pastes back only through the
  blend mask, so the image outside the mask stays original, but the new
  inside wasn't made to fit locked surroundings: at low denoise often fine,
  at high denoise visible seams. Differential Diffusion does nothing then -
  it has no mask to work on.

### 9.3 How the mask reaches the KSampler

KSampler has no mask input. The mask rides along on the latent:

1. Prepare `image` -> **VAE Encode** -> latent (no mask).
2. Prepare `mask` -> **Set Latent Noise Mask**, which takes that latent and
   **attaches** the mask to it, like a label. The picture data is unchanged.
3. That "latent + mask" -> KSampler `latent_image`. KSampler unpacks both
   and shrinks the mask to latent size (1/8 of the image).

This is common in ComfyUI: wires are packages, and nodes add things to them.
LATENT carries the noise mask; MODEL carries patches (LoRA, RescaleCFG,
Differential Diffusion - all "model in, model out"); CONDITIONING carries
e.g. an attached ControlNet. You can't see it in the wiring, only in what
the node does.

### 9.4 What the KSampler does with the mask (no Differential Diffusion)

Sampling: start from the latent plus noise (a lot at denoise 1.0, a little
at 0.35), and at each step the model predicts a slightly cleaner picture.

Everything here happens in the **latent**, not in pixels. VAE Encode runs
once before, VAE Decode once after. A latent "pixel" is a few abstract
numbers (4 for SDXL, 16 for Flux) describing an 8 x 8 pixel block.

KSampler keeps the original latent for the whole run. On **every** step:

1. Before the model looks: outside the mask, the current state is replaced
   with the original, noised to the current level - so the model always
   sees the real surroundings.
2. The model predicts a cleaner picture.
3. After the model: outside the mask, its prediction is thrown away and
   replaced with the clean original. Inside, the model's version stays.

This repeats up to the last step, so outside the mask the latent ends as
the original. The model only really changes the inside.

**Grey** is mixed at points 1 and 3: at 30 %, 30 % model + 70 % original,
every step. That is averaging of latent numbers, not a colour blend - and
averaged latents decode muddy, low-contrast. The model draws something new,
gets pulled 70 % back every step, and you often get a faint overlay of old
and new: **ghosting**.

### 9.5 What Differential Diffusion changes

Differential Diffusion (DD) is a ComfyUI core node: model in, model out.
Put it right after Load Checkpoint (after LoRAs), before the KSampler. It
has no mask input - the KSampler hands it the mask on every step.

DD replaces the averaging with a **switch**. On every step it turns the
grey mask into a hard one: a cell is either fully "model" or fully
"original". Which cells are free depends on progress - a threshold runs
from 1 (first step) to 0 (last step), and a cell is free once its grey
value reaches it. Once free, it stays free.

- 100 %: free from the first step - fully redrawn.
- 30 %: original for the first 70 % of the run, free for the last 30 %.
- 0 %: never free.

Example, 30 steps: a 30 % cell is reset to the original for steps 1-21.
By then most noise is gone. In steps 22-30 the model draws freely, but
from an almost finished picture - it can only change details, not shapes.
Like img2img at low denoise, only in that spot. No ghosting: a cell is
never half and half.

So with DD, **grey = local denoise strength**.

Notes:

- On a hard mask DD does nothing (white is free all the time, black never -
  same as without DD). It needs real grey to matter.
- `strength` below 1.0 mixes the switch with normal averaging again.

### 9.6 Grey and denoise multiply

DD measures the percentage against **the steps that actually run**, not
the full schedule. With denoise below 1, the run is already shortened, and
grey shortens it further for that spot:

- Denoise 0.6, 100 % stroke -> full 0.6.
- Denoise 0.6, 30 % stroke -> about 0.6 x 0.3 = 0.18.
- Denoise 0.35 (Inpaint Steps default), 30 % stroke -> about 0.1, very
  subtle.

For a visible change in a grey area: raise denoise or paint stronger grey.
(The scale runs over noise level, not step count, so with uneven
schedulers like karras "30 %" is roughly, not exactly, 30 % of the steps.)

### 9.7 The stitcher (Inpaint Merge)

Runs once, after VAE Decode, in **pixels**:

1. Scales the result back to the area's size in the image.
2. Blends pixel by pixel inside the area: blend mask value = share of the
   new pixel, the rest is the original. A real colour blend.
3. Outside the area nothing is touched.

Why it's needed: VAE Decode isn't perfect (colours shift slightly, detail
softens), so the real original pixels go back outside the mask; the soft
edge hides the seam; and the area has to be scaled back.

**Grey in the paste-back**: if the stitcher pasted a 30 % area back at
only 30 %, the grey would count twice - the sampler already made only a
light change there, and the paste-back would hide most of it again. Ours
therefore pastes every painted pixel back fully by default and leaves the
grey to the sampler (section 10; Crop-and-Stitch pastes with the grey).

### 9.8 Forge's "Soft inpainting", for comparison

- Part A (during sampling): grey mixes the original in every step, with
  tweaks against the washed-out look. DD does this job more cleanly.
- Part B (after sampling): areas the model barely changed keep their exact
  original pixels. Not in ours or Crop-and-Stitch (planned later as "keep
  unchanged" in Merge).
- Forge's inpaint canvas has a hard brush, so grey only comes from mask
  blur - the same in every direction. A soft brush gives finer control.

Crop-and-Stitch keeps grey (drops only < 10 %) and gives the sampler an
already blurred mask, so DD helps it a little at the edge - but only the
edge.

### 9.9 In one line

Opacity paints how much to change; Prepare passes it to the sampler; DD
makes the sampler respect it cleanly; Merge pastes the result back fully,
with a soft edge.

Note: Inpaint Prepare keeps grey from version 0.6.0 on; older versions cut
the mask at 50 % (below = nothing, above = fully masked).

## 10. Prepare and Merge, case by case

What our two nodes do with the mask, for the four combinations. The canvas
node has two mask outputs: `hard_mask` (every painted pixel = 100 %) and
`soft_mask` (as painted, grey included).

What Prepare and Merge always do, whatever the mask:

- **Prepare** cuts a box around the mask out of the image (plus padding)
  and scales it to the sampling size. From your mask it makes **two
  masks** (explained in 10.1):
  - the **sampling mask** - where the sampler may draw. Goes out of the
    `mask` output to Set Latent Noise Mask. (The cut-out picture goes out
    of `image` to VAE Encode; the two meet at Set Latent Noise Mask and
    travel on together to the KSampler.)
  - the **blend mask** - how strongly Merge pastes the result back, with a
    soft edge. Travels inside `merge_data`, together with where the box was.
- **Merge** takes the finished picture, scales it back to the box and
  pastes it into the original through the blend mask. Outside the box,
  nothing is touched.

### 10.1 Hard mask, no DD - the normal case

- Prepare: the mask is black and white. The sampling mask is black and
  white too; the blend mask gets a soft edge.
- Sampler (sampling mask): white = redraw freely (as far as denoise
  allows), black = keep the original.
- Merge (blend mask): white = new picture, black = original, soft fade at
  the edge.

Where the soft fade comes from: Prepare makes **two masks** out of the one
you painted.

1. **The sampling mask** - hard, like your mask. It goes out of Prepare's
   `mask` output to Set Latent Noise Mask and tells the sampler where it
   may draw. (With `blend_mode` outside it is grown by `blend_pixels`, so
   the model also draws the strip that is faded in later.)
2. **The blend mask** - a copy with its edge blurred by `blend_pixels`
   (`blend_mode` decides whether the blur sits outside the painted edge,
   centred on it, or inside it - see section 7). It has no output of its
   own: it travels inside `merge_data` to Merge, which uses it to paste the
   picture back.

So the edge is hard while drawing and soft only when pasting back - that's
what hides the seam between new and original pixels (sections 2-3).

The classic "Only masked" inpaint, exactly like Forge.

**The pictures in this section** are sketches, not real renders: a blue
cloth with a plain red ball in each masked area. At normal inpaint denoise
the AI keeps the object and adds **detail** - here shading, highlight,
seams and a woven texture on the cloth. More detail = more change. The
weave also makes the blend mask visible in the final picture: where it
fades, the blend mask fades.

![Hard mask: both areas 100 %](images/merge_hard.png)

Both areas fully detailed; the weave fades out only at the soft edge.

### 10.2 Hard mask, with DD

The same as 10.1. DD only does something with grey, and a hard mask has
none. Harmless to leave DD in the workflow.

### 10.3 Soft mask - what changes

With `soft_mask` the painted areas can be grey. Prepare then makes the two
masks differently:

- **Sampling mask: keeps the grey.** That's where it matters - it decides
  how much the sampler may change each spot.
- **Blend mask: every painted pixel counts as 100 %**, with the usual soft
  outer edge - exactly as for a hard mask. Merge pastes the whole painted
  area back fully.

So the grey counts **once**, in the sampler. Whatever the sampler made of
a grey spot - a little change or a lot - lands in the picture as made.

### 10.4 Soft mask, no DD

![Soft mask, no DD](images/merge_soft_nodd.png)

- Sampler (sampling mask, right area 50 %): every step is 50 % model + 50 %
  original. The model draws, gets pulled half back, again and again. The
  detail comes out weaker and muddy - a faint, washed-out mix of old and
  new ("ghosting", see 9.4).
- Merge (blend mask, 100 % inside): pastes that muddy version back fully.

Works, but grey without DD is not clean. The lower the grey, the less
changes at all: in a test at 20 % and denoise 0.5 the change was
invisible.

### 10.5 Soft mask, with DD - the intended use

![Soft mask + DD](images/merge_soft_dd.png)

- Sampler with DD (sampling mask, right area 50 %): that area stays
  original for the first half of the steps, then the model may redraw it
  freely for the second half. By then the picture is half finished, so it
  changes only finer details - here soft shading and a faint weave, no
  seams. No muddy mix.
- Merge (blend mask, 100 % inside): pastes it back fully.

Grey = **how much detail may change** in that spot (a local denoise
strength, see 9.5-9.6). The left area gets the full treatment, the right
one a lighter, clean one.

### 10.6 Setting "As painted" - grey in both masks

*Settings > XenoForge Inpaint Canvas > Grey paste-back > As painted* keeps
the grey in the blend mask as well. Merge then pastes a 50 % area back at
only 50 %:

![Soft mask + DD, As painted](images/merge_soft_dd_as_painted.png)

The sampler did its lighter detail pass - and Merge throws half of it away
again: the right ball and weave end up flatter than the AI drew them. The
grey counted twice.

Measured on a real test image (20 % area, DD, denoise 0.5; average change
on the 0-255 colour scale, largest in brackets):

| Where | Average change |
|---|---|
| Sampler output, before Merge | 4.1 (139) |
| Final, default (pasted fully) | 3.9 (114) |
| Final, "As painted" | 1.0 (23) |

That's why "Fully" is the default. "As painted" is only for the rare case
that you want the new picture laid over the old one like a half-transparent
layer.

### 10.7 In one table

| | Hard mask | Soft mask |
|---|---|---|
| **No DD** | normal inpaint | grey = weaker, muddy change |
| **With DD** | normal inpaint (DD idle) | grey = lighter, clean detail pass |

Hard masks give the same result with either paste-back setting.