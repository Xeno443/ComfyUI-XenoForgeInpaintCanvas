# Inpaint Steps

Forge / A1111's two img2img step modes for core **KSampler**, plus a seed.

## Wiring

Connect `steps`, `denoise` and `seed` to KSampler's inputs of the same name
(drag the output onto KSampler's field). Set the values here, not on
KSampler.

## Step modes

| `exact_steps` | webui setting | Runs (28 steps, denoise 0.6) |
|---|---|---|
| off (default) | default: *Sampling steps x Denoising strength* | 17 of 28 steps |
| on | *During img2img, do exactly the number of Steps the slider specifies* | 28 of 46 steps |

- **Off** = webui's default: a schedule of `steps`, of which only the part
  for the denoise strength runs - fewer steps at low denoise. KSampler does
  this when given fewer steps; this node works them out. The `denoise`
  output is then slightly adjusted (e.g. 0.596 instead of 0.6) so KSampler
  picks exactly webui's schedule - the noise level is the same as webui's.
- **On** = KSampler's normal behaviour: always the set steps, spread over the
  part of a longer schedule that matches the denoise.

The info box shows what runs, e.g. `Runs 17 of 28 steps`.

## Seed

The seed is the number that starts the noise: same seed + same settings =
same image. The control below it sets what happens after each queue:
*randomize* (new seed), *fixed*, *increment*, *decrement*. By default
ComfyUI changes it **after** queueing, so the number shown after a run is
already the next one (a ComfyUI setting switches this to before).

## Max steps

*Settings > XenoForge Inpaint Canvas > Max steps* (default 50) is the upper
limit of the `steps` field. Saved workflows with more steps keep their value.
