"""Preprocessors of XenoForge ControlNet that need a model: depth, pose, lineart, HED.

Depth and pose are done by ComfyUI's own nodes (Depth Anything 3, SDPose, RT-DETR),
called directly: SDPose's file may lie outside models/checkpoints, where core's
loader doesn't find it. The line models are our own code (controlnet_lines.py). Call only from a running prompt (ComfyUI's model
management is not made for other threads); the preview button queues a small job
for that.

Missing files are downloaded on first use. Results are remembered, the models
are not kept: the next picture loads them again, which takes a second or two.
"""

import hashlib
import logging
import os
from collections import OrderedDict

import numpy as np
import torch

import comfy.model_management as mm
import comfy.sd
import comfy.utils
import folder_paths
import nodes

from .automask.models import download
from .controlnet_lines import MODELS as LINE_MODELS

TAG = "[XenoForge ControlNet]"
_HF = "https://huggingface.co/Comfy-Org"
_ANNOTATORS = "https://huggingface.co/lllyasviel/Annotators/resolve/main"  # as Forge

# folders: looked up in this order, downloaded into the first. SDPose is a
# checkpoint for ComfyUI, but in models/checkpoints it would be listed among the
# image models (also in Forge, if it shares the folder).
FILES = {
    "depth": {
        "folders": ["geometry_estimation"], "file": "depth_anything_3_mono_large.safetensors",
        "url": f"{_HF}/Depth-Anything-3/resolve/main/geometry_estimation/depth_anything_3_mono_large.safetensors",
        "sha256": "9b44eda5bedba5b4e125686fdb79d1db309c1b9785277576eb930f885b008f96",
    },
    "pose": {
        "folders": ["detection", "checkpoints"], "file": "sdpose_wholebody_fp16.safetensors",
        "url": f"{_HF}/SDPose/resolve/main/checkpoints/sdpose_wholebody_fp16.safetensors",
        "sha256": "63d01f9a7494560693b24767f4469d59c9d3266b31ff0a253e74d1e611442721",
    },
    "people": {
        "folders": ["detection", "diffusion_models"], "file": "rt_detr_v4-x-hgnet_fp16.safetensors",
        "url": f"{_HF}/SDPose/resolve/main/diffusion_models/rt_detr_v4-x-hgnet_fp16.safetensors",
        "sha256": "581f9af9bbabb664d1891cbccd823308b176ecd409146f954dfa39af3bec2476",
    },
}

for _kind, _name, _sum in (
    ("realistic", "sk_model.pth", "c686ced2a666b4850b4bb6ccf0748031c3eda9f822de73a34b8979970d90f0c6"),
    ("anime", "netG.pth", "ccabdcc3f5cf3c07cf65d58776acb21df7dfda825cdc70c9766a93fd62bfc488"),
    ("hed", "ControlNetHED.pth", "5ca93762ffd68a29fee1af9d495bf6aab80ae86f08905fb35472a083a4c7a8fa"),
):
    FILES[_kind] = {"folders": ["detection"], "file": _name, "url": f"{_ANNOTATORS}/{_name}", "sha256": _sum}

DEPTH_RESOLUTION = 1008  # longest side the depth model works at, multiple of 14
PERSON_THRESHOLD = 0.5
LINES_VRAM = 4 * 1024**3
CACHE_SIZE = 8
_cache = OrderedDict()


def _core(name):
    """A core node's class."""
    cls = nodes.NODE_CLASS_MAPPINGS.get(name)
    if cls is None:
        raise RuntimeError(f"this preprocessor needs a newer ComfyUI (node {name} is missing)")
    return cls


def _file(key):
    """Path of a model file; downloads it on first use."""
    f = FILES[key]
    for folder in f["folders"]:
        path = folder_paths.get_full_path(folder, f["file"]) if folder in folder_paths.folder_names_and_paths else None
        if path:
            return path
    dest = os.path.join(folder_paths.get_folder_paths(f["folders"][0])[0], f["file"])
    bar = comfy.utils.ProgressBar(100)

    def progress(done, total):
        mm.throw_exception_if_processing_interrupted()
        if total:
            bar.update_absolute(int(100 * done / total), 100)

    return download(f["file"], f["url"], dest, "sha256", f["sha256"], progress)


