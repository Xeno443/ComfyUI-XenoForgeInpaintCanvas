// XenoForge Upscale, frontend: an image area (paste, drop, load; zoom, pan,
// Copy, Center, Maximize from the canvas' ImageArea) and a "Scale image"
// button that works without a workflow run (server route in upscale_node.py).
//
// The widget value is the uploaded original in input/xenoforge-inpaint-canvas/
// (same names as the canvas' images, so "Clean up canvas files" covers them).
// The scaled image is a temp file: shown, copied and sent, not saved with the
// workflow. Scaling always starts from the original.
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import {
    el, ImageArea, addUiWidget, addSendButton, setSendPending, uploadBlob, canvasToBlob, viewUrl, loadImageElement,
} from "./forge_inpaint_canvas.js";

const NODE_CLASS = "XenoForgeUpscale";
const WIDGET_TYPE = "XENOFORGE_UPSCALE";
const views = new WeakMap(); // node -> UpscaleView

// Scaled files of this page session, by original + settings. ComfyUI's undo
// and tab switches rebuild the node; the new one finds its result here.
const RESULTS_MAX = 20;
const results = new Map(); // key -> { filename, subfolder, type, width, height }
const lastShown = new Map(); // original ref -> key of the result shown last

const fileRef = (r) => `${r.subfolder ? `${r.subfolder}/` : ""}${r.filename} [${r.type}]`;
// Same rule as target_size in upscale_node.py.
function targetSize(w, h, scale, multiple) {
    const m = Math.max(1, multiple);
    const side = (v) => Math.max(1, scale === 1 ? Math.floor(v / m) : Math.floor((v * scale) / m + 0.5)) * m;
    return { w: side(w), h: side(h) };
}
// Pixels cut from width / height to reach the target size t (cover_size in
// upscale_node.py).
function cutPixels(w, h, t, scale, multiple) {
    if (multiple <= 1) return { w: 0, h: 0 };
    if (scale === 1 && w >= t.w && h >= t.h) return { w: w - t.w, h: h - t.h };
    const f = Math.max(t.w / w, t.h / h);
    return { w: Math.max(t.w, Math.floor(w * f + 0.5)) - t.w, h: Math.max(t.h, Math.floor(h * f + 0.5)) - t.h };
}
const imageFileOf = (files) => [...(files || [])].find((f) => f.type.startsWith("image/"));

class UpscaleView extends ImageArea {
    constructor(node) {
        super();
        this.node = node;
        this.ref = ""; // uploaded original (widget value)
        this.source = null; // { w, h } of the original
        this.result = null; // shown scaled image (route answer + key), or null
        this.upload = null; // running upload
        this.token = 0; // a newer image replaces what is still loading / scaling
        this.busy = false;
        this.objectUrl = null;
        this.buildDom();
    }

    buildDom() {
        this.fileInput = el("input", { type: "file", accept: "image/*", class: "fic-file" });
        this.image = el("img", { class: "fic-image", draggable: "false" });
        this.hint = el("div", { class: "fic-hint", text: "Drop, paste (Ctrl+V) or load an image" });
        // Focus sink as on the canvas (FOCUS_SINK there).
        this.keySink = el("textarea", { class: "fic-keys", readonly: "", tabindex: "-1", "aria-hidden": "true", autocomplete: "off", spellcheck: "false" });
        this.stage = el("div", { class: "fic-stage", "data-capture-wheel": "true" }, [this.image, this.hint, this.keySink]);
        this.focusEl = this.keySink;
        this.sizes = el("span", { class: "fic-box", title: "Original size" });
        this.target = el("span", { class: "fic-target" }); // yellow = not scaled yet, green = scaled
        this.cut = el("span", { class: "fic-cut" }); // "H −22": only when something is cut
        const bottomBar = this.buildBottomBar([this.sizes, this.target, this.cut]);
        this.root = this.buildRoot([this.stage, bottomBar, this.fileInput]);
        this.bars = [bottomBar];
        this.updateSizes();
        this.bindEvents();
        this.bindViewEvents();
    }

