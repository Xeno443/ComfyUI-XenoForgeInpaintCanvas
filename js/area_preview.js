// Inpaint Area Preview: the part of the image that Inpaint Prepare cuts out,
// live while the mask is painted, without a run.
//
// The node follows its wire upstream to the nearest Inpaint Prepare (also
// inside a subgraph), reads Prepare's inputs the same way (canvas node or Load
// Image, Inpaint Size from Mask, plain values) and repeats the area rules
// (inpaint_area.js). Information only flows downstream: nothing is written to
// other nodes. If a value only exists during a run, the area of the last run
// is shown instead (Prepare reports it, ui key xf_area).
//
// Changes are found by looking: every CHECK_MS the inputs are read and
// compared, and only a change is calculated and drawn. This covers strokes,
// undo, widgets, wires, settings and both node renderers without hooking
// into other nodes.

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { el, ImageArea, canvasSource, maskSettings, viewUrl, loadImageElement } from "./forge_inpaint_canvas.js";
import { hardMaskLevel, inpaintArea, maskBox, sizeFromMask } from "./inpaint_area.js";

const NODE_CLASS = "XenoForgeInpaintAreaPreview";
const PREPARE = "XenoForgeInpaintPrepare";
const SIZE = "XenoForgeInpaintSizeFromMask";
const WIDGET_TYPE = "XENOFORGE_INPAINT_AREA_PREVIEW";
const CHECK_MS = 150;
const SUBGRAPH_INPUT = -10; // origin id of links that come from a subgraph's own inputs
const MODE_BYPASS = 4;
const MODE_NEVER = 2;
const MAX_HOPS = 100;
const SIZE_OUT = { width: 0, height: 1, context: 2 };
const SIZE_VALUES = ["megapixels", "padding", "shrink_large", "max_aspect", "multiple"];
const VALUE_NODES = new Set(["PrimitiveNode", "PrimitiveInt", "PrimitiveFloat", "PrimitiveBoolean", "PrimitiveString"]);

const views = new Map(); // node -> AreaView
const lastRuns = new Map(); // execution id of a Prepare node -> its xf_area info

class NotReady extends Error {} // nothing to show yet; message = hint
class NeedsRun extends Error {} // a value is only known during a run

// ---------- following wires ----------
// A place = { stack, node }: stack = the subgraph nodes around it, outermost first.

const classOf = (node) => node?.comfyClass ?? node?.constructor?.comfyClass ?? node?.type;
const nameOf = (node) => node.title || classOf(node);
const executionId = ({ stack, node }) => [...stack, node].map((n) => n.id).join(":");

// The subgraph nodes around `node`, or null if it isn't in the open workflow.
function stackOf(node, graph = app.rootGraph ?? app.graph, stack = []) {
    if (node.graph === graph) return stack;
    for (const n of graph?.nodes ?? []) {
        if (!n.subgraph || stack.length > 20) continue;
        const found = stackOf(node, n.subgraph, [...stack, n]);
        if (found) return found;
    }
    return null;
}

// What feeds an input: { stack, node, slot }, { value } for a value set on
// the outside of a subgraph, or null if nothing is connected.
function origin({ stack, node }, index) {
    let graph = node.graph;
    let linkId = node.inputs?.[index]?.link;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const link = linkId == null ? null : graph?.getLink?.(linkId);
        if (!link) return null;
        if (Number(link.origin_id) === SUBGRAPH_INPUT) {
            // out of the subgraph
            const outer = stack.at(-1);
            if (!outer) return null;
            const name = outer.subgraph.inputNode?.slots?.[link.origin_slot]?.name;
            const input = outer.inputs?.find((i) => i.name === name) ?? outer.inputs?.[link.origin_slot];
            stack = stack.slice(0, -1);
            graph = outer.graph;
            if (input?.link == null) {
                const widget = input && outer.getWidgetFromSlot?.(input);
                return widget ? { value: widget.value } : null;
            }
            linkId = input.link;
            continue;
        }
        const from = graph.getNodeById(link.origin_id);
        if (!from || from.mode === MODE_NEVER) return null;
        if (from.mode === MODE_BYPASS) {
            // as ComfyUI: the input in the same place first, else the first of the same type
            const type = from.outputs?.[link.origin_slot]?.type;
            const same = from.inputs?.[link.origin_slot];
            linkId = (same?.type === type ? same : from.inputs?.find((i) => i.type === type))?.link;
        } else if (from.subgraph) {
            // into the subgraph
            stack = [...stack, from];
            graph = from.subgraph;
            linkId = graph.outputNode?.slots?.[link.origin_slot]?.linkIds?.[0];
        } else if (classOf(from) === "Reroute") {
            linkId = from.inputs?.[0]?.link;
        } else {
            return { stack, node: from, slot: link.origin_slot };
        }
    }
    return null;
}

