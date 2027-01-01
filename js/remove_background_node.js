// XenoForge Remove Background, frontend: an image area (see ImageInputArea) and
// a "Remove background" button that works in parallel to the workflow: the
// server route in remove_background_node.py runs an auto-mask model. A workflow
// run only outputs the image shown.
//
// Original (widget value) and cut-out (hidden `result` input, always full
// size) are both files in input/xenoforge-inpaint-canvas/, saved with the
// workflow. "crop_to_subject" only changes what is shown and handed out, so it
// needs no new removal; "threshold" and "clean_up" belong to the button. The model is kept in the node's properties; the list
// follows the auto-mask settings.
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { el, addUiWidget, canvasToBlob, viewUrl, loadImageElement } from "./forge_inpaint_canvas.js";
import { ImageInputArea, addRunButton } from "./image_input_area.js";
import { amEditors, getModels, shownModels, chosenModel } from "./automask.js";

const NODE_CLASS = "XenoForgeRemoveBackground";
const WIDGET_TYPE = "XENOFORGE_REMOVE_BACKGROUND";
const PROP_MODEL = "remove_background_model";
const CROP = "crop_to_subject";
const views = new WeakMap(); // node -> RemoveBackgroundView

// Crop to subject. Same values and rule as subject_box in remove_background_node.py.
const CROP_MIN_ALPHA = 13;
const CROP_MARGIN = 8;

function drawn(img, x, y, w, h) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, -x, -y);
    return { c, ctx };
}

// { x, y, w, h } around the subject plus margin; the whole image if empty.
function subjectBox(img) {
    const w = img.naturalWidth, h = img.naturalHeight;
    const px = drawn(img, 0, 0, w, h).ctx.getImageData(0, 0, w, h).data;
    let left = w, top = h, right = -1, bottom = -1;
    for (let y = 0, i = 3; y < h; y++) {
        for (let x = 0; x < w; x++, i += 4) {
            if (px[i] < CROP_MIN_ALPHA) continue;
            if (x < left) left = x;
            if (x > right) right = x;
            if (y < top) top = y;
            bottom = y;
        }
    }
    if (right < 0) return { x: 0, y: 0, w, h };
    left = Math.max(0, left - CROP_MARGIN);
    top = Math.max(0, top - CROP_MARGIN);
    right = Math.min(w, right + 1 + CROP_MARGIN);
    bottom = Math.min(h, bottom + 1 + CROP_MARGIN);
    return { x: left, y: top, w: right - left, h: bottom - top };
}

class RemoveBackgroundView extends ImageInputArea {
    // this.result: cut-out { ref, img, box }, or null.
    buildDom() {
        this.shown = null; // { w, h } of the image shown
        this.cropUrl = null; // blob URL of the cropped cut-out
        this.showToken = 0;
        this.fileInput = el("input", { type: "file", accept: "image/*", class: "fic-file" });
        this.checker = el("div", { class: "fic-checker" });
        this.image = el("img", { class: "fic-image", draggable: "false" });
        this.hint = el("div", { class: "fic-hint", text: "Drop, paste (Ctrl+V) or load an image" });
        // Focus sink as on the canvas (FOCUS_SINK there).
        this.keySink = el("textarea", { class: "fic-keys", readonly: "", tabindex: "-1", "aria-hidden": "true", autocomplete: "off", spellcheck: "false" });
        this.stage = el("div", { class: "fic-stage", "data-capture-wheel": "true" }, [this.checker, this.image, this.hint, this.keySink]);
        this.focusEl = this.keySink;
        this.sizes = el("span", { class: "fic-box", title: "Original size" });
        this.target = el("span", { class: "fic-target fic-done", title: "Size after cropping to the subject: size of the image shown" });
        const bottomBar = this.buildBottomBar([this.sizes, this.target]);
        this.root = this.buildRoot([this.stage, bottomBar, this.fileInput]);
        this.bars = [bottomBar];
        this.showNothing();
        this.bindEvents();
        this.bindViewEvents();
    }

    // ----- ImageArea hooks -----

