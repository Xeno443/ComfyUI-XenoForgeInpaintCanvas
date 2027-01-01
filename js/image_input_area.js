// Image area that takes an image in (paste, drop, load) and keeps it as a file
// in input/xenoforge-inpaint-canvas/. Shared by the nodes that work by button,
// in parallel to the workflow: XenoForge Upscale, XenoForge Remove Background.
//
// Subclasses build the DOM in buildDom() (this.root, this.stage, this.focusEl,
// this.fileInput; then bindEvents() and bindViewEvents()) and implement
// showSource(src, w, h), restore(token) and empty(); onNewImage() is optional.
import { app } from "../../scripts/app.js";
import { ImageArea, addUiWidget, uploadBlob, canvasToBlob } from "./forge_inpaint_canvas.js";

export const imageFileOf = (files) => [...(files || [])].find((f) => f.type.startsWith("image/"));

// Any image file -> PNG blob (rotation from the file applied, no metadata).
export async function toPng(file) {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const c = document.createElement("canvas");
    c.width = bitmap.width;
    c.height = bitmap.height;
    c.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    return { blob: await canvasToBlob(c), w: c.width, h: c.height };
}

// The button that does the node's work: play symbol in front, so it stands out
// from Load image / Send. (\uFE0E: as text, not as a colored emoji.)
export function addRunButton(node, name, onClick) {
    const w = addUiWidget(node, "button", name, null, onClick);
    w.label = `\u25B6\uFE0E ${name}`;
    return w;
}

export class ImageInputArea extends ImageArea {
    constructor(node) {
        super();
        this.node = node;
        this.ref = ""; // uploaded original (widget value)
        this.source = null; // { w, h } of the original
        this.result = null; // what the button made of it, or null
        this.upload = null; // running upload
        this.token = 0; // a newer image replaces what is still loading / running
        this.busy = false;
        this.objectUrl = null;
        this.buildDom();
    }

    onNewImage() {} // another image, or none: after loading / clearing

    widgetValue(name) { return this.node.widgets?.find((w) => w.name === name)?.value; }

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

    dropObjectUrl() {
        if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = null;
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
            this.onNewImage();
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

    // Node menu "Clear image".
    clear() {
        this.token++;
        this.upload = null;
        this.ref = "";
        this.empty();
        this.onNewImage();
        this.node.setDirtyCanvas?.(true, true);
        app.graph?.change?.();
    }

    // Queued value: wait for a running upload.
    async serialize() {
        if (this.upload) await this.upload.catch(() => {});
        return this.ref;
    }

    // A change of the saved values as one step for ComfyUI's undo.
    change(fn) {
        const graph = this.node.graph;
        graph?.beforeChange?.();
        try { fn(); } finally { graph?.afterChange?.(); }
        this.node.setDirtyCanvas?.(true, true);
    }
}