function inputOf(place, name) {
    const index = place.node.inputs?.findIndex((i) => i.name === name) ?? -1;
    return index < 0 ? null : origin(place, index);
}

// Nearest Inpaint Prepare upstream (breadth first).
function findPrepare(place) {
    const seen = new Set();
    let level = [place];
    while (level.length) {
        const next = [];
        for (const p of level) {
            for (let i = 0; i < (p.node.inputs?.length ?? 0); i++) {
                const from = origin(p, i);
                if (!from?.node) continue;
                const id = executionId(from);
                if (seen.has(id)) continue;
                seen.add(id);
                if (classOf(from.node) === PREPARE) return from;
                next.push(from);
            }
        }
        level = next;
    }
    return null;
}

// ---------- reading Prepare's inputs ----------

// A widget value; connected: from a value node, or from outside a subgraph.
function valueOf(place, name) {
    const input = place.node.inputs?.find((i) => i.name === name);
    if (input?.link != null) {
        const from = inputOf(place, name);
        if (from && "value" in from) return from.value;
        if (from && VALUE_NODES.has(classOf(from.node))) return from.node.widgets?.[0]?.value;
        throw new NeedsRun(from ? `${name} comes from "${nameOf(from.node)}"` : `${name} is not known`);
    }
    return place.node.widgets?.find((w) => w.name === name)?.value;
}

// Load Image: the file's picture and mask (also what ComfyUI's mask editor
// saved), loaded once. mask = 1 - alpha, as the Load Image node.
const files = new Map(); // file name -> { image, alpha, w, h } | { error } | {} while loading
const MAX_FILES = 4;

function fileSource(ref) {
    let f = files.get(ref);
    if (!f) {
        f = {};
        files.set(ref, f);
        while (files.size > MAX_FILES) files.delete(files.keys().next().value);
        (async () => {
            const url = viewUrl(ref);
            const [image, full] = await Promise.all([loadImageElement(`${url}&channel=rgb`), loadImageElement(url)]);
            const c = document.createElement("canvas");
            const w = (c.width = full.naturalWidth);
            const h = (c.height = full.naturalHeight);
            const ctx = c.getContext("2d");
            ctx.drawImage(full, 0, 0);
            const rgba = ctx.getImageData(0, 0, w, h).data;
            const alpha = new Uint8Array(w * h);
            for (let i = 0, j = 3; i < alpha.length; i++, j += 4) alpha[i] = 255 - rgba[j];
            Object.assign(f, { image, alpha, w, h });
        })().catch((err) => { f.error = err.message; });
    }
    if (f.error) throw new NotReady("The image could not be loaded");
    if (!f.alpha) throw new NotReady("Loading the image…");
    return f;
}

// The canvas node or Load Image behind an output, or null for other nodes.
function sourceOf(from) {
    if (!from?.node) return null;
    const canvas = canvasSource(from.node);
    if (canvas) {
        if (!canvas.alpha) throw new NotReady("No image loaded yet");
        return canvas;
    }
    if (classOf(from.node) !== "LoadImage") return null;
    const ref = from.node.widgets?.find((w) => w.name === "image")?.value;
    if (!ref) throw new NotReady("No image loaded yet");
    return fileSource(String(ref));
}

function imageOf(place) {
    const from = inputOf(place, "image");
    if (!from) throw new NotReady("Inpaint Prepare has no image");
    const source = from.slot === 0 ? sourceOf(from) : null;
    if (!source) throw new NeedsRun(from.node ? `the image comes from "${nameOf(from.node)}"` : "the image is not known");
    return source;
}

function maskOf(place, settings) {
    const from = inputOf(place, "mask");
    if (!from) throw new NotReady(`${nameOf(place.node)} has no mask`);
    const source = from.slot > 0 ? sourceOf(from) : null;
    if (!source) throw new NeedsRun(from.node ? `the mask comes from "${nameOf(from.node)}"` : "the mask is not known");
    const hard = from.slot === 1 && classOf(from.node) !== "LoadImage";
    return { alpha: source.alpha, w: source.w, h: source.h, level: hard ? hardMaskLevel(settings.hardMaskDrop) : 1, grey: !hard };
}

