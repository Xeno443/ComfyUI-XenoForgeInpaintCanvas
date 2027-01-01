"""XenoForge Save Image: Save Image with Forge's folders, names and metadata.

Saves to output/<folder>/<yyyy-mm-dd>/NNNNN-<seed>.png as Forge does
(NNNNN = highest number in that folder + 1; NNNNN.png when no seed is
found). The PNG gets ComfyUI's usual `prompt` and `workflow` chunks (as core
Save Image) plus a Forge / A1111 `parameters` text, so Forge's PNG Info and
other A1111-style readers find the prompts and the basic generation info.

The generation info is read from the queued graph (hidden PROMPT): from the
image back to the nearest sampler, then its prompt, model and settings.
Only nodes this file knows are read; a value from any other node is left
out, never guessed - an incomplete parameters text is fine, a wrong one is
not. Without a KSampler before the image (e.g. SamplerCustomAdvanced) no
`parameters` are written. Reading never stops the save: on any problem the
image is saved without `parameters`.
"""

import datetime
import hashlib
import json
import logging
import os
import re
from collections import deque

import numpy as np
from PIL import Image
from PIL.PngImagePlugin import PngInfo

import folder_paths
from comfy.cli_args import args
from comfy_api.latest import io

from .prompt_node import build_prompts, parse_state

TAG = "[XenoForge Save Image]"
SAMPLERS = {"KSampler": "seed", "KSamplerAdvanced": "noise_seed"}
NUMBER_RE = re.compile(r"^(\d+)")

# ComfyUI sampler / scheduler names -> Forge's display names. Unknown names
# are written as they are.
SAMPLER_NAMES = {
    "euler": "Euler", "euler_ancestral": "Euler a", "heun": "Heun", "dpm_2": "DPM2",
    "dpm_2_ancestral": "DPM2 a", "lms": "LMS", "dpm_fast": "DPM fast", "dpm_adaptive": "DPM adaptive",
    "dpmpp_2s_ancestral": "DPM++ 2S a", "dpmpp_sde": "DPM++ SDE", "dpmpp_2m": "DPM++ 2M",
    "dpmpp_2m_sde": "DPM++ 2M SDE", "dpmpp_3m_sde": "DPM++ 3M SDE", "ddim": "DDIM", "uni_pc": "UniPC",
    "lcm": "LCM", "deis": "DEIS", "restart": "Restart", "euler_cfg_pp": "Euler CFG++",
    "euler_ancestral_cfg_pp": "Euler a CFG++", "dpmpp_2m_cfg_pp": "DPM++ 2M CFG++", "ipndm": "iPNDM",
}
SCHEDULER_NAMES = {
    "normal": "Normal", "karras": "Karras", "exponential": "Exponential", "sgm_uniform": "SGM Uniform",
    "simple": "Simple", "ddim_uniform": "DDIM", "beta": "Beta", "linear_quadratic": "Linear Quadratic",
    "kl_optimal": "KL Optimal",
}


# --- reading the queued graph -------------------------------------------------

def _is_link(v):
    return isinstance(v, list) and len(v) == 2 and isinstance(v[1], int)


# ComfyUI's value nodes (comfy_extras/nodes_primitive.py): their one input
# `value` is their output. Only these are read through: a node of another
# kind with one input (a text file loader: path; a wildcard node: template)
# outputs something else than that input.
VALUE_NODES = {"PrimitiveString", "PrimitiveStringMultiline", "PrimitiveInt", "PrimitiveFloat", "PrimitiveBoolean"}


def _inside(root, path):
    """Is `path` inside `root`? (False for another drive, where commonpath
    raises.)"""
    try:
        return os.path.commonpath([root, path]) == root
    except ValueError:
        return False


