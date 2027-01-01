// XenoForge Inpaint Canvas (Auto-Mask) - the canvas plus auto-mask controls
// (native widget rows below the panel: model, grow, threshold, two buttons).
//
// Everything else (brush, fill, zoom, undo, send-to, settings, outputs) is
// inherited from CanvasEditor in forge_inpaint_canvas.js. The bar is ported
// from ForgeNeo-inpaintAutoMask (MIT):
//   - "Mask character" / "Mask background" run the selected model on the
//     server (POST /xenoforge-inpaint-canvas/mask, raw soft mask, cached per
//     image + model) and replace the mask with the result as one undo step.
//   - Grow / threshold re-process the cached raw mask in the browser (binary).
//     While the auto-mask step is still the current undo step it is edited in
//     place; after strokes, a fill or an undo a change adds a new step.
// Model / grow / threshold are kept in the node's properties (saved with the
// workflow).

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { CanvasEditor, registerEditorClass, addUiWidget, addUiIntSlider } from "./forge_inpaint_canvas.js";

const NODE_CLASS = "XenoForgeInpaintCanvasAutoMask";
const API = "/xenoforge-inpaint-canvas";
const PROP_MODEL = "automask_model";
const PROP_GROW = "automask_grow";
const PROP_THRESHOLD = "automask_threshold";

// Settings: which models the dropdown shows, and the preselected one (as the
// Forge extension). Keys / labels mirror automask/models.py (the settings
// dialog needs them at registration time); models the server lists but this
// table lacks are always shown.
const MODEL_SETTINGS = [
    { key: "inspyrenet-base", label: "InSPyReNet base", visible: true },
    { key: "inspyrenet-fast", label: "InSPyReNet fast", visible: false },
    { key: "birefnet-core", label: "BiRefNet (ComfyUI core)", visible: false },
    { key: "birefnet-v2", label: "BiRefNet-V2 DIS5K", visible: true },
    { key: "birefnet-v2-lite", label: "BiRefNet-V2 lite", visible: false },
    { key: "birefnet-v2-hrsod", label: "BiRefNet-V2 HRSOD", visible: false },
];
const SETTING_DEFAULT_MODEL = "XenoForgeInpaintCanvas.AutoMaskDefaultModel";
const settingVisible = (key) => `XenoForgeInpaintCanvas.AutoMaskShow.${key}`;
// Live views with a model list (here and remove_background_node.js: `node`,
// fillModelList()), for settings changes.
const amEditors = new Set();

function getSetting(id, fallback) {
    const v = app.extensionManager?.setting?.get(id);
    return v === undefined || v === null ? fallback : v;
}

function refreshModelLists() {
    for (const ed of amEditors) {
        if (!ed.node.graph) amEditors.delete(ed);
        else ed.fillModelList();
    }
}

let modelInfo = null; // shared promise: { models: [{key, label}], default }

function getModels() {
    if (!modelInfo) {
        modelInfo = api.fetchApi(`${API}/models`).then(async (res) => {
            if (!res.ok) throw new Error(`model list: HTTP ${res.status}`);
            return res.json();
        });
        modelInfo.catch(() => { modelInfo = null; }); // retry next time
    }
    return modelInfo;
}

// Usable models shown per the settings, plus the node's saved model even
// if hidden (a workflow keeps working); none enabled -> all usable.
// Models whose Python package is missing are never listed.
function shownModels(info, saved) {
    const known = new Map(MODEL_SETTINGS.map((m) => [m.key, m]));
    const usable = info.models.filter((m) => m.available !== false);
    let shown = usable.filter((m) => !known.has(m.key) || getSetting(settingVisible(m.key), known.get(m.key).visible));
    if (!shown.length) shown = usable;
    const savedModel = usable.find((m) => m.key === saved);
    if (savedModel && !shown.includes(savedModel)) shown = [...shown, savedModel];
    return shown;
}

// The node's saved model, else the default-model setting, else the first shown.
function chosenModel(info, shownKeys, saved) {
    const preferred = getSetting(SETTING_DEFAULT_MODEL, info.default);
    const key = shownKeys.includes(saved) ? saved
        : shownKeys.includes(preferred) ? preferred
        : shownKeys[0];
    return info.models.find((m) => m.key === key);
}