function sizeInputs(place, settings) {
    return { mask: maskOf(place, settings), values: Object.fromEntries(SIZE_VALUES.map((n) => [n, valueOf(place, n)])) };
}

// Everything the area depends on. Nothing is calculated here (runs every CHECK_MS).
function readInputs(prepare) {
    const settings = maskSettings();
    const image = imageOf(prepare);
    const mask = maskOf(prepare, settings);
    const read = {
        image, mask,
        blend_mode: valueOf(prepare, "blend_mode"),
        blend_pixels: valueOf(prepare, "blend_pixels"),
        grey_paste_back: settings.greyPasteBack,
        context: null,
    };
    for (const name of ["width", "height"]) {
        const from = inputOf(prepare, name);
        const bySize = from?.node && classOf(from.node) === SIZE;
        read[name] = bySize ? { ...sizeInputs(from, settings), out: from.slot } : valueOf(prepare, name);
    }
    const context = inputOf(prepare, "context_mask");
    if (context?.node && classOf(context.node) === SIZE) {
        if (context.slot !== SIZE_OUT.context) throw new NeedsRun("the context mask is not known");
        read.context = sizeInputs(context, settings);
    } else if (context) {
        throw new NeedsRun(context.node ? `the context mask comes from "${nameOf(context.node)}"` : "the context mask is not known");
    }
    for (const m of [mask, read.context?.mask]) {
        if (m && (m.w !== image.w || m.h !== image.h)) throw new NeedsRun("image and mask differ in size");
    }
    return read;
}

// Text that changes whenever the area or its picture can change.
const ids = new WeakMap(); // mask snapshot / image -> number
let lastId = 0;
function keyOf(read) {
    return JSON.stringify(read, (_k, v) => {
        if (v instanceof Uint8Array || v instanceof Element) {
            if (!ids.has(v)) ids.set(v, ++lastId);
            return v instanceof Element ? `${ids.get(v)} ${v.src} ${v.complete}` : ids.get(v);
        }
        return v;
    });
}

// -> { box, width, height }
function calculate(read) {
    const { image, mask, context, width, height, ...rest } = read;
    if (!maskBox(mask.alpha, mask.w, mask.h, mask.level)) throw new NotReady("Paint a mask to see the area");
    const sized = new Map(); // the same Size node usually feeds all three
    const bySize = (s) => {
        const key = `${keyOf(s.mask)} ${JSON.stringify(s.values)}`;
        if (!sized.has(key)) sized.set(key, sizeFromMask(s.mask, s.values));
        return sized.get(key);
    };
    const side = (v) => {
        if (v === null || typeof v !== "object") return Number(v);
        if (v.out === SIZE_OUT.width) return bySize(v).width;
        if (v.out === SIZE_OUT.height) return bySize(v).height;
        throw new NeedsRun("width / height are not known");
    };
    const target = { width: side(width), height: side(height) };
    return { box: inpaintArea(mask, context && bySize(context).context, { ...rest, ...target }), ...target };
}

// ---------- node ----------

class AreaView extends ImageArea {
    constructor(node) {
        super();
        this.node = node;
        this.key = null; // what is shown (see keyOf)
        this.size = null; // { w, h } of the area shown
        this.buildDom();
    }

