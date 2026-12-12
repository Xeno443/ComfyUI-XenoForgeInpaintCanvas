"""Server routes for XenoForge Save Image's "Save" and "Open folder" buttons.

POST /xenoforge-save/keep  {"filename", "subfolder", "folder": "images"}
  -> copies the file into output/<folder>/ (Forge's Save button: "this one
     is finished"); any client, output folder only.

POST /xenoforge-save/open-folder  {"filename": "00012-123.png", "subfolder": "img2img-images/2026-12-12"}
  -> opens the file manager on that folder with the file selected (Windows
     Explorer, macOS Finder; Linux: the folder only).

Only for a browser on the same computer as ComfyUI (the window opens where
ComfyUI runs), and only for files inside ComfyUI's output folder: the path is
built here from the output folder and checked to stay inside it.
"""

import logging
import os
import shutil
import subprocess
import sys

from aiohttp import web

import folder_paths
from server import PromptServer

from .save_node import _inside

TAG = "[XenoForge Save Image]"
LOCAL = {"127.0.0.1", "::1", "localhost"}


def _same_computer(request):
    """The browser runs where ComfyUI runs: a loopback address, or the
    client's address is the server's own address of this connection (the PC
    opened ComfyUI by its network address, e.g. 192.168.x.x)."""
    if request.remote in LOCAL:
        return True
    sock = request.transport.get_extra_info("sockname") if request.transport else None
    return bool(sock) and request.remote == sock[0]


def _output_file(subfolder, filename):
    out = os.path.abspath(folder_paths.get_output_directory())
    path = os.path.abspath(os.path.join(out, subfolder or "", filename or ""))
    if not _inside(out, path) or not os.path.isfile(path):
        return None
    return path


def _reveal(path):
    if sys.platform == "win32":
        # One string: Explorer parses /select,"path" itself (spaces in the path).
        subprocess.Popen(f'explorer /select,"{path}"')
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", path])
    else:
        subprocess.Popen(["xdg-open", os.path.dirname(path)])


@PromptServer.instance.routes.post("/xenoforge-save/keep")
async def post_keep(request):
    """Save button (as Forge's): copy the shown file into output/<folder>/
    ("this one is finished"), keeping its name and metadata; a name already
    taken there gets -1, -2, ... -> {"saved": "images/00012-123.png"}."""
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "expected {filename, subfolder, folder}"}, status=400)
    src = _output_file(str(body.get("subfolder") or ""), str(body.get("filename") or ""))
    if src is None:
        return web.json_response({"error": "file not found in the output folder"}, status=404)
    out = os.path.abspath(folder_paths.get_output_directory())
    sub = str(body.get("folder") or "images").strip().replace("\\", "/").strip("/")
    target_dir = os.path.abspath(os.path.join(out, sub))
    if not _inside(out, target_dir):
        return web.json_response({"error": "the Save folder must be inside the output folder"}, status=400)
    os.makedirs(target_dir, exist_ok=True)
    stem, ext = os.path.splitext(os.path.basename(src))
    name, n = f"{stem}{ext}", 0
    while os.path.exists(os.path.join(target_dir, name)):
        n += 1
        name = f"{stem}-{n}{ext}"
    try:
        shutil.copy2(src, os.path.join(target_dir, name))
    except OSError as e:
        logging.warning("%s Save: could not copy %s: %s", TAG, src, e)
        return web.json_response({"error": str(e)}, status=500)
    return web.json_response({"saved": os.path.relpath(os.path.join(target_dir, name), out).replace("\\", "/")})


@PromptServer.instance.routes.post("/xenoforge-save/open-folder")
async def post_open_folder(request):
    if not _same_computer(request):
        return web.json_response({"error": "only possible when ComfyUI runs on this computer"}, status=403)
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "expected {filename, subfolder}"}, status=400)
    path = _output_file(str(body.get("subfolder") or ""), str(body.get("filename") or ""))
    if path is None:
        return web.json_response({"error": "file not found in the output folder"}, status=404)
    try:
        _reveal(path)
    except OSError as e:
        logging.warning("%s could not open the folder: %s", TAG, e)
        return web.json_response({"error": str(e)}, status=500)
    return web.json_response({"ok": True})
