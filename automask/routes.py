"""Server routes of the auto-mask bar (not queue jobs - plan.md decision 7).

GET  /xenoforge-inpaint-canvas/models  -> {"models": [{key, label, available, missing}], "default": key}
                                       (missing = pip package a model needs, or null)
POST /xenoforge-inpaint-canvas/mask    {"image": "<annotated input ref>", "model": key}
                                       -> raw mask PNG (grey = model confidence)
"""

import asyncio
import os
from io import BytesIO

from aiohttp import web

import folder_paths
from server import PromptServer

from . import models

API = "/xenoforge-inpaint-canvas"
TAG = "[XenoForge Inpaint Canvas]"

routes = PromptServer.instance.routes


@routes.get(f"{API}/models")
async def get_models(_request):
    out = []
    for k, m in models.MODELS.items():
        missing = models.missing_package(k)
        out.append({"key": k, "label": m["label"], "available": missing is None, "missing": missing})
    return web.json_response({"models": out, "default": models.DEFAULT_MODEL})


def _error(status, message):
    return web.json_response({"error": message}, status=status)


@routes.post(f"{API}/mask")
async def post_mask(request):
    try:
        body = await request.json()
    except Exception:
        return _error(400, "body is not JSON")

    key = body.get("model")
    ref = body.get("image")
    if key not in models.MODELS:
        return _error(400, f"unknown model: {key}")
    missing = models.missing_package(key)
    if missing:
        return _error(400, f"{models.MODELS[key]['label']} needs the Python package {missing} (not installed)")
    if not isinstance(ref, str) or not ref.strip():
        return _error(400, "no image")

    # Only files in input/ (where the canvas uploads its image).
    name = ref.strip()
    if name.endswith("]") and not name.endswith("[input]"):
        return _error(400, "image must be in input/")
    path = folder_paths.get_annotated_filepath(name)
    input_dir = os.path.abspath(folder_paths.get_input_directory())
    if not path or os.path.commonpath([input_dir, os.path.abspath(path)]) != input_dir or not os.path.isfile(path):
        return _error(404, f"image not found: {ref}")

    from . import segment  # heavy imports on first use

    try:
        mask, cached = await asyncio.to_thread(segment.raw_mask, path, key)
    except Exception as e:
        import logging

        logging.exception(f"{TAG} auto-mask failed ({key})")
        return _error(500, f"{type(e).__name__}: {e}")

    buf = BytesIO()
    mask.save(buf, format="PNG")
    return web.Response(body=buf.getvalue(), content_type="image/png", headers={"X-Mask-Cached": "1" if cached else "0"})
