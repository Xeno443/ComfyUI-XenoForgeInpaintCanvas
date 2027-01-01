// XenoForge Save Image, frontend:
// - the "Calculate model hashes" setting, sent to the node's hidden
//   `calculate_hash` input at queue time (as the canvas' hidden setting
//   inputs). Off = only hashes already cached are written.
// - a bar in the style of Inpaint Result's bottom bar (same classes, icons,
//   theme variables): the shown file's name and size, Save, Copy, Open
//   folder (save_routes.py). A DOM widget, moved below ComfyUI's own image
//   preview, which stays as it is (queue / assets lists keep working).
// The send button comes from forge_inpaint_canvas.js (SEND_BUTTON_NODES).
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { el, iconButton } from "./forge_inpaint_canvas.js";

const NODE_CLASS = "XenoForgeSaveImage";
const WIDGET_TYPE = "XENOFORGE_SAVE_BAR";
const SETTING_HASH = "XenoForgeSaveImage.CalculateModelHash";
const SETTING_KEEP_FOLDER = "XenoForgeSaveImage.SaveButtonFolder";
const SETTING_DATE_FOLDER = "XenoForgeSaveImage.DateFolder";
const SETTING_NAME_STYLE = "XenoForgeSaveImage.FileName";
const SETTING_FORGE_META = "XenoForgeSaveImage.ForgeMetadata";
const SETTING_DISABLED_BLOCKS = "XenoForgeSaveImage.DisabledBlocks";
const NAME_STYLES = [
    { value: "number-seed", text: "00012-1234567890.png (Forge)" },
    { value: "number", text: "00012.png" },
    { value: "number-seed-model", text: "00012-1234567890-model.png" },
    { value: "comfyui", text: "ComfyUI_00012_.png (ComfyUI)" },
];

// Hidden inputs filled from the settings at queue time.
const HIDDEN_FROM_SETTINGS = {
    calculate_hash: () => getSetting(SETTING_HASH, true) !== false,
    date_folder: () => getSetting(SETTING_DATE_FOLDER, true) !== false,
    name_style: () => {
        const v = getSetting(SETTING_NAME_STYLE, "number-seed");
        return NAME_STYLES.some((s) => s.value === v) ? v : "number-seed";
    },
    forge_metadata: () => getSetting(SETTING_FORGE_META, true) !== false,
    disabled_blocks: () => getSetting(SETTING_DISABLED_BLOCKS, true) !== false,
};

function getSetting(id, fallback) {
    const v = app.extensionManager?.setting?.get(id);
    return v === undefined || v === null ? fallback : v;
}
const BAR_HEIGHT = 40;
const BAR_MARGIN = 4; // the frontend's default for DOM widgets is 10

