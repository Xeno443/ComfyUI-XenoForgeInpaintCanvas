// Inpaint Result node: the result image with a "Send to Inpaint Canvas"
// button; with `original` connected, the original is laid over it left of a
// divider that follows the pointer (drag-free compare slider). The image area
// is the canvas's ImageArea: wheel zoom at the cursor, right-drag pan,
// R / Center = re-center, F / Maximize = browser window, bottom bar with the
// image size. Both images share one box, so the divider stays a screen
// position while the images move. A DOM widget: classic renderer and
// Nodes 2.0 (core's Compare Images is Nodes 2.0 only).
//
// The Python node returns { result_images, compare_images } (own keys, so the
// frontend doesn't draw them itself). Batch > 1: arrows step through them.
//
// Live preview (setting): while a run samples, the image area shows ComfyUI's
// preview images (whatever method / size ComfyUI is set to). With the area
// info from Inpaint Prepare (ui key xf_area: box, image size, soft mask) the
// preview is blended into the canvas image through the soft mask like Merge
// does, so only the masked part changes: "area" = the box, "full image" =
// the whole image. Without it: the plain preview image.

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { el, addSendButton, ImageArea, upstreamCanvasImage, setSendPending } from "./forge_inpaint_canvas.js";

const NODE_CLASS = "XenoForgeInpaintResult";
const WIDGET_TYPE = "XENOFORGE_INPAINT_RESULT";
const SETTING_LIVE_PREVIEW = "XenoForgeInpaintCanvas.LivePreview";
const SETTING_PREVIEW_SOURCE = "XenoForgeInpaintCanvas.LivePreviewSource"; // read-only info
const SOURCE_NATIVE = "ComfyUI native";
const SOURCE_VHS = "VHS intercept";
const PREVIEW_MODES = ["off", "area", "full image"];
const views = new WeakMap(); // node -> ResultView
const liveViews = new Set(); // { node, view } of created Result nodes

function livePreviewMode() {
    const v = app.extensionManager?.setting?.get(SETTING_LIVE_PREVIEW);
    return PREVIEW_MODES.includes(v) ? v : "area";
}

// Area info of the last Inpaint Prepare run: { x, y, w, h, img_w, img_h,
// maskAlpha (canvas, w x h, soft mask as alpha), nodeId (execution id, e.g.
// "20:6" inside a subgraph) }. A cached Prepare doesn't run again - its area
// is then still the last one.
let lastArea = null;

const PREPARE_CLASS = "XenoForgeInpaintPrepare";

// Node for an execution id ("20:6" = node 6 in the subgraph of node 20).
function nodeByExecutionId(id) {
    let graph = app.graph;
    let node = null;
    for (const part of String(id).split(":")) {
        node = graph?.getNodeById?.(Number(part)) ?? graph?.getNodeById?.(part);
        if (!node) return null;
        graph = node.subgraph;
    }
    return node;
}

// lastArea only if the Prepare node that sent it is in the open workflow and
// active - otherwise (other crop nodes, another workflow) the plain preview.
function currentArea() {
    if (!lastArea) return null;
    const node = nodeByExecutionId(lastArea.nodeId);
    const cls = node?.comfyClass ?? node?.constructor?.comfyClass ?? node?.type;
    return cls === PREPARE_CLASS && node.mode === 0 ? lastArea : null;
}

async function loadAreaInfo(info, nodeId) {
    const img = new Image();
    img.src = viewUrl(info.mask);
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height);
    for (let i = 0; i < d.data.length; i += 4) {
        d.data[i + 3] = d.data[i]; // grey -> alpha
        d.data[i] = d.data[i + 1] = d.data[i + 2] = 255;
    }
    ctx.putImageData(d, 0, 0);
    lastArea = { ...info, maskAlpha: c, nodeId };
}

function viewUrl(img) {
    const params = new URLSearchParams({
        filename: img.filename,
        subfolder: img.subfolder || "",
        type: img.type || "temp",
        rand: String(Math.random()),
    });
    return api.apiURL(`/view?${params}`);
}

class ResultView extends ImageArea {
    constructor() {
        super();
        this.results = [];
        this.compares = [];
        this.index = 0;
        this.split = 0.5; // divider position, fraction of the width
        this.natural = null; // { w, h } of the result image
        this.previewing = null; // { w, h } of the live preview while shown
        this.buildDom();
    }

