// XenoForge Lock View, frontend: two buttons that freeze zoom and position of
// the workflow area (the wheel, dragging the background, middle-button drag).
// Uses LGraphCanvas.allow_dragcanvas, which the wheel and drag handlers check.
// Nodes 2.0 forwards its wheel events to the same handler, so one switch
// covers both renderers.
// There is one lock, always for the workflow shown, and it is not saved. It is
// released when another workflow is shown and when the workflow has no Lock
// View node left: otherwise there would be no button to unlock it.
import { app } from "../../scripts/app.js";
import { el, iconButton } from "./forge_inpaint_canvas.js";

const NODE_CLASS = "XenoForgeLockView";
const WIDGET_TYPE = "XENOFORGE_LOCK_VIEW";
const BAR_HEIGHT = 40;
const BAR_MARGIN = 4;
const MIN_WIDTH = 240; // the whole title, in both renderers
const WIDGET_TOP = 2; // where ComfyUI starts the widgets of a node without sockets
const WIDGET_GAP = 4; // ComfyUI's gap below a widget
const RELEASE_DELAY = 300; // ms; undo and reload remove the nodes and create them again

let locked = false;
const bars = new Map(); // node -> LockBar

function setLocked(on) {
    locked = on;
    const canvas = app.canvas;
    if (canvas) {
        canvas.allow_dragcanvas = !on;
        // While locked the handler returns before its preventDefault, so
        // Ctrl + wheel would zoom the whole browser page.
        canvas.canvas?.removeEventListener("wheel", blockPageZoom);
        if (on) canvas.canvas?.addEventListener("wheel", blockPageZoom, { passive: false });
    }
    for (const bar of bars.values()) bar.refresh();
}

function blockPageZoom(e) {
    e.preventDefault();
}

// Only nodes of the workflow shown count (subgraphs included): ComfyUI keeps
// the workflows of all open tabs, and a node never placed has no graph.
function releaseIfUnused() {
    setTimeout(() => {
        const inWorkflow = (node) => node.graph && node.graph.rootGraph === app.graph?.rootGraph;
        if (locked && ![...bars.keys()].some(inWorkflow)) setLocked(false);
    }, RELEASE_DELAY);
}

// The view shows another graph. Entering or leaving a subgraph keeps the lock
// (same root graph), another workflow releases it.
function onSetGraph(e) {
    const { newGraph, oldGraph } = e.detail ?? {};
    if (locked && newGraph?.rootGraph !== oldGraph?.rootGraph) setLocked(false);
}

class LockBar {
    constructor() {
        this.btnLock = iconButton("lock", "Lock", "Lock zoom and position of the workflow area");
        this.btnUnlock = iconButton("lockOpen", "Unlock", "Unlock zoom and position of the workflow area");
        this.btnLock.addEventListener("click", () => setLocked(true));
        this.btnUnlock.addEventListener("click", () => setLocked(false));
        for (const b of [this.btnLock, this.btnUnlock]) {
            // The shared CSS hides labels in narrow panels; this node is always narrow.
            b.querySelector(".fic-label").style.display = "inline";
            b.style.flex = "1";
            b.style.justifyContent = "center";
        }
        this.root = el("div", { class: "fic-root" }, [el("div", { class: "fic-bar" }, [this.btnLock, this.btnUnlock])]);
        // As the Save Image bar: spare height in Nodes 2.0 stays transparent.
        Object.assign(this.root.style, { height: "auto", flex: "none", background: "transparent" });
        this.refresh();
    }

    refresh() {
        this.btnLock.disabled = locked;
        this.btnUnlock.disabled = !locked;
    }
}

app.registerExtension({
    name: "XenoForgeInpaintCanvas.LockView",

    setup() {
        app.canvas?.canvas?.addEventListener("litegraph:set-graph", onSetGraph);
    },

    nodeCreated(node) {
        if (node.constructor?.comfyClass !== NODE_CLASS) return;
        node.isVirtualNode = true; // as ComfyUI's Note: never sent with a run
        const bar = new LockBar();
        bars.set(node, bar);
        const widgetHeight = BAR_HEIGHT + 4 + 2 * BAR_MARGIN; // see save_node.js
        node.addDOMWidget("lock_view", WIDGET_TYPE, bar.root, {
            serialize: false,
            margin: BAR_MARGIN,
            getMinHeight: () => widgetHeight,
            getMaxHeight: () => widgetHeight,
        });
        // ComfyUI reserves a socket row and padding, which this node would show
        // as an empty strip below the bar: report the real size instead.
        const computeSize = node.computeSize;
        node.computeSize = function (...args) {
            const size = computeSize.apply(this, args);
            size[0] = Math.max(size[0], MIN_WIDTH);
            size[1] = WIDGET_TOP + widgetHeight + WIDGET_GAP;
            return size;
        };
        node.setSize(node.computeSize()); // a saved node gets its saved size afterwards
        const onRemoved = node.onRemoved;
        node.onRemoved = function (...args) {
            bars.delete(this);
            releaseIfUnused();
            return onRemoved?.apply(this, args);
        };
    },
});