def _remembered(kind, image, make):
    """make() for this image, or its result from before."""
    key = (kind, tuple(image.shape), hashlib.sha1(image.contiguous().numpy().tobytes()).hexdigest())
    if key not in _cache:
        _cache[key] = make()
        while len(_cache) > CACHE_SIZE:
            _cache.popitem(last=False)
    _cache.move_to_end(key)
    return _cache[key]


def near_white(depth, sky=None):
    """[H, W] distances -> 0-1, near = 1, sky = 0. By 1 / distance, as Depth
    Anything V2 gives it: near things keep their shape. Core's DA3Render goes by
    the distance itself, which with a far background makes all near things white."""
    near = 1.0 / np.maximum(depth, 1e-3)
    ground = np.ones(depth.shape, dtype=bool) if sky is None else sky < 0.3
    if not ground.any():
        ground[:] = True
    low, high = np.quantile(near[ground], (0.01, 0.99))
    return np.where(ground, ((near - low) / max(high - low, 1e-6)).clip(0, 1), 0)


def depth_map(image, brightness):
    """[B, H, W, 3] CPU image -> depth map of the same shape. brightness lifts
    (> 1) or lowers the middle tones, black and white stay."""
    def make():
        model = comfy.sd.load_diffusion_model(_file("depth"))
        geometry = _core("DA3Inference").execute(model, image, DEPTH_RESOLUTION, "upper_bound_resize", {"mode": "mono"}).result[0]
        sky = geometry.get("sky")
        return torch.from_numpy(np.stack([
            near_white(d.float().numpy(), None if sky is None else sky[i].float().numpy()) for i, d in enumerate(geometry["depth"])
        ]).astype(np.float32))

    gray = _remembered("depth", image, make) ** (1.0 / brightness)
    return gray[..., None].repeat(1, 1, 1, 3)


def line_map(image, kind):
    """[B, H, W, 3] CPU image -> lines of the same shape; kind: realistic, anime, hed."""
    def make():
        model = LINE_MODELS[kind]()
        model.load_state_dict(comfy.utils.load_torch_file(_file(kind), safe_load=True))
        device = mm.get_torch_device()
        mm.free_memory(LINES_VRAM, device)
        model.float().eval().to(device)
        with torch.inference_mode():
            return torch.from_numpy(np.stack([model.lines(one[None].movedim(-1, 1).to(device)) for one in image]).astype(np.float32) / 255.0)

    return _remembered(kind, image, make)[..., None].repeat(1, 1, 1, 3)


def _keypoints(image):
    """OpenPose keypoints, one frame per image. RT-DETR finds the people; where
    it finds none (drawn or animal characters), the whole image counts as one."""
    detect, extract = _core("RTDETR_detect"), _core("SDPoseKeypointExtractor")
    boxes = detect.execute(comfy.sd.load_diffusion_model(_file("people")), image, PERSON_THRESHOLD, "person", 20).result[0]
    logging.info("%s people found: %s", TAG, [len(b) for b in boxes])
    model, _clip, vae = comfy.sd.load_checkpoint_guess_config(_file("pose"), output_vae=True, output_clip=False)[:3]
    return extract.execute(model, vae, image, 16, boxes).result[0]


def pose_map(image, hands, face):
    """[B, H, W, 3] CPU image -> OpenPose picture of the same shape."""
    draw = _core("SDPoseDrawKeypoints")
    frames = _remembered("pose", image, lambda: _keypoints(image))
    longest = max(image.shape[1:3])
    # Thicker limbs on large images: what the xinsir ControlNets (ProMax) were
    # trained with.
    width = 4 * (1 if longest < 500 else min(2 + longest // 1000, 7))
    return draw.execute(frames, draw_body=True, draw_hands=hands, draw_face=face, draw_feet=False, stick_width=width,
                        face_point_size=3, score_threshold=0.3, draw_head=True).result[0].cpu().float()
