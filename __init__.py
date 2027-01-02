"""XenoForge Inpaint Canvas - a Forge-style inpaint canvas inside a ComfyUI node."""

from typing_extensions import override

from comfy_api.latest import ComfyExtension, io

from .canvas_node import XenoForgeInpaintCanvas, XenoForgeInpaintCanvasAutoMask
from .inpaint_size import XenoForgeInpaintSizeFromMask
from .inpaint_merge import XenoForgeInpaintPrepare, XenoForgeInpaintMerge
from .result_node import XenoForgeInpaintResult
from .area_preview_node import XenoForgeInpaintAreaPreview
from .inpaint_steps import XenoForgeInpaintSteps
from .prompt_node import XenoForgePrompt
from .save_node import XenoForgeSaveImage
from .upscale_node import XenoForgeUpscale  # (also registers its server route)
from .remove_background_node import XenoForgeRemoveBackground  # (also registers its server route)
from .controlnet_node import XenoForgeControlNet, XenoForgeControlNetMap  # (also registers its server route)
from .lock_view_node import XenoForgeLockView
from .automask import routes as _automask_routes  # noqa: F401  (registers the server routes)
from . import cleanup as _cleanup_route  # noqa: F401  (registers the cleanup route)
from . import prompt_tags as _prompt_tag_routes  # noqa: F401  (registers the tag list routes)
from . import save_routes as _save_routes  # noqa: F401  (registers the open-folder route)

WEB_DIRECTORY = "./js"


class XenoForgeInpaintCanvasExtension(ComfyExtension):
    @override
    async def get_node_list(self) -> list[type[io.ComfyNode]]:
        return [XenoForgeInpaintCanvas, XenoForgeInpaintCanvasAutoMask, XenoForgeInpaintSizeFromMask, XenoForgeInpaintPrepare, XenoForgeInpaintMerge, XenoForgeInpaintSteps, XenoForgeInpaintResult, XenoForgeInpaintAreaPreview, XenoForgePrompt, XenoForgeSaveImage, XenoForgeUpscale, XenoForgeRemoveBackground, XenoForgeControlNet, XenoForgeControlNetMap, XenoForgeLockView]


async def comfy_entrypoint() -> XenoForgeInpaintCanvasExtension:
    return XenoForgeInpaintCanvasExtension()


__all__ = ["WEB_DIRECTORY", "comfy_entrypoint"]