    buildDom() {
        this.imgResult = el("img", { class: "fic-image fic-res-img", alt: "", draggable: "false" });
        this.imgCompare = el("img", { class: "fic-image fic-res-img", alt: "", draggable: "false" });
        // Not .fic-image: that hides elements without a src (empty <img>).
        this.previewCanvas = el("canvas", { class: "fic-res-preview fic-res-img" });
        this.previewCanvas.hidden = true;
        this.divider = el("div", { class: "fic-res-divider" });
        this.labelCompare = el("span", { class: "fic-res-label fic-res-label-left", text: "Original" });
        this.labelResult = el("span", { class: "fic-res-label fic-res-label-right", text: "Result" });
        this.empty = el("div", { class: "fic-hint", text: "Run the workflow to see the result" });
        this.prev = el("button", { type: "button", class: "fic-res-nav-btn", title: "Previous image", text: "‹" });
        this.next = el("button", { type: "button", class: "fic-res-nav-btn", title: "Next image", text: "›" });
        this.counter = el("span", { class: "fic-res-counter" });
        this.nav = el("div", { class: "fic-res-nav" }, [this.prev, this.counter, this.next]);
        this.sizeReadout = el("span", { class: "fic-box", title: "Result size in pixels" });
        this.pendingNote = el("span", { class: "fic-pending", text: "Result not applied yet", title: "Not sent back to the canvas yet (Send to Inpaint Canvas)" });
        this.setPending(false);
        // tabindex + data-capture-wheel: Nodes 2.0 forwards wheel events to the
        // workflow area unless the focused element is inside such an element
        // (useCanvasInteractions.ts) - same opt-out as the canvas.
        this.stage = el("div", { class: "fic-stage fic-res-stage", tabindex: "-1", "data-capture-wheel": "true" }, [
            this.imgResult, this.imgCompare, this.previewCanvas, this.divider, this.labelCompare, this.labelResult, this.empty, this.nav,
        ]);
        this.focusEl = this.stage;
        const bottomBar = this.buildBottomBar([this.sizeReadout, this.pendingNote]);
        this.root = this.buildRoot([this.stage, bottomBar]);
        this.bars = [bottomBar];

        this.imgResult.addEventListener("load", () => {
            const n = { w: this.imgResult.naturalWidth, h: this.imgResult.naturalHeight };
            // Keep zoom / pan across runs of the same size (loop compare); new size = fit.
            const same = this.natural && this.natural.w === n.w && this.natural.h === n.h;
            this.natural = n;
            this.sizeReadout.textContent = `${n.w}×${n.h}`;
            if (same) this.layout();
            else this.resetView();
        });
        this.bindEvents();
        this.bindViewEvents();
        this.render();
    }

