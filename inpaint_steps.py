"""Inpaint Steps: Forge's two img2img step modes for core KSampler, plus a
seed with random / fixed.

KSampler with steps s and denoise d builds a schedule of int(s / d) steps and
runs the last s (comfy/samplers.py KSampler.set_steps). Forge
(modules/sd_samplers_common.py setup_img2img_steps):
- "exact steps" on: schedule int(steps / d), runs `steps` -> the same as
  KSampler(steps, d).
- off (Forge's default): schedule `steps`, runs int(d * steps) + 1. KSampler
  gets s = that and a denoise of s / (steps + 0.5), so int(s / denoise) is
  exactly `steps` (the + 0.5 guards against float rounding) - the same
  schedule, the same noise level as Forge.
"""

import logging

from comfy_api.latest import io, ui


def inpaint_steps(steps, denoise, exact_steps):
    """-> (steps for KSampler, denoise for KSampler, info line)."""
    if denoise <= 0:
        return steps, 0.0, "denoise 0: nothing is sampled"
    if exact_steps:
        total = int(steps / min(denoise, 0.999))
        return steps, denoise, f"Runs {steps} of {total} steps"
    run = int(min(denoise, 0.999) * steps) + 1
    return run, run / (steps + 0.5), f"Runs {run} of {steps} steps"


class XenoForgeInpaintSteps(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeInpaintSteps",
            display_name="Inpaint Steps",
            category="image/inpaint",
            description=(
                "Forge's img2img step modes for KSampler: steps x denoise (Forge's default) or exactly the "
                "set steps, plus a seed. Wire steps / denoise / seed into KSampler's inputs."
            ),
            inputs=[
                io.Int.Input("steps", default=30, min=1, max=10000, tooltip="Sampling steps, as Forge's slider"),
                io.Float.Input("denoise", default=0.35, min=0.0, max=1.0, step=0.01, tooltip="Denoising strength, as Forge's slider"),
                io.Boolean.Input(
                    "exact_steps", default=False,
                    tooltip="On = always run the set steps (Forge's 'do exactly the number of steps'). Off = run steps x denoise (Forge's default)",
                ),
                io.Int.Input("seed", default=0, min=0, max=0xFFFFFFFFFFFFFFFF, control_after_generate=True),
            ],
            outputs=[
                io.Int.Output("steps", display_name="steps", tooltip="For KSampler's steps"),
                io.Float.Output("denoise", display_name="denoise", tooltip="For KSampler's denoise (slightly adjusted in steps x denoise mode so KSampler uses Forge's exact schedule)"),
                io.Int.Output("seed", display_name="seed", tooltip="For KSampler's seed"),
            ],
        )

    @classmethod
    def execute(cls, steps, denoise, exact_steps, seed) -> io.NodeOutput:
        out_steps, out_denoise, info = inpaint_steps(steps, denoise, exact_steps)
        logging.info("[Inpaint Steps] %s", info)
        # Shown in the node by js/info_text.js (onExecuted).
        return io.NodeOutput(out_steps, out_denoise, seed, ui=ui.PreviewText(info))
