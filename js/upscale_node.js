// XenoForge Upscale, frontend: an image area (paste, drop, load; zoom, pan,
// Copy, Center, Maximize from the canvas' ImageArea) and a "Scale image"
// button that works in parallel to the workflow: Lanczos through the server
// route in upscale_node.py, upscale models as a small job of their own in
// ComfyUI's queue (runJob). A workflow run only outputs the image shown.
//
// Original (widget value) and scaled image (hidden `result` input) are both
// files in input/xenoforge-inpaint-canvas/, named as the canvas' images, so
// "Clean up canvas files" covers them. Both are saved with the workflow.
// Scaling always starts from the original.
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import {
    el, iconButton, ImageArea, addUiWidget, addSendButton, setSendPending, uploadBlob, canvasToBlob, viewUrl, loadImageElement,
} from "./forge_inpaint_canvas.js";

const NODE_CLASS = "XenoForgeUpscale";
const WIDGET_TYPE = "XENOFORGE_UPSCALE";
const views = new WeakMap(); // node -> UpscaleView

const PROP_SETTINGS = "upscaled_with"; // node property: settings of the scaled image, for the green size

const splitRef = (ref) => {
    const m = /^(?:(.*)\/)?([^/]+) \[(\w+)\]$/.exec(ref || "");
    return m ? { filename: m[2], subfolder: m[1] || "", type: m[3] } : null;
};
// Same rule as target_size in upscale_node.py.
function targetSize(w, h, scale, multiple) {
    const m = Math.max(1, multiple);
    const side = (v) => Math.max(1, scale === 1 ? Math.floor(v / m) : Math.floor((v * scale) / m + 0.5)) * m;
    return { w: side(w), h: side(h) };
}
// Pixels cut from width / height to reach the target size t (cover_size in
// upscale_node.py). An upscale model resamples at scale 1 too, so only Lanczos
// just trims there.
function cutPixels(w, h, t, scale, multiple, model = false) {
    if (multiple <= 1) return { w: 0, h: 0 };
    if (!model && scale === 1 && w >= t.w && h >= t.h) return { w: w - t.w, h: h - t.h };
    const f = Math.max(t.w / w, t.h / h);
    return { w: Math.max(t.w, Math.floor(w * f + 0.5)) - t.w, h: Math.max(t.h, Math.floor(h * f + 0.5)) - t.h };
}
const imageFileOf = (files) => [...(files || [])].find((f) => f.type.startsWith("image/"));

// Any image file -> PNG blob (rotation from the file applied, no metadata).
async function toPng(file) {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const c = document.createElement("canvas");
    c.width = bitmap.width;
    c.height = bitmap.height;
    c.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    return { blob: await canvasToBlob(c), w: c.width, h: c.height };
}

// ----- the job for an upscale model -----

const LANCZOS = "lanczos";
// Not numbers: can't be taken for nodes of the open workflow.
const JOB = { load: "xf-upscale-load", model: "xf-upscale-model", up: "xf-upscale-run", fit: "xf-upscale-fit", out: "xf-upscale-out" };

class Cancelled extends Error {}

function jobError(err) {
    const r = err?.response; // the server refused the job, e.g. the model file is gone
    const node = Object.values(r?.node_errors ?? {})[0]?.errors?.[0];
    return new Error(node ? [node.message, node.details].filter(Boolean).join(": ") : r?.error?.message || err?.message || String(err));
}

// Core nodes only: the model at its own factor, then Lanczos to the target
// size; "center" cuts evenly what is too long on one side.
const upscaleJob = (image, model, size) => ({
    [JOB.load]: { class_type: "LoadImage", inputs: { image } },
    [JOB.model]: { class_type: "UpscaleModelLoader", inputs: { model_name: model } },
    [JOB.up]: { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: [JOB.model, 0], image: [JOB.load, 0] } },
    [JOB.fit]: { class_type: "ImageScale", inputs: { image: [JOB.up, 0], upscale_method: LANCZOS, width: size.w, height: size.h, crop: "center" } },
    [JOB.out]: { class_type: "PreviewImage", inputs: { images: [JOB.fit, 0] } },
});