class Graph:
    def __init__(self, prompt, off_as_comments=False):
        self.nodes = prompt if isinstance(prompt, dict) else {}
        # XenoForge Prompt: keep switched-off blocks as /* ... */.
        self.off_as_comments = off_as_comments

    def node(self, nid):
        n = self.nodes.get(str(nid))
        return n if isinstance(n, dict) else None

    def inputs(self, nid):
        return (self.node(nid) or {}).get("inputs") or {}

    def cls(self, nid):
        return (self.node(nid) or {}).get("class_type")

    def value(self, v, depth=0):
        """A literal input value, or the value behind a link when it comes
        from one of ComfyUI's value nodes (VALUE_NODES); else None."""
        if not _is_link(v):
            return v
        if depth > 8 or self.cls(v[0]) not in VALUE_NODES:
            return None
        return self.value(self.inputs(v[0]).get("value"), depth + 1)

    def nearest(self, start_link, classes):
        """Breadth-first from a link's source node upstream: the first node of
        one of `classes`."""
        if not _is_link(start_link):
            return None
        seen = set()
        queue = deque([str(start_link[0])])
        while queue:
            nid = queue.popleft()
            if nid in seen:
                continue
            seen.add(nid)
            if self.cls(nid) in classes:
                return nid
            for v in self.inputs(nid).values():
                if _is_link(v):
                    queue.append(str(v[0]))
        return None


def _text(g, v, depth=0):
    """A text input's value: literal, from a value node, or from XenoForge
    Prompt's positive_text / negative_text output. None otherwise."""
    if depth > 12:
        return None
    if _is_link(v) and g.cls(v[0]) == "XenoForgePrompt":
        return _xfp_prompt(g, str(v[0]), v[1] - 2, depth + 1) if v[1] in (2, 3) else None
    text = g.value(v)
    return text if isinstance(text, str) else None


def _xfp_prompt(g, nid, which, depth=0):
    """XenoForge Prompt's positive (which=0) or negative (1) text, rebuilt
    from its queued blocks (switched-off ones as comments, if wanted). None if
    its BASE input comes from a node that can't be read."""
    inp = g.inputs(nid)
    state = parse_state(inp.get("prompt"))
    base = dict(state.get("base") or {})
    key, name = ("pos", "base_positive") if which == 0 else ("neg", "base_negative")
    if name in inp:
        text = _text(g, inp[name], depth + 1)
        if text is None:
            return None
        base[key] = text
    sep = g.value(inp.get("separator", "\n"))
    return build_prompts({**state, "base": base}, sep if isinstance(sep, str) else "\n", g.off_as_comments)[which]


def _prompt_text(g, link, which, depth=0):
    """Text of a conditioning input (`which` = "positive" / "negative"): from
    XenoForge Prompt or CLIP Text Encode (its text may come from XenoForge
    Prompt's text outputs), through pass-through nodes that have an input of
    the same name (e.g. InpaintModelConditioning) or a single `conditioning`
    input. "" after ConditioningZeroOut. None if not found."""
    if not _is_link(link) or depth > 12:
        return None
    nid, slot = str(link[0]), link[1]
    cls, inp = g.cls(nid), g.inputs(nid)
    if cls == "XenoForgePrompt":
        return _xfp_prompt(g, nid, slot, depth) if slot in (0, 1) else None
    if cls == "CLIPTextEncode":
        return _text(g, inp.get("text"), depth)
    if cls == "ConditioningZeroOut":
        # Zeroed out = no text, whatever went in (Flux / Krea workflows zero
        # the positive to get the negative).
        return ""
    for name in (which, "conditioning"):
        if name in inp:
            return _prompt_text(g, inp[name], which, depth + 1)
    return None


MODEL_INPUTS = {"ckpt_name": "checkpoints", "unet_name": "diffusion_models"}


def _model_file(g, link, depth=0):
    """(file name as in the loader, its models folder) behind a model input,
    through nodes with a `model` input (LoRA loaders, Differential Diffusion,
    ...); None if not found."""
    if not _is_link(link) or depth > 20:
        return None
    inp = g.inputs(link[0])
    for key, folder in MODEL_INPUTS.items():
        name = g.value(inp.get(key)) if key in inp else None
        if isinstance(name, str):
            return name, folder
    return _model_file(g, inp.get("model"), depth + 1)