    buildDom() {
        // Not .fic-image: that hides elements without a src.
        this.picture = el("canvas", { class: "fic-res-preview fic-res-img" });
        this.hint = el("div", { class: "fic-hint fic-area-hint" });
        this.readout = el("span", { class: "fic-box", title: "The area in image pixels → the size it is sampled at" });
        this.stage = el("div", { class: "fic-stage fic-res-stage", tabindex: "-1", "data-capture-wheel": "true" }, [this.picture, this.hint]);
        this.focusEl = this.stage;
        const bottomBar = this.buildBottomBar([this.readout]);
        this.root = this.buildRoot([this.stage, bottomBar]);
        this.bars = [bottomBar];

        const { root, stage } = this;
        // Keep pointer / menu events away from the workflow area.
        for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "dblclick"]) {
            root.addEventListener(type, (e) => e.stopPropagation());
        }
        root.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
        stage.addEventListener("pointerenter", () => stage.focus({ preventScroll: true }));
        stage.addEventListener("pointerleave", () => {
            if (!this.pan && !this.isMaximized() && document.activeElement === stage) stage.blur();
        });
        root.addEventListener("keydown", (e) => {
            if (!this.handleViewKey(e)) return;
            e.preventDefault();
            e.stopPropagation(); // ComfyUI's own R / F bindings
        });
        stage.addEventListener("dblclick", () => this.resetView());
        this.bindViewEvents();
        this.showHint("");
    }

    contentSize() { return this.size; }
    layers() { return [this.picture]; }
    copySource() { return this.size ? this.picture : null; }
    copyTitle() { return "Copy the area to the clipboard (PNG, Ctrl+C)"; }

    showHint(text) {
        this.size = null;
        this.picture.hidden = true;
        this.hint.hidden = false;
        this.hint.textContent = text;
        this.readout.textContent = "";
        this.setStatus("");
    }

    // The box cut out of the image. Outside the image: its edge pixels
    // repeated, as Prepare does.
    showArea(image, { x, y, w, h }, width, height, note) {
        const c = this.picture;
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        const iw = image.naturalWidth;
        const ih = image.naturalHeight;
        ctx.imageSmoothingEnabled = false;
        // [from, size in the image, to, size in the area]: before, image, after
        const spans = (start, len, limit) => [[0, 1, 0, -start], [0, limit, -start, limit], [limit - 1, 1, limit - start, start + len - limit]];
        for (const [sx, sw, dx, dw] of spans(x, w, iw)) {
            for (const [sy, sh, dy, dh] of spans(y, h, ih)) {
                if (dw > 0 && dh > 0) ctx.drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh);
            }
        }
        const same = this.size?.w === w && this.size?.h === h;
        this.size = { w, h };
        this.picture.hidden = false;
        this.hint.hidden = true;
        this.readout.textContent = width ? `Area ${w}×${h} → ${width}×${height}` : `Area ${w}×${h}`;
        this.setStatus(note || "");
        if (same) this.layout(); // keep zoom / pan
        else this.resetView();
    }

    // Read the inputs; calculate and draw only if something changed.
    check() {
        const stack = stackOf(this.node);
        if (!stack) return;
        let prepare = null, read = null, problem = null;
        try {
            prepare = findPrepare({ stack, node: this.node });
            if (!prepare) throw new NotReady("Connect an output that comes after Inpaint Prepare");
            read = readInputs(prepare);
        } catch (err) {
            problem = err;
        }
        const run = prepare && lastRuns.get(executionId(prepare));
        let image = null; // for the last run's area
        if (problem instanceof NeedsRun) try { image = imageOf(prepare); } catch { /* unknown too */ }
        const key = problem ? `${problem.message} ${run?.mask?.filename} ${keyOf(image?.image ?? null)}` : keyOf(read);
        if (key === this.key) return;
        this.key = key;
        try {
            if (problem) throw problem;
            const { box, width, height } = calculate(read);
            this.showArea(read.image.image, box, width, height);
        } catch (err) {
            if (err instanceof NeedsRun) this.showLastRun(image, run, err.message);
            else if (err instanceof NotReady) this.showHint(err.message);
            else {
                console.error("[XenoForge Inpaint Area Preview]", err);
                this.showHint(`Preview failed: ${err.message}`);
            }
        }
    }

    // Not known without a run: the area of the last one, if its image is here.
    showLastRun(image, run, reason) {
        if (run && image && image.w === run.img_w && image.h === run.img_h) {
            this.showArea(image.image, run, 0, 0, `From the last run: ${reason}`);
        } else {
            this.showHint(`No live preview: ${reason}.${image ? " Shown after a run." : ""}`);
        }
    }
}

setInterval(() => {
    if (document.hidden) return;
    for (const view of views.values()) view.check();
}, CHECK_MS);

app.registerExtension({
    name: "XenoForgeInpaintCanvas.InpaintAreaPreview",

    setup() {
        api.addEventListener("executed", ({ detail }) => {
            const info = detail?.output?.xf_area?.[0];
            if (info) lastRuns.set(String(detail.node), info);
        });
    },

    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_CLASS) return;
        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            const view = new AreaView(this);
            views.set(this, view);
            const onRemoved = this.onRemoved;
            this.onRemoved = function () {
                views.delete(this);
                return onRemoved?.apply(this, arguments);
            };
            const widget = this.addDOMWidget("area_view", WIDGET_TYPE, view.root, {
                serialize: false,
                getMinHeight: () => 200,
            });
            widget.serialize = false; // display only: not in widgets_values
            const [w, h] = this.size;
            this.setSize([Math.max(w, 400), Math.max(h, 460)]);
            return r;
        };
    },
});