    contentSize() { return this.shown; }
    layers() { return [this.checker, this.image]; }
    copySource() { return this.shown ? this.image : null; }
    copyTitle() { return "Copy the image shown to the clipboard (PNG with transparency, Ctrl+C)"; }

    // ----- model list (as on the Auto-Mask node) -----

    async loadModels() {
        amEditors.add(this);
        try {
            this.models = await getModels();
            this.fillModelList();
        } catch (err) {
            this.setStatus(`Model list failed: ${err.message}`, true);
        }
    }

    fillModelList() {
        if (!this.models || !this.modelWidget) return;
        const saved = this.node.properties?.[PROP_MODEL];
        const shown = shownModels(this.models, saved);
        const model = chosenModel(this.models, shown.map((m) => m.key), saved);
        this.modelWidget.options.values = shown.map((m) => m.label);
        this.modelWidget.value = model?.label ?? "";
        this.node.setDirtyCanvas?.(true, true);
    }

    pickModel(label) {
        const model = this.models?.models.find((m) => m.label === label);
        if (model) (this.node.properties ??= {})[PROP_MODEL] = model.key;
    }

    modelKey() { return this.models?.models.find((m) => m.label === this.modelWidget?.value)?.key ?? ""; }

    threshold() { return Math.round(Number(this.widgetValue("threshold") ?? 0)); }

    // ----- showing -----

    cropOn() { return !!this.widgetValue(CROP); }

    dropCropUrl() {
        if (this.cropUrl) URL.revokeObjectURL(this.cropUrl);
        this.cropUrl = null;
    }

    place(src, w, h) {
        this.image.src = src;
        this.shown = { w, h };
        const cropped = !!this.result && this.cropOn();
        this.sizes.textContent = `${this.source.w}×${this.source.h}${cropped ? " →" : ""}`;
        this.target.textContent = cropped ? `${w}×${h}` : "";
        this.checker.style.display = "";
        this.hint.style.display = "none";
        this.resetView();
    }

    showNothing() {
        this.shown = null;
        this.image.removeAttribute("src");
        this.sizes.textContent = "";
        this.target.textContent = "";
        this.checker.style.display = "none";
        this.hint.style.display = "";
    }

    // The cut-out, full size or cropped.
    async showCutout() {
        const r = this.result;
        if (!r) return;
        const token = ++this.showToken;
        if (!this.cropOn()) {
            this.place(r.img.src, r.img.naturalWidth, r.img.naturalHeight);
            return this.dropCropUrl();
        }
        try {
            const { x, y, w, h } = r.box;
            const url = URL.createObjectURL(await canvasToBlob(drawn(r.img, x, y, w, h).c));
            if (token !== this.showToken) return URL.revokeObjectURL(url);
            this.dropCropUrl();
            this.cropUrl = url;
            this.place(url, w, h);
        } catch (err) {
            if (token === this.showToken) this.flashStatus(`Crop failed: ${err.message}`, true);
        }
    }

    // The cut-out (null = none), also in the saved inputs: a workflow run
    // outputs it.
    setResult(r) {
        this.showToken++;
        this.result = r;
        const w = this.node.widgets?.find((x) => x.name === "result");
        if (w) w.value = r?.ref ?? "";
    }

    showResult(img, ref) {
        this.setResult({ ref, img, box: subjectBox(img) });
        this.showCutout();
    }

    showSource(src, w, h) {
        this.source = { w, h };
        this.setResult(null);
        this.dropCropUrl();
        if (!this.busy) this.setStatus("");
        this.place(src, w, h);
    }

    async restore(token) {
        if (!this.ref) return this.empty();
        const resultRef = this.widgetValue("result") || "";
        try {
            const img = await loadImageElement(viewUrl(this.ref));
            if (token !== this.token) return;
            // Cut-out file gone: just the original.
            const result = resultRef ? await loadImageElement(viewUrl(resultRef)).catch(() => null) : null;
            if (token !== this.token) return;
            this.dropObjectUrl();
            this.showSource(img.src, img.naturalWidth, img.naturalHeight);
            if (result) this.showResult(result, resultRef);
        } catch (err) {
            if (token === this.token) this.setStatus(`Restore failed: ${err.message}`, true);
        }
    }