export { amEditors, getModels, shownModels, chosenModel };

// ---------- mask processing on Uint8Array (0-255, w*h) ----------

// Van Herk / Gil-Werman running max / min along rows or columns, O(n) for any radius.
function runFilter1D(src, dst, w, h, r, horizontal, isMax) {
    const len = horizontal ? w : h;
    const lines = horizontal ? h : w;
    const step = horizontal ? 1 : w;
    const k = 2 * r + 1;
    const padded = len + 2 * r;
    const line = new Uint8Array(padded);
    const g = new Uint8Array(padded);
    const hh = new Uint8Array(padded);
    const pad = isMax ? 0 : 255;
    const pick = isMax ? (a, b) => (a > b ? a : b) : (a, b) => (a < b ? a : b);

    for (let l = 0; l < lines; l++) {
        const base = horizontal ? l * w : l;
        line.fill(pad);
        for (let i = 0; i < len; i++) line[i + r] = src[base + i * step];
        for (let i = 0; i < padded; i++) g[i] = i % k === 0 ? line[i] : pick(g[i - 1], line[i]);
        for (let i = padded - 1; i >= 0; i--) hh[i] = (i % k === k - 1 || i === padded - 1) ? line[i] : pick(hh[i + 1], line[i]);
        for (let i = 0; i < len; i++) dst[base + i * step] = pick(hh[i], g[i + 2 * r]); // window [i, i + 2r]
    }
}

function morph(mask, w, h, r, isMax) {
    if (r <= 0) return mask;
    const tmp = new Uint8Array(w * h);
    const out = new Uint8Array(w * h);
    runFilter1D(mask, tmp, w, h, r, true, isMax);
    runFilter1D(tmp, out, w, h, r, false, isMax);
    return out;
}

// Binary result (the node's `hard_mask` output is binary anyway; `soft_mask` then
// equals it for auto-masked areas).
function processMask(raw, w, h, p) {
    const n = w * h;
    let m = new Uint8Array(n);
    const t = p.threshold;
    for (let i = 0; i < n; i++) {
        const v = p.invert ? 255 - raw[i] : raw[i];
        m[i] = v >= t ? 255 : 0;
    }
    if (p.grow > 0) m = morph(m, w, h, p.grow, true);
    else if (p.grow < 0) m = morph(m, w, h, -p.grow, false);
    return m;
}

// ---------- editor ----------

const GROW = { min: -32, max: 32, default: 0 };
const THRESHOLD = { min: 1, max: 254, default: 128 };
const clamp = (v, r) => Math.max(r.min, Math.min(r.max, Math.round(v)));

class AutoMaskEditor extends CanvasEditor {
    get minNodeSize() { return [480, 720]; }

    buildDom() {
        super.buildDom();
        // State lives here: buildDom runs inside the base constructor, before
        // subclass field initializers would.
        this.raw = null; // { imageRef, model, w, h, data }
        this.invert = false;
        this.autoEntry = null; // history entry of the current auto-mask step
        this.pending = 0;
        this.busy = false;
        this.labelToKey = new Map(); // model combo shows labels
        this.loadModels();
    }

    // Native rows below the panel: model, grow, threshold, the two actions.
    // UI only (values in node properties), see addUiWidget.
    addWidgetsAfter(node) {
        this.modelWidget = addUiWidget(node, "combo", "model", "", (v) => {
            const key = this.labelToKey.get(v);
            if (key) this.setProp(PROP_MODEL, key);
        }, { values: [] });
        this.modelWidget.tooltip = "Segmentation model (which ones are listed: Settings > XenoForge)";
        this.growWidget = addUiIntSlider(node, "grow", GROW.default, GROW.min, GROW.max, (v) => {
            this.setProp(PROP_GROW, v);
            this.scheduleApply();
        });
        this.growWidget.tooltip = "Grow (+) or shrink (-) the masked area in pixels";
        this.thresholdWidget = addUiIntSlider(node, "threshold", THRESHOLD.default, THRESHOLD.min, THRESHOLD.max, (v) => {
            this.setProp(PROP_THRESHOLD, v);
            this.scheduleApply();
        });
        this.thresholdWidget.tooltip = "Model confidence needed to count as subject: higher drops faint areas";
        this.charWidget = addUiWidget(node, "button", "\u{1F464}︎ Mask character", null, () => this.run(false));
        this.charWidget.tooltip = "Mask the main subject (replaces the mask, undoable)";
        this.bgWidget = addUiWidget(node, "button", "\u{1F5BC}️ Mask background", null, () => this.run(true));
        this.bgWidget.tooltip = "Mask everything except the main subject (replaces the mask, undoable)";
    }