// Queues a job next in line. It has its own workflow id, so its events don't
// touch the open workflow. Resolves with the preview file; rejects on an
// error, or Cancelled. onState gets short texts for the bar.
function runJob(output, onState) {
    return new Promise((resolve, reject) => {
        let id = null;
        let images = null;
        let checking = false;
        const early = []; // events that come before the job's id is known
        const end = (fn, value) => {
            for (const name of EVENTS) api.removeEventListener(name, onEvent);
            fn(value);
        };
        const finish = () => (images?.length ? end(resolve, images[0]) : end(reject, new Error("no image came back")));
        const handle = (type, d) => {
            if (type === "status" || type === "reconnected") return check();
            if (d?.prompt_id !== id) return;
            if (type === "execution_start") onState("scaling...");
            else if (type === "progress_state") {
                // The tiles are the only step here that counts beyond 1.
                const s = Object.values(d.nodes ?? {}).find((n) => n.state === "running" && n.max > 1);
                if (s) onState(`scaling ${Math.round((100 * s.value) / s.max)} %`);
            } else if (type === "executed" && d.node === JOB.out) images = d.output?.images;
            else if (type === "execution_success") finish();
            else if (type === "execution_error") end(reject, new Error(d.exception_message?.trim() || "the job failed"));
            else if (type === "execution_interrupted") end(reject, new Cancelled());
        };
        // No event comes when a waiting job is removed from the queue, or for
        // what happened while the connection was lost: look it up.
        const check = async () => {
            if (checking) return;
            checking = true;
            try {
                const q = await (await api.fetchApi("/queue")).json();
                if ([...(q.queue_running ?? []), ...(q.queue_pending ?? [])].some((job) => job[1] === id)) return;
                const h = (await (await api.fetchApi(`/history/${id}`)).json())[id];
                if (!h) return end(reject, new Cancelled());
                images = h.outputs?.[JOB.out]?.images ?? images;
                if (images?.length) return finish();
                const messages = h.status?.messages ?? [];
                if (messages.some(([type]) => type === "execution_interrupted")) return end(reject, new Cancelled());
                const error = messages.find(([type]) => type === "execution_error")?.[1]?.exception_message;
                end(reject, new Error(error?.trim() || "the job failed"));
            } catch {
                // server not reachable: the next status / reconnected event checks again
            } finally {
                checking = false;
            }
        };
        function onEvent(e) {
            if (id === null) early.push([e.type, e.detail]);
            else handle(e.type, e.detail);
        }
        const EVENTS = ["execution_start", "progress_state", "executed", "execution_success", "execution_error",
            "execution_interrupted", "status", "reconnected"];
        for (const name of EVENTS) api.addEventListener(name, onEvent);
        const workflow = {
            id: crypto.randomUUID?.() ?? "b7c5f0f2-3c1e-4d52-9d0a-5a8f6f1c2e77", // randomUUID: localhost / https only
            revision: 0, last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, extra: {}, version: 0.4,
        };
        onState("waiting in the queue...");
        api.queuePrompt(-1, { output, workflow }).then((r) => {
            id = r.prompt_id;
            for (const [type, d] of early) handle(type, d);
        }).catch((err) => end(reject, jobError(err)));
    });
}

