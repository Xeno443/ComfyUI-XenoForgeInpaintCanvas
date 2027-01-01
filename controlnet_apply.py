"""XenoForge ControlNet: which ControlNet file fits which model, and how it is
applied - with ComfyUI's own nodes, by node expansion, so ComfyUI keeps the
loaded file between runs.

  UNet (SDXL, SD 1.5)  files in models/controlnet, added to positive / negative
  Anima                LLLite files in models/model_patches, added to the model
"""

import os

import folder_paths
import nodes
from comfy.cldm.control_types import UNION_CONTROLNET_TYPES
from comfy_execution.graph_utils import GraphBuilder

UNET_FOLDER, ANIMA_FOLDER = "controlnet", "model_patches"
# type -> number in a union ControlNet (ProMax), see UNION_CONTROLNET_TYPES.
UNION_NUMBER = {"OpenPose": 0, "Depth": 1, "Scribble": 2, "Canny": 3, "Lineart": 3}
UNET_NAMES = {768: "SD 1.5", 1024: "SD 2", 1280: "the SDXL refiner", 2048: "SDXL"}


def file_list():
    """All files for the list; model_patches can also hold files for other uses."""
    names = []
    for folder in (UNET_FOLDER, ANIMA_FOLDER):
        if folder in folder_paths.folder_names_and_paths:  # model_patches: not in older ComfyUI
            names += [n for n in folder_paths.get_filename_list(folder) if n not in names]
    return names


def _locate(name):
    for folder in (UNET_FOLDER, ANIMA_FOLDER):
        path = folder_paths.get_full_path(folder, name) if folder in folder_paths.folder_names_and_paths else None
        if path:
            return folder, path
    raise ValueError(f"ControlNet model not found: {name}")


def file_kind(path):
    """What a ControlNet file is for: "Anima", "Anima inpaint", a UNet's context
    size (see UNET_NAMES), "other", or None if it can't be told. Reads only the header."""
    if not path.endswith(".safetensors"):
        return None
    from safetensors import safe_open

    with safe_open(path, framework="pt") as f:
        keys = set(f.keys())
        size = lambda key: f.get_slice(key).get_shape()[1]
        if "lllite_conditioning1.conv1.weight" in keys:
            return "Anima inpaint" if size("lllite_conditioning1.conv1.weight") == 4 else "Anima"
        if any(k.startswith("lllite_") for k in keys):
            return "other"  # older LLLite formats
        cross = next((k for k in keys if k.endswith("attn2.to_k.weight")), None)
        if cross:
            return size(cross)
        if any(k.startswith(("transformer_blocks.", "double_blocks.", "controlnet_blocks.", "control_blocks.", "control_layers.")) for k in keys):
            return "other"  # ControlNets of transformer models: Flux, Qwen, ...
    return None


def model_kind(model):
    """(kind as in file_kind, name) of the connected model."""
    config = model.model.model_config
    name = type(config).__name__
    if name == "Anima":
        return "Anima", "Anima"
    unet = getattr(config, "unet_config", {})
    if "model_channels" in unet and "context_dim" in unet:
        return unet["context_dim"], UNET_NAMES.get(unet["context_dim"], name)
    return "other", name


def check(model, name):
    """Folder and kind of the file, or a ValueError that says what doesn't fit."""
    folder, path = _locate(name)
    kind, (wanted, model_name) = file_kind(path), model_kind(model)
    short = os.path.basename(name)
    if kind == "Anima inpaint":
        raise ValueError(f"{short} is a ControlNet for inpainting, it can't use a map")
    if wanted == "other":
        raise ValueError(f"the connected model is {model_name}; this node supports SDXL and Anima")
    if kind is None and folder == UNET_FOLDER and wanted != "Anima":
        return folder, kind  # can't be told: let ComfyUI try
    if kind != wanted:
        made_for = UNET_NAMES.get(kind, kind)
        what = f"is a ControlNet for {made_for}" if made_for not in ("other", None) else "is not a ControlNet for SDXL or Anima"
        raise ValueError(f"{short} {what}, but the connected model is {model_name}")
    if kind == "Anima" and folder != ANIMA_FOLDER:
        raise ValueError(f"{short} is a ControlNet for Anima: move it to models/{ANIMA_FOLDER}")
    return folder, kind


def apply(model, positive, negative, hint, name, type_, weight, start, end):
    """-> (model, positive, negative, graph to expand)."""
    _folder, kind = check(model, name)
    graph = GraphBuilder()
    if kind == "Anima":
        if "AnimaLLLiteApply" not in nodes.NODE_CLASS_MAPPINGS:
            raise ValueError("ControlNet for Anima needs a newer ComfyUI (node AnimaLLLiteApply is missing)")
        patch = graph.node("ModelPatchLoader", name=name)
        out = graph.node("AnimaLLLiteApply", model=model, model_patch=patch.out(0), image=hint,
                         strength=weight, start_percent=start, end_percent=end)
        return out.out(0), positive, negative, graph.finalize()
    number = UNION_NUMBER[type_]
    union_type = next(key for key, n in UNION_CONTROLNET_TYPES.items() if n == number)
    loader = graph.node("ControlNetLoader", control_net_name=name)
    typed = graph.node("SetUnionControlNetType", control_net=loader.out(0), type=union_type)  # no effect on other files
    out = graph.node("ControlNetApplyAdvanced", positive=positive, negative=negative, control_net=typed.out(0),
                     image=hint, strength=weight, start_percent=start, end_percent=end)
    return model, out.out(0), out.out(1), graph.finalize()