    bindEvents() {
        const { root, stage } = this;
        // Keep pointer / menu events away from the workflow area.
        for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "dblclick"]) {
            root.addEventListener(type, (e) => e.stopPropagation());
        }
        root.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
        // Keys (center / maximize from the settings, Esc, Ctrl+C) and the wheel
        // act while the image area has focus.
        stage.addEventListener("pointerenter", () => stage.focus({ preventScroll: true }));
        stage.addEventListener("pointerleave", () => {
            if (!this.pan && !this.isMaximized() && document.activeElement === stage) stage.blur();
        });
        root.addEventListener("keydown", (e) => {
            if (!this.handleViewKey(e)) return;
            e.preventDefault();
            e.stopPropagation(); // Comfy's own R / F bindings
        });
        stage.addEventListener("pointermove", (e) => {
            if (stage.clientWidth > 0) this.split = Math.max(0, Math.min(1, this.stagePoint(e).x / stage.clientWidth));
            this.layout();
        });
        stage.addEventListener("dblclick", (e) => { if (!e.target.closest(".fic-res-nav")) this.resetView(); });
        this.prev.addEventListener("click", () => this.step(-1));
        this.next.addEventListener("click", () => this.step(1));
    }

    // ----- ImageArea hooks -----

    // Copy button: the result image shown (not the original, not the preview).
    copySource() { return this.results[this.index] ? this.imgResult : null; }
    copyTitle() { return "Copy the result image to the clipboard (PNG, Ctrl+C)"; }

    contentSize() {
        if (this.previewing) return this.previewing;
        return this.natural && this.results[this.index] ? this.natural : null;
    }

    layers() {
        if (this.previewing) return [this.previewCanvas];
        // The original is stretched to the result's box if its size differs.
        return [this.imgResult, this.imgCompare];
    }

    layout() {
        const x = Math.round(this.stage.clientWidth * this.split);
        this.divider.style.left = `${x}px`;
        // Until the result has loaded its size is unknown: hide, don't flash.
        const shown = !!this.contentSize() && !this.previewing;
        for (const img of [this.imgResult, this.imgCompare]) img.style.visibility = shown ? "" : "hidden";
        super.layout();
    }

    // ----- live preview -----

    // One preview frame (ImageBitmap). area = lastArea or null; orig = the
    // canvas image (must be the size Prepare saw).
    showPreview(frame, mode, area, orig) {
        const c = this.previewCanvas;
        const ctx = c.getContext("2d");
        const blend = area && orig && orig.naturalWidth === area.img_w && orig.naturalHeight === area.img_h;
        let w, h;
        if (!blend) {
            [w, h] = [frame.width, frame.height];
        } else if (mode === "full image") {
            [w, h] = [area.img_w, area.img_h];
        } else {
            [w, h] = [area.w, area.h];
        }
        if (c.width !== w || c.height !== h) [c.width, c.height] = [w, h];
        ctx.clearRect(0, 0, w, h);
        if (!blend) {
            ctx.drawImage(frame, 0, 0);
        } else {
            // Original, then the preview through the soft mask (as Merge).
            const ox = mode === "full image" ? area.x : 0;
            const oy = mode === "full image" ? area.y : 0;
            ctx.drawImage(orig, ox - area.x, oy - area.y);
            const t = this.tmpCanvas ??= document.createElement("canvas");
            [t.width, t.height] = [area.w, area.h];
            const tctx = t.getContext("2d");
            tctx.drawImage(frame, 0, 0, area.w, area.h);
            tctx.globalCompositeOperation = "destination-in";
            tctx.drawImage(area.maskAlpha, 0, 0, area.w, area.h);
            tctx.globalCompositeOperation = "source-over";
            ctx.drawImage(t, ox, oy);
        }
        const first = !this.previewing;
        const sizeChanged = !first && (this.previewing.w !== w || this.previewing.h !== h);
        this.previewing = { w, h };
        if (first) {
            this.savedView = { zoom: this.zoom, panX: this.panX, panY: this.panY };
            c.hidden = false;
            for (const e of [this.imgResult, this.imgCompare, this.divider, this.labelCompare, this.labelResult, this.empty, this.nav]) e.hidden = true;
            this.sizeReadout.textContent = `${w}×${h}`;
        }
        if (first || sizeChanged) this.resetView();
        else this.layout();
    }

    setPreviewStep(value, max) {
        if (this.previewing) this.setStatus(`Live preview · step ${value} / ${max}`, false, true);
    }

    // Leave preview mode: zoom / pan as before the preview.
    leavePreview(note) {
        if (!this.previewing) return false;
        this.previewing = null;
        this.previewCanvas.hidden = true;
        Object.assign(this, this.savedView || { zoom: 1, panX: 0, panY: 0 });
        this.setStatus(note || "");
        if (note) setTimeout(() => { if (!this.previewing && this.status.textContent === note) this.setStatus(""); }, 3000);
        if (this.natural) this.sizeReadout.textContent = `${this.natural.w}×${this.natural.h}`;
        return true;
    }

    // Run ended without a new result (cancelled, failed, or Result cached):
    // back to the last result.
    endPreview(note) {
        if (this.leavePreview(note)) this.render();
    }

    // Clip the original at the divider.
    afterLayout() {
        const v = this.view;
        const x = Math.round(this.stage.clientWidth * this.split);
        const cut = Math.max(0, Math.min(v.dw, v.left + v.dw - x));
        this.imgCompare.style.clipPath = `inset(0 ${cut}px 0 0)`;
    }

    // Red note next to the size while the result is not sent back (set with
    // the send button's ⚠ label, see setSendPending in forge_inpaint_canvas.js).
    setPending(pending) {
        this.pendingNote.style.display = pending ? "" : "none";
    }

    // ----- outputs -----

    setOutputs(output) {
        this.leavePreview();
        this.results = output?.result_images ?? [];
        this.compares = output?.compare_images ?? [];
        if (this.index >= this.results.length) this.index = 0;
        // New result: divider to the left edge, the result fully visible
        // (the divider follows the pointer again on the next move).
        this.split = 0;
        this.render();
    }

    step(d) {
        const n = this.results.length;
        if (n < 2) return;
        this.index = (this.index + d + n) % n;
        this.render();
    }

    // The image Send to Inpaint Canvas takes: the result shown.
    currentRef() {
        const r = this.results[this.index];
        return r ? { filename: r.filename, subfolder: r.subfolder || "", type: r.type || "temp" } : null;
    }

    render() {
        const result = this.results[this.index];
        const compare = this.compares[this.index] ?? this.compares[0];
        this.empty.hidden = !!result;
        this.imgResult.hidden = !result;
        if (result) this.imgResult.src = viewUrl(result);
        else this.sizeReadout.textContent = "";
        const comparing = !!(result && compare);
        for (const e of [this.imgCompare, this.divider, this.labelCompare, this.labelResult]) e.hidden = !comparing;
        if (comparing) this.imgCompare.src = viewUrl(compare);
        this.nav.hidden = this.results.length < 2;
        this.counter.textContent = `${this.index + 1} / ${this.results.length}`;
        this.layout();
    }
}

