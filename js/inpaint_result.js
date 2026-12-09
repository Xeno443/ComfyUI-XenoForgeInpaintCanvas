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

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { el, addSendButton, ImageArea } from "./forge_inpaint_canvas.js";

const NODE_CLASS = "XenoForgeInpaintResult";
const WIDGET_TYPE = "XENOFORGE_INPAINT_RESULT";
const views = new WeakMap(); // node -> ResultView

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
        this.buildDom();
    }

    buildDom() {
        this.imgResult = el("img", { class: "fic-image fic-res-img", alt: "", draggable: "false" });
        this.imgCompare = el("img", { class: "fic-image fic-res-img", alt: "", draggable: "false" });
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
            this.imgResult, this.imgCompare, this.divider, this.labelCompare, this.labelResult, this.empty, this.nav,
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
        // Keys (R, F, Esc) and the wheel act while the image area has focus.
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

    contentSize() {
        return this.natural && this.results[this.index] ? this.natural : null;
    }

    layers() {
        // The original is stretched to the result's box if its size differs.
        return [this.imgResult, this.imgCompare];
    }

    layout() {
        const x = Math.round(this.stage.clientWidth * this.split);
        this.divider.style.left = `${x}px`;
        // Until the result has loaded its size is unknown: hide, don't flash.
        const shown = !!this.contentSize();
        for (const img of [this.imgResult, this.imgCompare]) img.style.visibility = shown ? "" : "hidden";
        super.layout();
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

app.registerExtension({
    name: "XenoForgeInpaintCanvas.InpaintResult",

    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_CLASS) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            const view = new ResultView();
            views.set(this, view);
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
