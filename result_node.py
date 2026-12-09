"""Inpaint Result: shows the result, optionally with a slider to compare it
with the original, plus a "Send to Inpaint Canvas" button and wheel zoom /
right-drag pan (js/inpaint_result.js).

Works in both node renderers (core's Compare Images is Nodes 2.0 only). Saves
nothing permanent - like Preview Image it writes temp files; wire the result
into Save Image as well to keep every result.
"""

import nodes
from comfy_api.latest import io


class XenoForgeInpaintResult(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeInpaintResult",
            display_name="Inpaint Result",
            category="image/inpaint",
            description=(
                "Shows the inpaint result with a Send to Inpaint Canvas button; with original connected, "
                "a slider compares the two. Mouse wheel = zoom, right-drag = pan, R or double-click = fit. "
                "Saves nothing - wire the result into Save Image as well for that."
            ),
            is_output_node=True,
            inputs=[
                io.Image.Input("original", optional=True, tooltip="The original, e.g. the canvas node's image. Adds the compare slider (original left of it)"),
                io.Image.Input("result", tooltip="The result, e.g. Inpaint Stitch's output"),
            ],
            outputs=[],
        )

    @classmethod
    def execute(cls, result, original=None) -> io.NodeOutput:
        # Own ui keys (not "images"): the frontend would otherwise draw the
        # images itself, on top of our display.
        preview = nodes.PreviewImage()
        result_images = preview.save_images(result, "xenoforge.result")["ui"]["images"]
        compare_images = []
        if original is not None:
            compare_images = preview.save_images(original, "xenoforge.compare")["ui"]["images"]
        return io.NodeOutput(ui={"result_images": result_images, "compare_images": compare_images})