    empty() {
        this.dropObjectUrl();
        this.dropCropUrl();
        this.source = null;
        this.setResult(null);
        this.setStatus("");
        this.showNothing();
        this.resetView();
    }

    dispose() {
        this.token++;
        this.showToken++;
        amEditors.delete(this);
        this.dropObjectUrl();
        this.dropCropUrl();
    }

    // ----- removal, always from the original -----

    async run() {
        if (this.busy) return;
        if (!this.source) return this.flashStatus("No image yet", true);
        const model = this.modelKey();
        if (!model) return this.flashStatus("No model available", true);
        this.busy = true;
        this.setStatus("removing...", false, true);
        this.status.title = "Running the model. First use downloads it (see the ComfyUI console); waits while a workflow runs.";
        const token = this.token;
        let failed = null;
        try {
            if (this.upload) await this.upload;
            if (token !== this.token) return;
            if (!this.ref) throw new Error("the image was not uploaded - load it again");
            const res = await api.fetchApi("/xenoforge-remove-background/remove", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ image: this.ref, model, threshold: this.threshold(), clean_up: this.widgetValue("clean_up") !== false }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
            const img = await loadImageElement(viewUrl(data.image));
            if (token !== this.token) return;
            this.change(() => this.showResult(img, data.image));
        } catch (err) {
            failed = err;
        } finally {
            this.busy = false;
            this.setStatus("");
        }
        if (failed && token === this.token) this.flashStatus(`Removal failed: ${failed.message}`, true);
    }
}

app.registerExtension({
    name: "XenoForgeInpaintCanvas.RemoveBackground",

    getCustomWidgets() {
        return {
            [WIDGET_TYPE](node, inputName) {
                const view = new RemoveBackgroundView(node);
                views.set(node, view);
                addUiWidget(node, "button", "Load image", null, () => view.fileInput.click());
                const widget = node.addDOMWidget(inputName, WIDGET_TYPE, view.root, {
                    socketless: true, // the frontend adds an input socket unless the widget says so
                    getValue: () => view.ref,
                    setValue: (v) => { view.setValue(v); },
                    getMinHeight: () => 260,
                });
                widget.serializeValue = () => view.serialize();
                view.modelWidget = addUiWidget(node, "combo", "model", "", (v) => view.pickModel(v), { values: [] });
                view.modelWidget.tooltip = "Segmentation model (which ones are listed: Settings > XenoForge > auto-mask models)";
                view.loadModels();
                return { widget };
            },
        };
    },

    nodeCreated(node) {
        if (node.constructor?.comfyClass !== NODE_CLASS) return;
        const view = views.get(node);
        if (!view) return;
        addRunButton(node, "Remove background", () => view.run());
        node.ficImageRef = () => null; // no "send" in the right-click menu: the canvas drops transparency
        const resultWidget = node.widgets?.find((x) => x.name === "result");
        if (resultWidget) resultWidget.hidden = true;
        // Saved with the workflow, but not sent with a run (see upscale_node.js).
        for (const name of ["threshold", "clean_up"]) {
            const w = node.widgets?.find((x) => x.name === name);
            if (w) (w.options ??= {}).serialize = false;
        }
        const crop = node.widgets?.find((x) => x.name === CROP);
        if (crop) {
            // Without a cut-out it changes nothing: don't make a run start over.
            crop.serializeValue = () => !!view.result && !!crop.value;
            const callback = crop.callback;
            crop.callback = function (...args) {
                const r = callback?.apply(this, args);
                view.showCutout();
                return r;
            };
        }
        const onConfigure = node.onConfigure;
        node.onConfigure = function (...args) {
            const r = onConfigure?.apply(this, args);
            view.fillModelList(); // model from the workflow
            view.showCutout(); // crop switch from the workflow
            return r;
        };
        const onRemoved = node.onRemoved;
        node.onRemoved = function (...args) {
            view.dispose();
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