    modelKey() {
        return this.labelToKey.get(this.modelWidget?.value) || "";
    }

    setProp(name, value) {
        this.node.properties = this.node.properties || {};
        this.node.properties[name] = value;
    }

    getProp(name) {
        return this.node.properties?.[name];
    }

    // Workflow loaded: base restores image + mask; then the bar's settings.
    async restore() {
        await super.restore();
        const g = Number(this.getProp(PROP_GROW));
        const t = Number(this.getProp(PROP_THRESHOLD));
        if (Number.isFinite(g) && this.growWidget) this.growWidget.value = clamp(g, GROW);
        if (Number.isFinite(t) && this.thresholdWidget) this.thresholdWidget.value = clamp(t, THRESHOLD);
        this.applyModelChoice();
        this.node.setDirtyCanvas?.(true, true);
    }

    async loadModels() {
        amEditors.add(this);
        try {
            this.models = await getModels();
            this.fillModelList();
        } catch (err) {
            this.setAmStatus(`model list failed: ${err.message}`, true);
        }
    }

    fillModelList() {
        if (!this.models) return;
        const saved = this.getProp(PROP_MODEL);
        const shown = shownModels(this.models, saved);
        const savedMissing = this.models.models.find((m) => m.key === saved && m.available === false);
        if (savedMissing) {
            this.setAmStatus(`${savedMissing.label} needs the Python package ${savedMissing.missing} - using another model`);
        }
        if (!this.modelWidget) return;
        this.labelToKey = new Map(shown.map((m) => [m.label, m.key]));
        this.shownKeys = shown.map((m) => m.key);
        this.modelWidget.options.values = shown.map((m) => m.label);
        this.applyModelChoice();
    }

    applyModelChoice() {
        if (!this.models || !this.shownKeys || !this.modelWidget) return;
        const model = chosenModel(this.models, this.shownKeys, this.getProp(PROP_MODEL));
        this.modelWidget.value = model ? model.label : "";
        this.node.setDirtyCanvas?.(true, true);
    }

    setAmStatus(text, error, busy) {
        this.setStatus(text, error, busy);
    }

    setBusy(busy) {
        this.busy = busy;
        for (const w of [this.charWidget, this.bgWidget, this.modelWidget]) if (w) w.disabled = busy;
        this.node.setDirtyCanvas?.(true, true);
    }

    params() {
        return {
            invert: this.invert,
            threshold: Number(this.thresholdWidget?.value ?? THRESHOLD.default),
            grow: Number(this.growWidget?.value ?? GROW.default),
        };
    }

    rawValid() {
        const r = this.raw;
        return !!r && r.imageRef === this.imageRef && r.w === this.mask.width && r.h === this.mask.height;
    }