app.registerExtension({
    name: "XenoForgeInpaintCanvas.SaveImage",

    settings: [
        {
            id: SETTING_DATE_FOLDER,
            category: ["XenoForge", "Save Image", "Date folder"],
            name: "Date subfolder",
            tooltip: "Adds a folder per day (yyyy-mm-dd) below the node's folder, as Forge. Off: straight into the folder.",
            type: "boolean",
            defaultValue: true,
        },
        {
            id: SETTING_NAME_STYLE,
            category: ["XenoForge", "Save Image", "File name"],
            name: "File name",
            tooltip: "Forge's styles start with a running number (highest in the folder + 1). "
                + "ComfyUI = Save Image's own naming and counter. Without a seed in the workflow, the seed part is left out.",
            type: "combo",
            options: NAME_STYLES,
            defaultValue: "number-seed",
        },
        {
            id: SETTING_FORGE_META,
            category: ["XenoForge", "Save Image", "Forge metadata"],
            name: "Write Forge metadata (parameters)",
            tooltip: "The Forge / A1111 \"parameters\" text (prompts, steps, sampler, seed, model, ...) that Forge's PNG Info and Civitai read. "
                + "ComfyUI's own workflow is saved either way.",
            type: "boolean",
            defaultValue: true,
        },
        {
            id: SETTING_DISABLED_BLOCKS,
            category: ["XenoForge", "Save Image", "Disabled blocks"],
            name: "Disabled prompt blocks in Forge metadata",
            tooltip: "Also writes XenoForge Prompt's switched-off blocks into the Forge metadata, as comments: /* ... */. "
                + "Forge Neo ignores them when generating; other programs and websites may show or use them as part of the prompt. "
                + "Off: only the text that was used.",
            type: "boolean",
            defaultValue: true,
        },
        {
            id: SETTING_HASH,
            category: ["XenoForge", "Save Image", "Model hash"],
            name: "Calculate model hashes",
            tooltip: "Writes Forge's \"Model hash\" (sha256, as Forge Neo; Civitai matches models by it). "
                + "The first save with a model takes longer (the file is read once, 10-30 s for an SDXL checkpoint), "
                + "then the hash is cached in user/xenoforge_hashes.json. Off: no new hashes are calculated, cached ones are still written.",
            type: "boolean",
            defaultValue: true,
        },
        {
            id: SETTING_KEEP_FOLDER,
            category: ["XenoForge", "Save Image", "Save button folder"],
            name: "Save button folder",
            tooltip: "Where the Save button puts the image shown (\"this one is finished\"), inside ComfyUI's output folder. "
                + "Default images (as Forge). The file keeps its name and metadata.",
            type: "text",
            defaultValue: "images",
        },
    ],

    nodeCreated(node) {
        if (node.constructor?.comfyClass !== NODE_CLASS) return;
        for (const [name, value] of Object.entries(HIDDEN_FROM_SETTINGS)) {
            const w = node.widgets?.find((x) => x.name === name);
            if (!w) continue;
            w.hidden = true;
            w.serializeValue = value;
        }
        const bar = new SaveBar(node);
        // The frontend shrinks a DOM element by its margin on each side (and
        // 4 px): the widget's height must include them, or the bar is cut.
        const widgetHeight = BAR_HEIGHT + 4 + 2 * BAR_MARGIN;
        const barWidget = node.addDOMWidget("save_bar", WIDGET_TYPE, bar.root, {
            serialize: false,
            margin: BAR_MARGIN,
            getMinHeight: () => widgetHeight,
            getMaxHeight: () => widgetHeight,
        });
        // The shown image changes with runs and batch clicks: keep the info
        // current while the node is drawn (cheap: text only on change). Also
        // keep the bar below ComfyUI's image preview, a widget the frontend
        // appends after a run.
        const onDrawForeground = node.onDrawForeground;
        node.onDrawForeground = function (...args) {
            keepBelowPreview(this, barWidget);
            bar.refresh();
            return onDrawForeground?.apply(this, args);
        };
        // Which image of a batch is shown: ComfyUI sets node.imageIndex (both
        // renderers; in Nodes 2.0 once the picked image has loaded, where no
        // onDrawForeground runs). A property on this node turns that into a
        // change event for the bar - no polling.
        let imageIndex = node.imageIndex;
        Object.defineProperty(node, "imageIndex", {
            configurable: true,
            enumerable: true,
            get: () => imageIndex,
            set: (v) => {
                imageIndex = v;
                bar.refresh();
            },
        });
        const onExecuted = node.onExecuted;
        node.onExecuted = function (...args) {
            const r = onExecuted?.apply(this, args);
            requestAnimationFrame(() => bar.refresh());
            return r;
        };
    },
});

// ComfyUI's image preview is the widget "$$canvas-image-preview"
// (useNodeCanvasImagePreview), added at the end of the widgets after a run.
// Our bar goes after it, so it sits below the image as in Inpaint Result.
const PREVIEW_WIDGET = "$$canvas-image-preview";
function keepBelowPreview(node, barWidget) {
    const widgets = node.widgets;
    if (!widgets) return;
    const p = widgets.findIndex((w) => w.name === PREVIEW_WIDGET);
    const b = widgets.indexOf(barWidget);
    if (p < 0 || b < 0 || b > p) return;
    widgets.splice(b, 1);
    widgets.push(barWidget);
    node.setDirtyCanvas?.(true, true);
}

function keepFolder() {
    const v = app.extensionManager?.setting?.get(SETTING_KEEP_FOLDER);
    return String(v ?? "images").trim() || "images";
}

function viewUrl(file) {
    const q = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder ?? "", type: file.type ?? "output" });
    return api.apiURL(`/view?${q}`);
}

