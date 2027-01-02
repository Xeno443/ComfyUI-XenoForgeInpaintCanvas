"""Inpaint Area Preview: shows the part of the image Inpaint Prepare cuts out
(mask, padding and aspect ratio included), live while the mask is painted.

Everything happens in the browser (js/area_preview.js): it follows the wire
back to Inpaint Prepare and repeats the area rules. The node is never part of
a run: it has no outputs and is no output node, so ComfyUI skips it.
"""

from comfy_api.latest import io

from .inpaint_merge import MergeData


class XenoForgeInpaintAreaPreview(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeInpaintAreaPreview",
            display_name="Inpaint Area Preview",
            category="image/inpaint",
            description=(
                "Shows the area that is sent to the sampler, padding included, live while you paint the mask - no run needed. "
                "Connect any output that comes after Inpaint Prepare, e.g. its image, or the result of a subgraph that contains it."
            ),
            inputs=[
                io.MultiType.Input(
                    "source", types=[io.Image, io.Latent, io.Mask, MergeData],
                    tooltip="Any output after Inpaint Prepare. Only the connection is used, to find Inpaint Prepare",
                ),
            ],
            outputs=[],
        )

    @classmethod
    def execute(cls, source) -> io.NodeOutput:
        return io.NodeOutput()
