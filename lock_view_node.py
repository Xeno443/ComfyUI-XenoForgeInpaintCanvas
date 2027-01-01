"""XenoForge Lock View: Lock / Unlock buttons that freeze zoom and position of
the workflow area. Everything happens in js/lock_view_node.js; the node has no
inputs or outputs and is never part of a run (a virtual node in the frontend)."""

from comfy_api.latest import io


class XenoForgeLockView(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeLockView",
            display_name="XenoForge Lock View",
            category="utils",
            description=(
                "Locks zoom and position of the workflow area, so the mouse wheel cannot zoom it by accident "
                "while you work in an image area. Nodes stay usable."
            ),
            search_aliases=["lock zoom", "lock canvas", "disable zoom", "freeze view"],
            inputs=[],
            outputs=[],
        )

    @classmethod
    def execute(cls) -> io.NodeOutput:
        return io.NodeOutput()
