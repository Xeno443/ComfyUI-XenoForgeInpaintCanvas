"""Server route for "Clean up canvas files" (Settings > XenoForge Inpaint Canvas).

POST /xenoforge-inpaint-canvas/cleanup
     {"days": N, "keep": ["image-123.png", ...], "dry_run": true|false}
  -> {"count": files, "bytes": total size, "deleted": files actually deleted}

Only the canvas' own uploads are touched: files named image-<digits>.png /
mask-<digits>.png (also ComfyUI's "name (1).png" duplicates) directly in
input/xenoforge-inpaint-canvas/, last modified more than N days ago, and not
named in "keep" (the frontend sends the files the open workflows use). The
client sends only plain file names, compared against the folder listing;
every path is built here, so nothing outside that folder can be reached.
ComfyUI itself never cleans input/ - this is the pack's own maintenance.
"""

import logging
import os
import re
import time

from aiohttp import web

import folder_paths
from server import PromptServer

API = "/xenoforge-inpaint-canvas"
SUBFOLDER = "xenoforge-inpaint-canvas"  # = SUBFOLDER in js/forge_inpaint_canvas.js
OWN_FILE = re.compile(r"^(image|mask)-\d+( \(\d+\))?\.png$")
TAG = "[XenoForge Inpaint Canvas]"


def candidates(days, keep):
    """[(path, size)] of own files older than days and not in keep."""
    folder = os.path.join(folder_paths.get_input_directory(), SUBFOLDER)
    if not os.path.isdir(folder):
        return []
    limit = time.time() - days * 86400
    out = []
    with os.scandir(folder) as it:
        for e in it:
            if not OWN_FILE.match(e.name) or e.name in keep:
                continue
            if not e.is_file(follow_symlinks=False):
                continue
            st = e.stat(follow_symlinks=False)
            if st.st_mtime < limit:
                out.append((e.path, st.st_size))
    return out


@PromptServer.instance.routes.post(f"{API}/cleanup")
async def post_cleanup(request):
    try:
        body = await request.json()
        days = float(body.get("days"))
        keep = {str(k) for k in body.get("keep") or [] if isinstance(k, str)}
        dry_run = bool(body.get("dry_run", True))
    except Exception:
        return web.json_response({"error": "expected {days, keep, dry_run}"}, status=400)
    if not days >= 1:
        return web.json_response({"error": "days must be at least 1"}, status=400)

    files = candidates(days, keep)
    deleted = 0
    if not dry_run:
        for path, _size in files:
            try:
                os.remove(path)
                deleted += 1
            except OSError as e:
                logging.warning(f"{TAG} cleanup: could not delete {path}: {e}")
        logging.info(f"{TAG} cleanup: deleted {deleted} of {len(files)} canvas files older than {days:g} days")
    return web.json_response({"count": len(files), "bytes": sum(s for _p, s in files), "deleted": deleted})