    bindEvents() {
        const { root, stage, focusEl } = this;
        // Keep pointer / menu events away from the workflow area.
        for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "dblclick"]) {
            root.addEventListener(type, (e) => e.stopPropagation());
        }
        root.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
        // Clicks leave the focus in the sink (paste, keys, wheel).
        root.addEventListener("mousedown", (e) => e.preventDefault());
        const isField = (a) => a && a !== focusEl && (["INPUT", "TEXTAREA"].includes(a.tagName) || a.isContentEditable);
        root.addEventListener("pointerenter", () => { if (!isField(document.activeElement)) focusEl.focus({ preventScroll: true }); });
        stage.addEventListener("pointerdown", () => focusEl.focus({ preventScroll: true }));
        root.addEventListener("pointerleave", () => {
            if (!this.pan && !this.isMaximized() && document.activeElement === focusEl) focusEl.blur();
        });
        root.addEventListener("keydown", (e) => {
            const k = e.key.toLowerCase();
            const mod = e.ctrlKey || e.metaKey;
            if (this.handleViewKey(e)) {
                e.preventDefault();
                e.stopPropagation();
            } else if ((!mod && !e.altKey && /^[a-z]$/.test(k)) || k === "delete" || k === "backspace" || (mod && ["v", "x", "a"].includes(k))) {
                e.stopPropagation(); // not ComfyUI's; no preventDefault: the browser must still fire paste
            }
        });
        root.addEventListener("paste", (e) => {
            e.stopPropagation();
            const file = imageFileOf(e.clipboardData?.files);
            if (!file) return this.flashStatus("No image in the clipboard", true);
            e.preventDefault();
            this.loadFile(file);
        });
        root.addEventListener("dragover", (e) => { e.preventDefault(); e.stopPropagation(); });
        root.addEventListener("drop", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const file = imageFileOf(e.dataTransfer?.files);
            if (file) this.loadFile(file);
        });
        this.fileInput.addEventListener("change", () => {
            const file = this.fileInput.files?.[0];
            this.fileInput.value = "";
            if (file) this.loadFile(file);
        });
    }

    // ----- ImageArea hooks -----

    contentSize() {
        if (this.result) return { w: this.result.width, h: this.result.height };
        return this.source;
    }
    layers() { return [this.image]; }
    copySource() { return this.source ? this.image : null; }
    copyTitle() { return "Copy the image shown to the clipboard (PNG, Ctrl+C)"; }

    // ----- settings -----

    widgetValue(name) { return this.node.widgets?.find((w) => w.name === name)?.value; }
    scale() { return Number(Number(this.widgetValue("scale") ?? 2).toFixed(2)); }
    method() { return this.widgetValue("upscale_method") ?? "lanczos"; }
    multiple() { return Math.round(Number(this.widgetValue("multiple") ?? 32)); }
    key() { return `${this.ref}|${this.method()}|${this.scale()}|${this.multiple()}`; }

    // "832×1216 → 1664×2432", live with the settings: the target size is yellow
    // until the image shown was scaled with them, then green.
    updateSizes() {
        if (!this.source) {
            this.sizes.textContent = "";
            this.target.textContent = "";
            this.updateCut({ w: 0, h: 0 });
            return;
        }
        const { w, h } = this.source;
        const t = targetSize(w, h, this.scale(), this.multiple());
        this.sizes.textContent = `${w}×${h} →`;
        this.target.textContent = `${t.w}×${t.h}`;
        const done = !!this.result && this.result.key === this.key();
        this.target.classList.toggle("fic-done", done);
        this.target.title = done ? "Scaled: size of the image shown" : "Size after scaling - press Scale image";
        this.updateCut(cutPixels(w, h, t, this.scale(), this.multiple()));
    }

    // Yellow note behind the size: which side loses how many pixels.
    updateCut(cut) {
        const parts = [];
        const where = [];
        const split = (n, a, b) => `${Math.floor(n / 2)} px ${a}, ${n - Math.floor(n / 2)} px ${b}`;
        if (cut.w) { parts.push(`W −${cut.w}`); where.push(split(cut.w, "left", "right")); }
        if (cut.h) { parts.push(`H −${cut.h}`); where.push(split(cut.h, "top", "bottom")); }
        this.cut.style.display = parts.length ? "" : "none";
        this.cut.textContent = parts.join(" ");
        if (!parts.length) return;
        const s = this.scale();
        const exact = (v) => Math.floor(v * s + 0.5);
        this.cut.title = `${exact(this.source.w)}×${exact(this.source.h)} is not a multiple of ${this.multiple()}. Cut: ${where.join(", ")}`;
    }

    // ----- image in -----

    dropObjectUrl() {
        if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = null;
    }

    showSource(src, w, h) {
        this.source = { w, h };
        this.result = null;
        this.image.src = src;
        this.hint.style.display = "none";
        if (!this.busy) this.setStatus("");
        this.resetView();
        this.updateSizes();
    }

    // Re-encoded as PNG (rotation from the file applied) and uploaded, as the
    // canvas does.
    async loadFile(file) {
        const token = ++this.token;
        let upload = null;
        try {
            const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
            const c = document.createElement("canvas");
            c.width = bitmap.width;
            c.height = bitmap.height;
            c.getContext("2d").drawImage(bitmap, 0, 0);
            bitmap.close();
            const blob = await canvasToBlob(c);
            if (token !== this.token) return;
            this.dropObjectUrl();
            this.objectUrl = URL.createObjectURL(blob);
            this.ref = "";
            this.showSource(this.objectUrl, c.width, c.height);
            setSendPending(this.node, false);
            upload = uploadBlob(blob, `image-${Date.now()}.png`);
            this.upload = upload;
            const ref = await upload;
            if (token !== this.token) return;
            this.ref = ref;
            this.node.setDirtyCanvas?.(true, true);
            app.graph?.change?.();
        } catch (err) {
            if (token === this.token) this.flashStatus(`Image load failed: ${err.message}`, true);
        } finally {
            if (upload && this.upload === upload) this.upload = null;
        }
    }

    // Widget value set: workflow loaded, ComfyUI's undo, tab switch.
    async setValue(v) {
        const ref = typeof v === "string" ? v : "";
        if (ref === this.ref) return;
        const token = ++this.token;
        this.ref = ref;
        if (!ref) return this.empty();
        try {
            const img = await loadImageElement(viewUrl(ref));
            if (token !== this.token) return;
            this.dropObjectUrl();
            this.showSource(img.src, img.naturalWidth, img.naturalHeight);
            const known = lastShown.get(ref);
            if (known && results.has(known)) await this.showResult(known, results.get(known)).catch(() => results.delete(known));
        } catch (err) {
            if (token === this.token) this.setStatus(`Restore failed: ${err.message}`, true);
        }
    }

    empty() {
        this.dropObjectUrl();
        this.source = null;
        this.result = null;
        this.image.removeAttribute("src");
        this.hint.style.display = "";
        this.setStatus("");
        this.updateSizes();
        this.resetView();
    }

    // Node menu "Clear image".
    clear() {
        this.token++;
        this.upload = null;
        this.ref = "";
        this.empty();
        setSendPending(this.node, false);
        this.node.setDirtyCanvas?.(true, true);
        app.graph?.change?.();
    }

    // Queued value: wait for a running upload.
    async serialize() {
        if (this.upload) await this.upload.catch(() => {});
        return this.ref;
    }

    // ----- scaling -----

    async showResult(key, r) {
        const token = this.token;
        const img = await loadImageElement(viewUrl(fileRef(r)));
        if (token !== this.token) return;
        this.image.src = img.src;
        this.result = { ...r, key };
        lastShown.set(this.ref, key);
        this.resetView();
        this.updateSizes();
    }

    async run() {
        if (this.busy) return;
        if (!this.source) return this.flashStatus("No image yet", true);
        this.busy = true;
        this.setStatus("scaling...", false, true);
        const token = this.token;
        let failed = null;
        try {
            if (this.upload) await this.upload;
            if (token !== this.token) return;
            if (!this.ref) throw new Error("the image was not uploaded - load it again");
            const key = this.key();
            const res = await api.fetchApi("/xenoforge-upscale/scale", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ image: this.ref, method: this.method(), scale: this.scale(), multiple: this.multiple() }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
            results.set(key, data);
            while (results.size > RESULTS_MAX) results.delete(results.keys().next().value);
            if (token !== this.token) return;
            await this.showResult(key, data);
            setSendPending(this.node, true);
        } catch (err) {
            failed = err;
        } finally {
            this.busy = false;
            this.setStatus("");
            this.updateSizes();
        }
        if (failed && token === this.token) this.flashStatus(`Scaling failed: ${failed.message}`, true);
    }

    // What "Send to Inpaint Canvas" takes: the image shown.
    currentRef() {
        if (this.result) return { filename: this.result.filename, subfolder: this.result.subfolder, type: this.result.type };
        const m = /^(?:(.*)\/)?([^/]+) \[(\w+)\]$/.exec(this.ref);
        return m ? { filename: m[2], subfolder: m[1] || "", type: m[3] } : null;
    }
}