# --- model hash (as Forge Neo: sha256 of the whole file, first 10 chars) -------

HASH_CACHE_FILE = "xenoforge_hashes.json"  # in ComfyUI's user folder


def _hash_cache_path():
    return os.path.join(folder_paths.get_user_directory(), HASH_CACHE_FILE)


def _load_hash_cache():
    try:
        with open(_hash_cache_path(), encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_hash_cache(cache):
    path = _hash_cache_path()
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cache, f, indent=1)
    os.replace(tmp, path)


def model_hash(path, calculate):
    """Forge's "Model hash" (first 10 hex chars of the file's sha256). Cached
    in user/xenoforge_hashes.json by path, size and modification time. With
    `calculate` off only cached hashes are used (None otherwise)."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    key = os.path.normcase(os.path.abspath(path))
    cache = _load_hash_cache()
    entry = cache.get(key)
    if isinstance(entry, dict) and entry.get("mtime") == st.st_mtime and entry.get("size") == st.st_size:
        return (entry.get("sha256") or "")[:10] or None
    if not calculate:
        return None
    logging.info("%s Calculating sha256 for %s (once per model, then cached)", TAG, path)
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(16 * 1024 * 1024), b""):
            h.update(chunk)
    digest = h.hexdigest()
    logging.info("%s %s: %s", TAG, os.path.basename(path), digest)
    cache[key] = {"mtime": st.st_mtime, "size": st.st_size, "sha256": digest}
    try:
        _save_hash_cache(cache)
    except OSError as e:
        logging.warning("%s hash cache not saved: %s", TAG, e)
    return digest[:10]


def generation_info(prompt, unique_id, calculate_hash=False, off_as_comments=False):
    """{prompt, negative, steps, sampler, scheduler, cfg, seed, denoise,
    model, model_hash} - every value that could be read; missing ones are
    absent."""
    g = Graph(prompt, off_as_comments)
    images = g.inputs(unique_id).get("images")
    sampler = g.nearest(images, SAMPLERS)
    if sampler is None:
        return {}
    inp = g.inputs(sampler)
    info = {}
    seed_link = inp.get(SAMPLERS[g.cls(sampler)])
    steps_link, denoise_link = inp.get("steps"), inp.get("denoise")
    # Inpaint Steps feeding the sampler: report its own values, in Forge's
    # sense (steps of the schedule + denoising strength).
    steps_node = next((str(l[0]) for l in (steps_link, denoise_link)
                       if _is_link(l) and g.cls(l[0]) == "XenoForgeInpaintSteps"), None)
    if steps_node is not None:
        src = g.inputs(steps_node)
        info["steps"] = g.value(src.get("steps"))
        info["denoise"] = g.value(src.get("denoise"))
    if _is_link(seed_link) and g.cls(seed_link[0]) == "XenoForgeInpaintSteps":
        info["seed"] = g.value(g.inputs(seed_link[0]).get("seed"))
    if info.get("steps") is None:
        info["steps"] = g.value(steps_link)
    if info.get("denoise") is None:
        info["denoise"] = g.value(denoise_link)
    if info.get("seed") is None:
        info["seed"] = g.value(seed_link)
    info["cfg"] = g.value(inp.get("cfg"))
    info["sampler"] = g.value(inp.get("sampler_name"))
    info["scheduler"] = g.value(inp.get("scheduler"))
    info["prompt"] = _prompt_text(g, inp.get("positive"), "positive")
    info["negative"] = _prompt_text(g, inp.get("negative"), "negative")
    model = _model_file(g, inp.get("model"))
    if model is not None:
        name, folder = model
        info["model"] = os.path.splitext(os.path.basename(name))[0]
        path = folder_paths.get_full_path(folder, name)
        if path:
            info["model_hash"] = model_hash(path, calculate_hash)
    return {k: v for k, v in info.items() if v is not None}


def _fmt(v):
    if isinstance(v, float):
        return f"{v:g}"
    s = str(v)
    return json.dumps(s) if ("," in s or ":" in s) else s  # A1111 quotes such values


def parameters_text(info, width, height):
    """Forge / A1111 `parameters`: prompt, "Negative prompt:" line, then the
    settings line in Forge's order. None when the settings line would have
    fewer than 3 fields (no sampler found): A1111 / Forge read such a last
    line as part of the prompt."""
    lines = [info.get("prompt", "")]
    if info.get("negative"):
        lines.append(f"Negative prompt: {info['negative']}")
    fields = []
    if "steps" in info:
        fields.append(("Steps", info["steps"]))
    if "sampler" in info:
        fields.append(("Sampler", SAMPLER_NAMES.get(info["sampler"], info["sampler"])))
    if "scheduler" in info:
        fields.append(("Schedule type", SCHEDULER_NAMES.get(info["scheduler"], info["scheduler"])))
    if "cfg" in info:
        fields.append(("CFG scale", info["cfg"]))
    if "seed" in info:
        fields.append(("Seed", info["seed"]))
    fields.append(("Size", f"{width}x{height}"))
    if "model_hash" in info:
        fields.append(("Model hash", info["model_hash"]))
    if "model" in info:
        fields.append(("Model", info["model"]))
    if "denoise" in info and info["denoise"] < 1:
        fields.append(("Denoising strength", info["denoise"]))
    if len(fields) < 3:
        return None
    lines.append(", ".join(f"{k}: {_fmt(v)}" for k, v in fields))
    return "\n".join(lines)


# --- saving ----------------------------------------------------------------------

# File name variants (setting "File name"). Forge's: a running number (the
# highest leading number in the folder + 1), then seed / model. "comfyui" =
# core Save Image's ComfyUI_00001_.png with its own counter.
NAME_STYLES = ("number-seed", "number", "number-seed-model", "comfyui")
COMFY_PREFIX = "ComfyUI"
COMFY_RE = re.compile(rf"^{COMFY_PREFIX}_(\d+)_")
UNSAFE_NAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')


def _target_dir(folder, date_folder):
    """output/<folder>[/<date>], kept inside the output directory."""
    out = os.path.abspath(folder_paths.get_output_directory())
    sub = (folder or "").strip().replace("\\", "/").strip("/")
    parts = [out, sub] + ([datetime.date.today().isoformat()] if date_folder else [])
    path = os.path.abspath(os.path.join(*parts))
    if not _inside(out, path):
        raise ValueError(f"{TAG} folder must stay inside the output folder: {folder}")
    os.makedirs(path, exist_ok=True)
    rel = os.path.relpath(path, out)
    return path, "" if rel == "." else rel.replace("\\", "/")


def _next_number(path, pattern):
    """Highest number matched by `pattern` in the folder + 1 (0 for Forge's
    styles, as Forge starts at 00000; 1 for ComfyUI's)."""
    highest = -1
    with os.scandir(path) as it:
        for e in it:
            m = pattern.match(e.name)
            if m and e.is_file():  # files only: date folders (2026-...) are no numbers
                highest = max(highest, int(m.group(1)))
    return highest + 1


def _file_name(style, number, info):
    if style == "comfyui":
        return f"{COMFY_PREFIX}_{number:05}_.png"
    parts = [f"{number:05}"]
    if style != "number" and info.get("seed") is not None:
        parts.append(str(info["seed"]))
    if style == "number-seed-model" and info.get("model"):
        parts.append(UNSAFE_NAME_RE.sub("_", info["model"])[:60].strip(" ."))
    return "-".join(parts) + ".png"


class XenoForgeSaveImage(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgeSaveImage",
            display_name="XenoForge Save Image",
            category="image",
            description=(
                "Save Image the Forge way: output/<folder>/<date>/00012-<seed>.png, and Forge / A1111 "
                "generation info (prompt, steps, sampler, seed, ...) in the PNG next to ComfyUI's workflow."
            ),
            search_aliases=["save", "save image", "forge save", "a1111 metadata", "png info"],
            inputs=[
                io.Image.Input("images", tooltip="The images to save"),
                io.String.Input("folder", default="img2img-images",
                                tooltip="Folder inside ComfyUI's output folder; a date folder (yyyy-mm-dd) is added below it (setting)"),
                # Hidden; the frontend sends the "Calculate model hashes"
                # setting here. Off = only hashes already cached are written.
                io.Boolean.Input("calculate_hash", default=True, optional=True, socketless=True, extra_dict={"hidden": True}),
                # Hidden; the frontend sends the other Save Image settings.
                io.Boolean.Input("date_folder", default=True, optional=True, socketless=True, extra_dict={"hidden": True}),
                io.Combo.Input("name_style", options=list(NAME_STYLES), default="number-seed", optional=True,
                               socketless=True, extra_dict={"hidden": True}),
                io.Boolean.Input("forge_metadata", default=True, optional=True, socketless=True, extra_dict={"hidden": True}),
                io.Boolean.Input("disabled_blocks", default=True, optional=True, socketless=True, extra_dict={"hidden": True}),
            ],
            outputs=[io.Image.Output("images", display_name="images")],
            hidden=[io.Hidden.prompt, io.Hidden.extra_pnginfo, io.Hidden.unique_id],
            is_output_node=True,
        )

    @classmethod
    def execute(cls, images, folder="img2img-images", calculate_hash=True, date_folder=True,
                name_style="number-seed", forge_metadata=True, disabled_blocks=True) -> io.NodeOutput:
        path, subfolder = _target_dir(folder, date_folder is not False)
        style = name_style if name_style in NAME_STYLES else "number-seed"
        write_params = forge_metadata is not False and not args.disable_metadata
        prompt, extra = cls.hidden.prompt, cls.hidden.extra_pnginfo
        info = {}
        # Read also without the Forge metadata: the file name may use the
        # seed / model. The model hash only when it is written.
        if write_params or style in ("number-seed", "number-seed-model"):
            try:
                info = generation_info(prompt, cls.hidden.unique_id, write_params and calculate_hash is not False,
                                       disabled_blocks is not False)
            except Exception as e:  # never stop the save because of metadata
                logging.warning("%s generation info not read: %s", TAG, e)
                info = {}

        if write_params and "steps" not in info and "sampler" not in info:
            logging.info("%s no KSampler found before the image: Forge parameters left out", TAG)

        results = []
        pattern = COMFY_RE if style == "comfyui" else NUMBER_RE
        number = max(_next_number(path, pattern), 1 if style == "comfyui" else 0)
        for image in images:
            img = Image.fromarray(np.clip(255.0 * image.cpu().numpy(), 0, 255).astype(np.uint8))
            metadata = None
            if not args.disable_metadata:
                metadata = PngInfo()
                if write_params:
                    try:
                        text = parameters_text(info, img.width, img.height)
                        if text is not None:
                            metadata.add_text("parameters", text)
                    except Exception as e:
                        logging.warning("%s parameters not written: %s", TAG, e)
                if prompt is not None:
                    metadata.add_text("prompt", json.dumps(prompt))
                if extra is not None:
                    for key in extra:
                        metadata.add_text(key, json.dumps(extra[key]))
            name = _file_name(style, number, info)
            while os.path.exists(os.path.join(path, name)):  # e.g. a file saved meanwhile
                number += 1
                name = _file_name(style, number, info)
            img.save(os.path.join(path, name), pnginfo=metadata, compress_level=4)
            results.append({"filename": name, "subfolder": subfolder, "type": "output"})
            number += 1
        return io.NodeOutput(images, ui={"images": results})