class UpscaleView extends ImageArea {
    constructor(node) {
        super();
        this.node = node;
        this.ref = ""; // uploaded original (widget value)
        this.source = null; // { w, h } of the original
        this.result = null; // scaled image shown: { ref, width, height, settings }, or null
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
        this.btnUse = iconButton("toOriginal", "Apply", "Use the scaled image as the new original");
        this.btnUse.addEventListener("click", () => this.useResult());
        this.btnCopy.before(this.btnUse);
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
    settings() { return `${this.method()}|${this.scale()}|${this.multiple()}`; }

    // "832×1216 → 1664×2432", live with the settings: the target size is yellow
    // until the image shown was scaled with them, then green.
    updateSizes() {
        this.btnUse.disabled = !this.result || this.busy;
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
        const done = !!this.result && this.result.settings === this.settings();
        this.target.classList.toggle("fic-done", done);
        this.target.title = done ? "Scaled: size of the image shown" : "Size after scaling - press Scale image";
        this.updateCut(cutPixels(w, h, t, this.scale(), this.multiple(), this.method() !== LANCZOS));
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

    // The scaled image (null = none), also in the saved inputs: a workflow run
    // outputs it.
    setResult(r) {
        this.result = r;
        const w = this.node.widgets?.find((x) => x.name === "result");
        if (w) w.value = r?.ref ?? "";
        if (r) this.node.properties[PROP_SETTINGS] = r.settings;
        else if (this.node.properties) delete this.node.properties[PROP_SETTINGS];
    }

    showSource(src, w, h) {
        this.source = { w, h };
        this.setResult(null);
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
            const { blob, w, h } = await toPng(file);
            if (token !== this.token) return;
            this.dropObjectUrl();
            this.objectUrl = URL.createObjectURL(blob);
            this.ref = "";
            this.showSource(this.objectUrl, w, h);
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

    // Widget value set: workflow loaded, ComfyUI's undo, tab switch. Shown a
    // moment later, when the other saved values are there too.
    setValue(v) {
        const ref = typeof v === "string" ? v : "";
        if (ref === this.ref) return;
        this.ref = ref;
        const token = ++this.token;
        setTimeout(() => { if (token === this.token) this.restore(token); }, 0);
    }

    async restore(token) {
        if (!this.ref) return this.empty();
        const resultRef = this.widgetValue("result") || "";
        const settings = this.node.properties?.[PROP_SETTINGS] ?? "";
        try {
            const img = await loadImageElement(viewUrl(this.ref));
            if (token !== this.token) return;
            // Scaled file gone: just the original, unscaled.
            const result = resultRef ? await loadImageElement(viewUrl(resultRef)).catch(() => null) : null;
            if (token !== this.token) return;
            this.dropObjectUrl();
            this.showSource(img.src, img.naturalWidth, img.naturalHeight);
            if (result) this.showResult(result, { ref: resultRef, width: result.naturalWidth, height: result.naturalHeight, settings });
        } catch (err) {
            if (token === this.token) this.setStatus(`Restore failed: ${err.message}`, true);
        }
    }

    empty() {
        this.dropObjectUrl();
        this.source = null;
        this.setResult(null);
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

    showResult(img, r) {
        this.image.src = img.src;
        this.setResult(r);
        this.resetView();
        this.updateSizes();
    }

    // A change of the saved values as one step for ComfyUI's undo.
    change(fn) {
        const graph = this.node.graph;
        graph?.beforeChange?.();
        try { fn(); } finally { graph?.afterChange?.(); }
        this.node.setDirtyCanvas?.(true, true);
    }

    async run() {
        if (this.busy) return;
        if (!this.source) return this.flashStatus("No image yet", true);
        this.busy = true;
        this.updateSizes();
        this.setStatus("scaling...", false, true);
        const token = this.token;
        let failed = null;
        try {
            if (this.upload) await this.upload;
            if (token !== this.token) return;
            if (!this.ref) throw new Error("the image was not uploaded - load it again");
            const settings = this.settings(); // may be changed while a job runs
            const r = this.method() === LANCZOS ? await this.scaleByRoute() : await this.scaleByJob();
            const img = await loadImageElement(viewUrl(r.ref));
            if (token !== this.token) return;
            this.change(() => this.showResult(img, { ...r, settings }));
            setSendPending(this.node, true);
        } catch (err) {
            failed = err;
        } finally {
            this.busy = false;
            this.setStatus("");
            this.updateSizes();
        }
        if (!failed || token !== this.token) return;
        if (failed instanceof Cancelled) this.flashStatus("cancelled");
        else this.flashStatus(`Scaling failed: ${failed.message}`, true);
    }

    async scaleByRoute() {
        const res = await api.fetchApi("/xenoforge-upscale/scale", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ image: this.ref, scale: this.scale(), multiple: this.multiple() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
        return { ref: data.image, width: data.width, height: data.height };
    }

    async scaleByJob() {
        const size = targetSize(this.source.w, this.source.h, this.scale(), this.multiple());
        const job = upscaleJob(this.ref, this.method(), size);
        const file = await runJob(job, (text) => this.setStatus(text, false, true));
        // From temp/ to input/. Re-encoded: Preview Image writes the job into
        // the PNG.
        const params = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder ?? "", type: file.type ?? "temp" });
        const res = await api.fetchApi(`/view?${params}`);
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        const { blob, w, h } = await toPng(await res.blob());
        return { ref: await uploadBlob(blob, `image-${Date.now()}.png`), width: w, height: h };
    }

    // Apply: the scaled image shown becomes the original (both are files in
    // input/ already).
    useResult() {
        const r = this.result;
        if (!r || this.busy) return;
        this.change(() => {
            this.token++;
            this.dropObjectUrl();
            this.ref = r.ref;
            this.showSource(this.image.src, r.width, r.height);
        });
    }

    // What "Send to Inpaint Canvas" takes: the image shown.
    currentRef() { return splitRef(this.result?.ref ?? this.ref); }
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
        const resultWidget = node.widgets?.find((x) => x.name === "result");
        if (resultWidget) resultWidget.hidden = true;
        for (const name of ["upscale_method", "scale", "multiple"]) {
            const w = node.widgets?.find((x) => x.name === name);
            if (!w) continue;
            // Saved with the workflow, but not sent with a run: they belong to
            // the button, and a changed input would make everything behind
            // this node run again.
            (w.options ??= {}).serialize = false;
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