// Result nodes of the open workflow whose result input is connected.
function previewTargets() {
    return [...liveViews].filter(({ node }) =>
        app.graph?.getNodeById?.(node.id) === node && node.inputs?.find((i) => i.name === "result")?.link != null);
}

// The image inside a preview blob. ComfyUI's previews are a bare JPEG / PNG;
// ComfyUI-VideoHelperSuite's animated sampling previews (its own message
// format) put a short header in front (frame index, node id). Search the
// image signature in the first bytes instead of assuming a header length.
async function previewImageBlob(blob) {
    const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
    for (let i = 0; i + 3 < head.length; i++) {
        const jpeg = head[i] === 0xff && head[i + 1] === 0xd8 && head[i + 2] === 0xff;
        const png = head[i] === 0x89 && head[i + 1] === 0x50 && head[i + 2] === 0x4e && head[i + 3] === 0x47;
        if (jpeg || png) return i === 0 ? blob : blob.slice(i, blob.size, jpeg ? "image/jpeg" : "image/png");
    }
    return null;
}

// Preview frames arrive faster than they may decode: keep only the newest.
let pendingBlob = null;
let decoding = false;
let areaReady = Promise.resolve();

async function onPreviewBlob(blob) {
    const mode = livePreviewMode();
    if (mode === "off" || !(blob instanceof Blob)) return;
    pendingBlob = blob;
    if (decoding) return;
    decoding = true;
    try {
        while (pendingBlob) {
            const b = pendingBlob;
            pendingBlob = null;
            await areaReady;
            const image = await previewImageBlob(b);
            if (!image) continue;
            const frame = await createImageBitmap(image);
            const area = currentArea();
            for (const { node, view } of previewTargets()) view.showPreview(frame, mode, area, upstreamCanvasImage(node));
            frame.close();
        }
    } catch (err) {
        console.warn("[XenoForge Inpaint Canvas] live preview:", err);
    } finally {
        decoding = false;
    }
}

// Default: api's b_preview_with_metadata event - what ComfyUI's frontend
// itself uses for previews.
//
// With ComfyUI-VideoHelperSuite installed: preview images straight from
// ComfyUI's WebSocket (an own "message" listener: reads only). VHS stops api's
// b_preview (stopImmediatePropagation) while its animated preview runs - and
// keeps doing so after its setting is switched off, until reload - and sends
// its own previews without b_preview_with_metadata.
function vhsInstalled() {
    return !!globalThis.LiteGraph?.registered_node_types?.VHS_VideoCombine;
}

// Binary message = uint32 type + payload:
//   1 = preview image: uint32 format + image (VHS: + its header, see above)
//   4 = preview with metadata: uint32 length + JSON + image
let watchedSocket = null;

async function onSocketMessage(e) {
    if (typeof e.data === "string") return;
    const buf = e.data instanceof ArrayBuffer ? e.data : await e.data?.arrayBuffer?.();
    if (!buf || buf.byteLength < 8) return;
    const dv = new DataView(buf);
    const type = dv.getUint32(0);
    if (type === 1) onPreviewBlob(new Blob([buf.slice(8)]));
    else if (type === 4) onPreviewBlob(new Blob([buf.slice(8 + dv.getUint32(4))]));
}

// Show the detected source in the settings (read-only line).
function updateSourceSetting() {
    const setting = app.extensionManager?.setting;
    const value = vhsInstalled() ? SOURCE_VHS : SOURCE_NATIVE;
    if (setting && setting.get(SETTING_PREVIEW_SOURCE) !== value) setting.set(SETTING_PREVIEW_SOURCE, value);
}

function watchSocket() {
    const ws = api.socket;
    if (!ws || ws === watchedSocket) return;
    watchedSocket = ws;
    ws.addEventListener("message", onSocketMessage);
}

function endPreviews(note) {
    pendingBlob = null;
    for (const { view } of liveViews) view.endPreview(note);
}

