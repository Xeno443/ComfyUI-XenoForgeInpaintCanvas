"""Segmentation models offered in the auto-mask bar, and their weights.

Weights live in Comfy model folders (plan.md 3.5), registered with
folder_paths so extra_model_paths.yaml works:
  models/inspyrenet/          InSPyReNet (transparent-background checkpoints)
  models/background_removal/  core BiRefNet (core's own folder: core's "Load
                              Background Removal Model" uses the same file)
  models/BiRefNet/<repo>/     BiRefNet-V2 (config.json, model.safetensors,
                              LICENSE-DINOv3.md; folder name used by several
                              BiRefNet packs)
Missing weights are downloaded on first use.
"""

import hashlib
import logging
import os
import urllib.request

import folder_paths

TAG = "[XenoForge Inpaint Canvas]"

# Same files, URLs and checksums as transparent-background 1.3.4's config.yaml.
_TB_RELEASE = "https://github.com/plemeri/transparent-background/releases/download/1.2.12"

MODELS = {
    "inspyrenet-base": {
        "label": "InSPyReNet base", "kind": "inspyrenet", "mode": "base", "folder": "inspyrenet",
        "requires": "transparent_background",
        "file": "ckpt_base.pth", "url": f"{_TB_RELEASE}/ckpt_base.pth", "md5": "d692e3dd5fa1b9658949d452bebf1cda",
    },
    "inspyrenet-fast": {
        "label": "InSPyReNet fast", "kind": "inspyrenet", "mode": "fast", "folder": "inspyrenet",
        "requires": "transparent_background",
        "file": "ckpt_fast.pth", "url": f"{_TB_RELEASE}/ckpt_fast.pth", "md5": "9efdbfbcc49b79ef0f7891c83d2fd52f",
    },
    # ComfyUI core's BiRefNet (Swin-L), file and folder as in the Comfy docs
    # (docs.comfy.org/tutorials/utility/remove-background-birefnet).
    "birefnet-core": {
        "label": "BiRefNet (ComfyUI core)", "kind": "core-birefnet", "folder": "background_removal", "core_folder": True,
        "file": "birefnet.safetensors",
        "url": "https://huggingface.co/Comfy-Org/BiRefNet/resolve/main/background_removal/birefnet.safetensors",
        "sha256": "9ab37426bf4de0567af6b5d21b16151357149139362e6e8992021b8ce356a154",
    },
    # BiRefNet-V2 (DINOv3 backbone extracted from timm, see birefnet_v2/).
    "birefnet-v2": {
        "label": "BiRefNet-V2 DIS5K", "kind": "birefnet-v2", "folder": "BiRefNet",
        "repo": "ZhengPeng7/BiRefNet-V2-DIS5K", "size": "0.6 GB",
    },
    "birefnet-v2-lite": {
        "label": "BiRefNet-V2 lite", "kind": "birefnet-v2", "folder": "BiRefNet",
        "repo": "ZhengPeng7/BiRefNet-V2_lite-DIS5K", "size": "0.07 GB",
    },
    "birefnet-v2-hrsod": {
        "label": "BiRefNet-V2 HRSOD", "kind": "birefnet-v2", "folder": "BiRefNet",
        "repo": "ZhengPeng7/BiRefNet-V2-HRSOD", "size": "0.6 GB",
    },
}

# Files of a BiRefNet-V2 model folder (the license comes with the weights).
BIREFNET_V2_FILES = ("config.json", "model.safetensors", "LICENSE-DINOv3.md")

DEFAULT_MODEL = "inspyrenet-base"

# Optional Python packages (InSPyReNet needs transparent-background, which is
# not a requirement of this pack - plan.md M5): module -> pip package name.
OPTIONAL_PACKAGES = {"transparent_background": "transparent-background"}


def missing_package(key):
    """pip name of the package a model needs but that is not installed, or None."""
    import importlib.util

    module = MODELS[key].get("requires")
    if module and importlib.util.find_spec(module) is None:
        return OPTIONAL_PACKAGES.get(module, module)
    return None


def _register_folder(name):
    """models/<name> as the default path of folder type <name>. Keeps paths
    from extra_model_paths.yaml (which registers unknown names without file
    extensions - fill those in)."""
    folder_paths.add_model_folder_path(name, os.path.join(folder_paths.models_dir, name), is_default=True)
    paths, exts = folder_paths.folder_names_and_paths[name]
    if not exts:
        folder_paths.folder_names_and_paths[name] = (paths, set(folder_paths.supported_pt_extensions))


for _name in sorted({m["folder"] for m in MODELS.values() if not m.get("core_folder")}):
    _register_folder(_name)


def _repo_dir_path(m):
    """BiRefNet-V2: folder models/BiRefNet/<repo name>/ with all its files;
    downloaded from Hugging Face on first use (local_dir, no HF cache)."""
    sub = m["repo"].split("/")[1]
    for base in folder_paths.get_folder_paths(m["folder"]):
        d = os.path.join(base, sub)
        if all(os.path.isfile(os.path.join(d, f)) for f in BIREFNET_V2_FILES):
            return d

    from huggingface_hub import snapshot_download

    d = os.path.join(folder_paths.get_folder_paths(m["folder"])[0], sub)
    logging.info(f"{TAG} downloading {m['repo']} -> {d}")
    snapshot_download(m["repo"], allow_patterns=list(BIREFNET_V2_FILES), local_dir=d)
    logging.info(f"{TAG} saved {d}")
    return d


def download(label, url, dest, algo, expected, progress=None):
    """Downloads url to dest (blocking), checks it and returns dest.
    progress(bytes done, bytes in total or 0) may raise to cancel."""
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    part = dest + ".part"
    logging.info(f"{TAG} downloading {label}: {url} -> {dest}")
    digest = hashlib.new(algo)
    try:
        with urllib.request.urlopen(url, timeout=60) as res, open(part, "wb") as f:
            done, total = 0, int(res.headers.get("Content-Length") or 0)
            while chunk := res.read(1 << 20):
                digest.update(chunk)
                f.write(chunk)
                done += len(chunk)
                if progress:
                    progress(done, total)
        if expected and digest.hexdigest() != expected:
            raise RuntimeError(f"checksum mismatch for {os.path.basename(dest)} (download corrupted?)")
        os.replace(part, dest)
    finally:
        if os.path.exists(part):
            os.remove(part)
    logging.info(f"{TAG} saved {dest}")
    return dest


def weights_path(key):
    """Path of a model's weights file (BiRefNet-V2: its folder); downloads it
    on first use (blocking)."""
    m = MODELS[key]
    if m["kind"] == "birefnet-v2":
        return _repo_dir_path(m)
    path = folder_paths.get_full_path(m["folder"], m["file"])
    if path:
        return path

    dest = os.path.join(folder_paths.get_folder_paths(m["folder"])[0], m["file"])
    algo, expected = ("sha256", m["sha256"]) if m.get("sha256") else ("md5", m.get("md5"))
    return download(f"{m['label']} weights", m["url"], dest, algo, expected)
