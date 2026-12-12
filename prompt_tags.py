"""Tag lists for XenoForge Prompt's autocomplete.

GET /xenoforge-prompt/tag-files
  -> {"files": ["pack/DBRE6_combi_tags_2024_12_01.csv", "user/my_tags.csv", ...]}
GET /xenoforge-prompt/tag-file?file=pack/<name>.csv  (or user/<name>.csv)
  -> the CSV as text (tagcomplete format: name,type,count,"aliases")

Two folders: the pack's own tags/ (shipped lists, replaced by pack updates)
and the user's ComfyUI/user/xenoforge_tags/ (own lists, kept across pack
updates; created on first listing so it is easy to find). The client sends
"pack/" or "user/" plus a plain file name, which is compared against the
folder listing - every path is built here, nothing outside the two folders
can be reached.
"""

import os

from aiohttp import web

import folder_paths
from server import PromptServer

API = "/xenoforge-prompt"
PACK_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tags")
USER_SUBFOLDER = "xenoforge_tags"


def _user_dir(create=False):
    path = os.path.join(folder_paths.get_user_directory(), USER_SUBFOLDER)
    if create:
        os.makedirs(path, exist_ok=True)
    return path


def _csv_files(folder):
    if not os.path.isdir(folder):
        return []
    with os.scandir(folder) as it:
        return sorted(e.name for e in it if e.is_file() and e.name.lower().endswith(".csv"))


def _folders(create=False):
    return {"pack": PACK_DIR, "user": _user_dir(create)}


@PromptServer.instance.routes.get(f"{API}/tag-files")
async def get_tag_files(request):
    files = []
    for source, folder in _folders(create=True).items():
        files += [f"{source}/{name}" for name in _csv_files(folder)]
    return web.json_response({"files": files})


@PromptServer.instance.routes.get(f"{API}/tag-file")
async def get_tag_file(request):
    ref = request.query.get("file", "")
    source, _, name = ref.partition("/")
    folder = _folders().get(source)
    if not folder or name not in _csv_files(folder):
        return web.json_response({"error": f"no such tag file: {ref}"}, status=404)
    return web.FileResponse(os.path.join(folder, name), headers={"Content-Type": "text/csv; charset=utf-8"})