class SaveBar {
    constructor(node) {
        this.node = node;
        this.shownKey = null;
        this.flashTimer = 0;
        this.name = el("span", { class: "fic-status" });
        this.size = el("span", { class: "fic-box" });
        this.btnCopy = iconButton("copy", "Copy", "Copy the image shown to the clipboard (PNG)");
        this.btnFolder = iconButton("folderOpen", "Open folder",
            "Show the file in Explorer / Finder (only when ComfyUI runs on this computer)");
        this.btnSave = iconButton("save", "Save", "");
        this.btnCopy.addEventListener("click", () => this.copy());
        this.btnFolder.addEventListener("click", () => this.openFolder());
        this.btnSave.addEventListener("click", () => this.keep());
        const barEl = el("div", { class: "fic-bar fic-bottom" }, [
            el("div", { class: "fic-info" }, [this.size, this.name]),
            el("div", { class: "fic-group" }, [this.btnSave, this.btnCopy, this.btnFolder]),
        ]);
        barEl.addEventListener("wheel", (e) => e.stopPropagation());
        this.root = el("div", { class: "fic-root" }, [barEl]);
        // Only the 40 px bar is drawn. Nodes 2.0 stretches a DOM widget's row
        // into a node's spare height; that space stays transparent instead
        // of an empty black block (.fic-root fills its widget otherwise).
        Object.assign(this.root.style, { height: "auto", flex: "none", background: "transparent" });
        this.refresh();
    }

    // The saved file shown in the node (the selected one of a batch).
    file() {
        const images = app.nodeOutputs?.[String(this.node.id)]?.images ?? [];
        if (!images.length) return null;
        return images[Math.min(Math.max(this.node.imageIndex ?? 0, 0), images.length - 1)];
    }

    refresh() {
        if (this.flashTimer) return; // a message is shown
        const file = this.file();
        // Classic: imgs holds every image of the batch; Nodes 2.0: only the
        // one shown.
        const imgs = this.node.imgs ?? [];
        const img = imgs.length === 1 ? imgs[0] : imgs[this.node.imageIndex ?? 0];
        const w = img?.naturalWidth;
        const key = file ? `${file.subfolder}/${file.filename}|${w}` : "";
        if (key === this.shownKey) return;
        this.shownKey = key;
        this.name.textContent = file ? file.filename : "Nothing saved yet";
        this.name.title = file ? `${file.subfolder}/${file.filename}` : "";
        this.size.textContent = w ? `${w}×${img.naturalHeight}` : "";
        this.btnCopy.disabled = !file;
        this.btnFolder.disabled = !file;
        this.btnSave.disabled = !file;
        this.btnSave.title = `Save the image shown into output/${keepFolder()}/ - "this one is finished" (as Forge's Save button; folder in the settings)`;
    }

    flash(text, error) {
        clearTimeout(this.flashTimer);
        this.name.textContent = text;
        this.name.style.color = error ? "#f66" : "";
        this.flashTimer = setTimeout(() => {
            this.flashTimer = 0;
            this.name.style.color = "";
            this.shownKey = null;
            this.refresh();
        }, 3000);
    }

    // The saved PNG itself to the clipboard. The blob goes in as a promise so
    // write() runs within the click (browsers allow clipboard writes only
    // during a user action).
    copy() {
        const file = this.file();
        if (!file) return;
        if (!window.ClipboardItem || !navigator.clipboard?.write) {
            return this.flash("Copy needs the browser clipboard (page on localhost or https)", true);
        }
        const png = fetch(viewUrl(file)).then((r) => {
            if (!r.ok) throw new Error(`${r.status}`);
            return r.blob();
        }).then((b) => (b.type === "image/png" ? b : new Blob([b], { type: "image/png" })));
        navigator.clipboard.write([new ClipboardItem({ "image/png": png })])
            .then(() => this.flash("Image copied"))
            .catch((err) => this.flash(`Copy failed: ${err?.message || err}`, true));
    }

    // Save button: copy the shown file into the Save folder (server side).
    async keep() {
        const file = this.file();
        if (!file) return;
        try {
            const r = await api.fetchApi("/xenoforge-save/keep", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ filename: file.filename, subfolder: file.subfolder, folder: keepFolder() }),
            });
            const data = await r.json().catch(() => ({}));
            if (r.ok) this.flash(`Saved to ${data.saved}`);
            else this.flash(data.error || `Could not save (${r.status})`, true);
        } catch (e) {
            this.flash(`Could not save: ${e}`, true);
        }
    }

    async openFolder() {
        const file = this.file();
        if (!file) return;
        try {
            const r = await api.fetchApi("/xenoforge-save/open-folder", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ filename: file.filename, subfolder: file.subfolder }),
            });
            if (!r.ok) this.flash((await r.json().catch(() => ({}))).error || `Could not open the folder (${r.status})`, true);
        } catch (e) {
            this.flash(`Could not open the folder: ${e}`, true);
        }
    }
}