app.registerExtension({
    name: "XenoForgeInpaintCanvas.Upscale",

    getCustomWidgets() {
        return {
            [WIDGET_TYPE](node, inputName) {
                const view = new UpscaleView(node);
                views.set(node, view);
                addUiWidget(node, "button", "Load image", null, () => view.fileInput.click());
                const widget = node.addDOMWidget(inputName, WIDGET_TYPE, view.root, {
                    socketless: true, // the frontend adds an input socket unless the widget says so
                    getValue: () => view.ref,
                    setValue: (v) => { view.setValue(v); },
                    getMinHeight: () => 260,
                });
                widget.serializeValue = () => view.serialize();
                return { widget };
            },
        };
    },

    nodeCreated(node) {
        if (node.constructor?.comfyClass !== NODE_CLASS) return;
        const view = views.get(node);
        if (!view) return;
        addUiWidget(node, "button", "Scale image", null, () => view.run());
        node.ficImageRef = () => view.currentRef();
        node.ficNoImageText = "This node has no image yet - paste, drop or load one.";
        addSendButton(node);
        for (const name of ["upscale_method", "scale", "multiple"]) {
            const w = node.widgets?.find((x) => x.name === name);
            if (!w) continue;
            const callback = w.callback;
            w.callback = function (...args) {
                const r = callback?.apply(this, args);
                view.updateSizes();
                return r;
            };
        }
        const onConfigure = node.onConfigure;
        node.onConfigure = function (...args) {
            const r = onConfigure?.apply(this, args);
            view.updateSizes(); // scale / method from the workflow
            return r;
        };
        const onRemoved = node.onRemoved;
        node.onRemoved = function (...args) {
            view.token++;
            view.dropObjectUrl();
            return onRemoved?.apply(this, args);
        };
        const [w, h] = node.size;
        node.setSize([Math.max(w, 460), Math.max(h, 620)]);
    },

    getNodeMenuItems(node) {
        const view = views.get(node);
        return view ? [{ content: "Clear image", disabled: !view.source, callback: () => view.clear() }] : [];
    },
});