app.registerExtension({
    name: "XenoForgeInpaintCanvas.InpaintResult",

    settings: [
        {
            id: SETTING_LIVE_PREVIEW,
            category: ["XenoForge", "Inpaint Result: Live preview", "Mode"],
            name: "Live preview in Inpaint Result",
            tooltip: "While sampling, Inpaint Result shows ComfyUI's live preview large. area = the inpaint area (only the masked part changes), "
                + "full image = the same in the whole image (both need Inpaint Prepare), off = no preview. "
                + "Quality and size follow ComfyUI's own preview settings (Live preview method must not be 'none').",
            type: "combo",
            options: PREVIEW_MODES,
            defaultValue: "area",
        },
        {
            id: SETTING_PREVIEW_SOURCE,
            category: ["XenoForge", "Inpaint Result: Live preview", "Source"],
            name: "Live preview source (detected)",
            tooltip: `${SOURCE_NATIVE}: ComfyUI's own preview event. ${SOURCE_VHS}: ComfyUI-VideoHelperSuite is installed `
                + "(it intercepts preview events), so the previews are read from ComfyUI's connection directly. Display only.",
            type: "text",
            defaultValue: SOURCE_NATIVE,
            attrs: { disabled: true },
        },
    ],

    setup() {
        // Inpaint Prepare's area info (ui key xf_area) - before sampling starts.
        api.addEventListener("executed", ({ detail }) => {
            const info = detail?.output?.xf_area?.[0];
            if (info) areaReady = loadAreaInfo(info, detail.node).catch((err) => {
                lastArea = null;
                console.warn("[XenoForge Inpaint Canvas] live preview area:", err);
            });
        });
        // Preview images (see vhsInstalled). The socket is replaced on
        // reconnect - "status" comes with every (re)connect.
        // Checked at use, not once here: independent of the order packs load.
        const watchIfVhs = () => {
            updateSourceSetting();
            if (vhsInstalled()) watchSocket();
        };
        watchIfVhs();
        api.addEventListener("status", watchIfVhs);
        api.addEventListener("reconnected", watchIfVhs);
        api.addEventListener("execution_start", watchIfVhs);
        api.addEventListener("b_preview_with_metadata", ({ detail }) => {
            if (!vhsInstalled()) onPreviewBlob(detail?.blob);
        });
        api.addEventListener("progress", ({ detail }) => {
            for (const { view } of liveViews) view.setPreviewStep(detail?.value, detail?.max);
        });
        api.addEventListener("execution_error", () => endPreviews("Preview stopped"));
        api.addEventListener("execution_interrupted", () => endPreviews("Preview stopped"));
        api.addEventListener("execution_success", () => endPreviews());    },

    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_CLASS) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            const view = new ResultView();
            views.set(this, view);
            const entry = { node: this, view };
            liveViews.add(entry);
            const onRemoved = this.onRemoved;
            this.onRemoved = function () {
                liveViews.delete(entry);
                return onRemoved?.apply(this, arguments);
            };
            this.ficImageRef = () => view.currentRef();
            this.ficOnSendPending = (pending) => view.setPending(pending);
            addSendButton(this); // above the image, as on Preview Image
            const widget = this.addDOMWidget("result_view", WIDGET_TYPE, view.root, {
                serialize: false,
                getMinHeight: () => 200,
            });
            widget.serialize = false; // display only: not in widgets_values
            const [w, h] = this.size;
            this.setSize([Math.max(w, 400), Math.max(h, 460)]);
            // Outputs already known (e.g. after a tab switch).
            const known = app.nodeOutputs?.[String(this.id)];
            if (known) view.setOutputs(known);
            return r;
        };

        const onExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            onExecuted?.apply(this, arguments);
            views.get(this)?.setOutputs(message);
        };
    },

    // Node menu "Clear result": back to the empty node. Also drops the
    // node's entry in ComfyUI's output store, so a tab switch does not bring
    // the result back.
    getNodeMenuItems(node) {
        const view = views.get(node);
        if (!view) return [];
        return [{
            content: "Clear result",
            disabled: !view.results?.length,
            callback: () => {
                try {
                    if (app.nodeOutputs) delete app.nodeOutputs[String(node.id)];
                } catch {
                    // read-only store: the view is still cleared
                }
                view.setOutputs(null);
                setSendPending(node, false);
                node.setDirtyCanvas?.(true, true);
            },
        }];
    },

    // Outputs restored without a run (workflow load, tab switch).
    onNodeOutputsUpdated(outputs) {
        for (const [id, output] of Object.entries(outputs || {})) {
            const node = app.graph?.getNodeById?.(Number(id)) ?? app.graph?.getNodeById?.(id);
            if (node?.comfyClass === NODE_CLASS || node?.constructor?.comfyClass === NODE_CLASS) {
                views.get(node)?.setOutputs(output);
            }
        }
    },
});