    async fetchRaw(imageRef, model) {
        const res = await api.fetchApi(`${API}/mask`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ image: imageRef, model }),
        });
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.error || `HTTP ${res.status}`);
        }
        const bitmap = await createImageBitmap(await res.blob());
        const c = document.createElement("canvas");
        c.width = bitmap.width;
        c.height = bitmap.height;
        const ctx = c.getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        const px = ctx.getImageData(0, 0, c.width, c.height).data;
        const data = new Uint8Array(c.width * c.height);
        for (let i = 0, j = 0; i < data.length; i++, j += 4) data[i] = px[j];
        return { w: c.width, h: c.height, data };
    }

    async run(invert) {
        if (this.busy) return;
        if (!this.hasImage()) {
            this.setAmStatus("load an image first", true);
            return;
        }
        const model = this.modelKey();
        if (!model) {
            this.setAmStatus("no model available", true);
            return;
        }
        this.invert = invert;
        this.setBusy(true);
        try {
            if (this.imageUpload) await this.imageUpload.catch(() => {});
            const imageRef = this.imageRef;
            if (!imageRef) throw new Error("the image is not uploaded (see the status above)");
            if (!(this.rawValid() && this.raw.model === model)) {
                // Short, yellow; the details are in the hover text.
                this.setAmStatus("Processing ...", false, true);
                this.status.title = "Running the model. First use downloads it (see the ComfyUI console); waits while a prompt runs.";
                const r = await this.fetchRaw(imageRef, model);
                if (this.imageRef !== imageRef) throw new Error("image changed while the model ran");
                if (r.w !== this.mask.width || r.h !== this.mask.height) {
                    throw new Error(`mask size ${r.w}x${r.h} does not match the image ${this.mask.width}x${this.mask.height}`);
                }
                this.raw = { imageRef, model, ...r };
            }
            this.apply(true);
            this.setAmStatus("");
        } catch (err) {
            this.setAmStatus(err.message, true);
        } finally {
            this.setBusy(false);
        }
    }

    // Paint the processed mask; newStep forces a new undo step.
    apply(newStep) {
        const r = this.raw;
        this.paintAlpha(processMask(r.data, r.w, r.h, this.params()));
        this.maskDirty = true;
        if (!newStep && this.autoEntry && this.history[this.historyIndex] === this.autoEntry) {
            // still the current undo step: edit it in place
            const entry = this.alphaSnapshot();
            this.history[this.historyIndex] = entry;
            this.autoEntry = entry;
            this.updateButtons();
        } else {
            this.pushHistory();
            this.autoEntry = this.history[this.historyIndex];
        }
    }

    // Grow / threshold changed: re-apply, at most once per frame. The native
    // slider has no "released" event, so every change goes into the history;
    // apply(false) edits the auto-mask step in place, so a drag stays one step.
    scheduleApply() {
        if (!this.rawValid() || this.busy || this.pending) return;
        this.pending = requestAnimationFrame(() => {
            this.pending = 0;
            if (this.rawValid() && !this.busy) this.apply(false);
        });
    }
}

registerEditorClass(NODE_CLASS, AutoMaskEditor);

// Which models are usable on this server (an optional Python package may be
// missing): asked once before the settings are registered, so their switches
// can be disabled with an explanation. Unknown (request failed) = usable.
const serverModels = await getModels().catch(() => null);
const missingFor = new Map((serverModels?.models || []).filter((m) => m.available === false).map((m) => [m.key, m.missing]));
const needsText = (pkg) =>
    `Needs the Python package "${pkg}", which is not installed. Install it into ComfyUI's Python ` +
    `(pip install ${pkg}) and restart ComfyUI to use this model.`;

app.registerExtension({
    name: "XenoForgeInpaintCanvas.AutoMask",
    settings: [
        {
            id: SETTING_DEFAULT_MODEL,
            category: ["XenoForge", "Inpaint Canvas: Auto-mask", "Default model"],
            name: "Default auto-mask model",
            tooltip: "Preselected on new Auto-Mask nodes (nodes keep their own choice). " +
                "A model that is not usable here is skipped.",
            type: "combo",
            options: MODEL_SETTINGS.map((m) => ({
                text: missingFor.has(m.key) ? `${m.label} (needs ${missingFor.get(m.key)})` : m.label,
                value: m.key,
            })),
            defaultValue: "inspyrenet-base",
            onChange: () => refreshModelLists(),
        },
        ...MODEL_SETTINGS.map((m) => {
            const missing = missingFor.get(m.key);
            return {
                id: settingVisible(m.key),
                category: ["XenoForge", "Inpaint Canvas: Auto-mask models", m.label],
                name: `Show ${m.label} in the model dropdown`,
                type: "boolean",
                defaultValue: m.visible,
                ...(missing ? { attrs: { disabled: true }, tooltip: needsText(missing) } : {}),
                onChange: () => refreshModelLists(),
            };
        }),
    ],
});
