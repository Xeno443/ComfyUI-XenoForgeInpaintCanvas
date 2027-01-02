// XenoForge Inpaint Canvas - a Forge-style inpaint canvas inside a ComfyUI node.
//
// Image in (upload / drop / paste), brush + eraser, undo/redo, clear, wheel
// zoom at the cursor, right-drag pan, re-center, maximize, paint-bucket fill,
// "Send to Inpaint Canvas" on image nodes. The canvas is a DOM widget on the
// node's socketless "mask" STRING input (widgetType FORGE_INPAINT_CANVAS); the
// same element is shown by the classic renderer and by Nodes 2.0.
//
// Data flow: the image is re-encoded to PNG and uploaded to
// input/xenoforge-inpaint-canvas/ when it is loaded; its filename goes into the
// hidden "image" widget. The mask (RGBA PNG, mask = alpha) is uploaded by the
// widget's serializeValue when the workflow is queued and the mask changed.

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { maskBox } from "./inpaint_area.js";

const TAG = "[XenoForge Inpaint Canvas]";
const NODE_CLASS = "XenoForgeInpaintCanvas";
// Node class -> editor class. Variants (e.g. automask.js) add themselves via
// registerEditorClass(); all of them share the widget type, send-to, settings.
const editorClasses = new Map();
const WIDGET_TYPE = "FORGE_INPAINT_CANVAS";
const SUBFOLDER = "xenoforge-inpaint-canvas";
const API_BASE = "/xenoforge-inpaint-canvas"; // this pack's server routes
const DEFAULT_UNDO_STEPS = 16;
const MAX_UNDO_STEPS = 50;
// Keyboard focus target of the image area.
// true (fix, 2026-12-08): an invisible read-only <textarea> inside the image
//   area takes focus. Comfy's workflow undo listens on window in the capture
//   phase (changeTracker.ts) - stopPropagation cannot stop it - but it skips
//   keys while an INPUT / TEXTAREA has focus. Without this, Ctrl+Z / Ctrl+Y
//   in the canvas also undid the workflow (e.g. unloaded the image).
// false (old behaviour, for reverting): the image area <div> itself
//   (tabindex -1) takes focus.
const FOCUS_SINK = true;
const ZOOM_MIN = 0.25; // relative to "fit"
const MAX_PIXEL_SCALE = 16; // max zoom: one image pixel = 16 CSS px

const SETTING_COLOR = "XenoForgeInpaintCanvas.MaskColor";
const SETTING_OPACITY = "XenoForgeInpaintCanvas.MaskOpacity";
const SETTING_STYLE = "XenoForgeInpaintCanvas.MaskStyle";
const SETTING_BOX = "XenoForgeInpaintCanvas.MaskBox";
const SETTING_BOX_COLOR = "XenoForgeInpaintCanvas.MaskBoxColor";
const SETTING_UNDO = "XenoForgeInpaintCanvas.UndoSteps";
const SETTING_SEND_BUTTON = "XenoForgeInpaintCanvas.SendButton";
const SETTING_REQUIRE_MASK = "XenoForgeInpaintCanvas.RequireMask";
const SETTING_HARD_MASK_DROP = "XenoForgeInpaintCanvas.HardMaskDrop";
const SETTING_GREY_PASTE_BACK = "XenoForgeInpaintCanvas.GreyPasteBack";
const PREPARE_NODE_CLASS = "XenoForgeInpaintPrepare";
const SEND_LABEL = "Send to Inpaint Canvas";
// After a run, until the result is sent back (button or node menu).
const SEND_PENDING_LABEL = `⚠ ${SEND_LABEL}`;
// Core nodes that get the send button.
const SEND_BUTTON_NODES = new Set(["PreviewImage", "SaveImage", "XenoForgeSaveImage"]);
const CHECKER_SIZE = 10; // image px per square (as Forge Neo)
const DEFAULT_COLOR = "ff3c3c";
const DEFAULT_OPACITY = 50;
const DEFAULT_BOX_COLOR = "ffd400";

const editors = new WeakMap(); // node -> CanvasEditor

// Session memory of editor states (see CanvasEditor.saveSession): survives
// Comfy's graph reloads (workflow undo, tab switch), not a page reload.
const SESSION_MAX = 8; // canvases remembered (each holds its undo snapshots)
const sessionStates = new Map(); // sessionKey -> { w, h, history, historyIndex, maskRef, maskDirty }
const sessionKey = (nodeId, imageRef) => `${nodeId}|${imageRef}`;
const liveEditors = new Set(); // for settings changes

// Mask overlay look (display only: the mask output uses only the alpha).
// style: "solid" | "checker" (selected colour, dark / light) | "checker-bw" (Neo)
const overlay = { color: `#${DEFAULT_COLOR}`, opacity: DEFAULT_OPACITY / 100, style: "solid" };
let checkerTile = null; // cached pattern source for the current colour / style

// Two shades of the colour: mixed with black (40 % colour) and with white
// (60 % of the way to white). Both mixes stay within 0..255 for any input
// and differ by >= 153 per channel.
function checkerColors() {
    if (overlay.style === "checker-bw") return ["#000000", "#ffffff"];
    const n = parseInt(overlay.color.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    const hex = (a) => `#${a.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
    return [hex(ch.map((v) => v * 0.4)), hex(ch.map((v) => v + (255 - v) * 0.6))];
}

function getCheckerTile() {
    if (!checkerTile) {
        const [dark, light] = checkerColors();
        const c = document.createElement("canvas");
        c.width = c.height = CHECKER_SIZE * 2;
        const t = c.getContext("2d");
        t.fillStyle = light;
        t.fillRect(0, 0, c.width, c.height);
        t.fillStyle = dark;
        t.fillRect(CHECKER_SIZE, 0, CHECKER_SIZE, CHECKER_SIZE);
        t.fillRect(0, CHECKER_SIZE, CHECKER_SIZE, CHECKER_SIZE);
        checkerTile = c;
    }
    return checkerTile;
}

// Paint style for a mask context: the colour, or the checkerboard pattern
// (anchored at image pixel 0,0, so strokes line up).
function overlayFill(ctx) {
    return overlay.style === "solid" ? overlay.color : ctx.createPattern(getCheckerTile(), "repeat");
}

function refreshOverlay() {
    checkerTile = null;
    for (const ed of liveEditors) ed.recolor();
}

function setOverlayStyle(v) {
    overlay.style = ["solid", "checker", "checker-bw"].includes(v) ? v : "solid";
    refreshOverlay();
}

// Comfy's colour setting stores "rrggbb" or "rrggbbaa", without "#".
function parseColor(v, fallback = DEFAULT_COLOR) {
    const m = /^#?([0-9a-f]{6})/i.exec(String(v ?? ""));
    return `#${m ? m[1] : fallback}`;
}

function setOverlayColor(v) {
    overlay.color = parseColor(v);
    refreshOverlay();
}

// Rectangle around the whole mask (settings; display only).
const boxFrame = { show: true, color: `#${DEFAULT_BOX_COLOR}` };

function setBoxFrame(changes) {
    Object.assign(boxFrame, changes);
    for (const ed of liveEditors) ed.updateBoxFrame();
}

const undoConfig = { steps: DEFAULT_UNDO_STEPS };

function setUndoSteps(v) {
    const n = Math.round(Number(v));
    undoConfig.steps = Number.isFinite(n) ? Math.max(1, Math.min(MAX_UNDO_STEPS, n)) : DEFAULT_UNDO_STEPS;
    for (const ed of liveEditors) ed.trimHistory();
}

function setOverlayOpacity(v) {
    const n = Number(v);
    overlay.opacity = Math.max(0, Math.min(100, Number.isFinite(n) ? n : DEFAULT_OPACITY)) / 100;
    for (const ed of liveEditors) ed.applyOpacity();
}

// ---------- helpers ----------

function el(tag, attrs, children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (k === "text") e.textContent = v;
        else e.setAttribute(k, v);
    }
    for (const c of children || []) e.appendChild(c);
    return e;
}

// Lucide icons (ISC licence, text in LICENSE) - the set the
// frontend itself uses (e.g. Save 3D's menu bar).
const ICONS = {
    brush: '<path d="m9.06 11.9 8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08"/><path d="M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z"/>',
    eraser: '<path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/>',
    redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
    center: '<circle cx="12" cy="12" r="10"/><path d="M22 12h-4"/><path d="M6 12H2"/><path d="M12 6V2"/><path d="M12 22v-4"/>',
    maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    toOriginal: '<path d="M3 19V5"/><path d="m13 6-6 6 6 6"/><path d="M7 12h14"/>', // arrow-left-to-line
    image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
    map: '<circle cx="12" cy="4.5" r="2.5"/><path d="m10.2 6.3-3.9 3.9"/><circle cx="4.5" cy="12" r="2.5"/><path d="M7 12h10"/><circle cx="19.5" cy="12" r="2.5"/><path d="m13.8 17.7 3.9-3.9"/><circle cx="12" cy="19.5" r="2.5"/>', // waypoints
    layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    lockOpen: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
    save: '<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"/><path d="M7 3v4a1 1 0 0 0 1 1h7"/>',
    folderOpen: '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
};

// Panel button: icon + label; the label hides when the panel is narrow (CSS
// container query), like Save 3D's menu bar.
function iconButton(iconName, label, title) {
    const b = el("button", { type: "button", class: "fic-btn", title, "aria-label": label });
    b.innerHTML =
        `<svg class="fic-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ` +
        `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[iconName]}</svg>`;
    b.appendChild(el("span", { class: "fic-label", text: label }));
    return b;
}

// Native node widget that is UI only: not in the prompt (options.serialize)
// and not in widgets_values (widget.serialize), so the node's saved inputs
// and older workflows are unaffected. Values worth keeping go to node.properties.
function addUiWidget(node, type, name, value, callback, options = {}) {
    const w = node.addWidget(type, name, value, callback, { ...options, serialize: false });
    w.serialize = false;
    return w;
}

// Int slider like core's INT inputs with display "slider" (useIntWidget.ts),
// including Comfy's "disable sliders" setting.
function addUiIntSlider(node, name, value, min, max, onChange) {
    const sliders = !app.extensionManager?.setting?.get("Comfy.DisableSliders");
    const w = addUiWidget(node, sliders ? "slider" : "number", name, value, (v) => {
        w.value = Math.max(min, Math.min(max, Math.round(Number(v))));
        onChange(w.value);
    }, { min, max, step: 10, step2: 1, precision: 0 });
    return w;
}

function canvasToBlob(canvas) {
    return new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("could not encode PNG"))), "image/png"),
    );
}

// "sub/name.png [input]" -> { filename, subfolder, type }
function parseRef(ref) {
    const m = ref.trim().match(/^(.*?)(?: \[(\w+)\])?$/);
    const path = m[1];
    const i = path.lastIndexOf("/");
    return { filename: path.slice(i + 1), subfolder: i >= 0 ? path.slice(0, i) : "", type: m[2] || "input" };
}

function viewUrl(ref) {
    const { filename, subfolder, type } = parseRef(ref);
    const params = new URLSearchParams({ filename, subfolder, type, rand: String(Math.random()) });
    return api.apiURL(`/view?${params}`);
}

function loadImageElement(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error(`could not load ${src}`));
        img.src = src;
    });
}

async function uploadBlob(blob, name) {
    const body = new FormData();
    body.append("image", blob, name);
    body.append("type", "input");
    body.append("subfolder", SUBFOLDER);
    const res = await api.fetchApi("/upload/image", { method: "POST", body });
    if (res.status !== 200) throw new Error(`upload failed: ${res.status} ${await res.text().catch(() => "")}`);
    const data = await res.json();
    const sub = data.subfolder ? `${data.subfolder}/` : "";
    return `${sub}${data.name} [${data.type || "input"}]`;
}

// The image a node shows (output preview or loaded image), as
// { filename, subfolder, type }, or null. Picks the image selected in the
// node's grid (imageIndex) or the one under the pointer (overIndex).
function nodeImageRef(node) {
    // Our own nodes with their own display (inpaint_result.js) say themselves.
    if (node.ficImageRef) return node.ficImageRef();
    const idx = node.imageIndex ?? node.overIndex ?? 0;
    const outputs = app.nodeOutputs?.[String(node.id)]?.images || node.images;
    const out = outputs?.[idx] ?? outputs?.[0];
    if (out?.filename) return { filename: out.filename, subfolder: out.subfolder || "", type: out.type || "output" };
    const img = node.imgs?.[idx] ?? node.imgs?.[0];
    if (img?.src) {
        const u = new URL(img.src, location.href);
        const filename = u.searchParams.get("filename");
        if (filename) return { filename, subfolder: u.searchParams.get("subfolder") || "", type: u.searchParams.get("type") || "input" };
    }
    return null;
}

let lastUsedEditor = null; // canvas the pointer / focus was in last

// Canvas nodes of the open workflow (root graph; not inside subgraphs yet).
function canvasTargets(exceptNode) {
    return [...liveEditors].filter((ed) => ed.node !== exceptNode && app.graph?.getNodeById?.(ed.node.id) === ed.node);
}

// The node an input is connected to (same graph), or null. Not
// node.getInputNode(): on a subgraph node the frontend overrides
// getInputLink(i) to read the subgraph's *output* slot i, which throws for
// inputs past the number of outputs.
function inputOrigin(node, slot) {
    const id = node.inputs?.[slot]?.link;
    if (id == null) return null;
    const link = node.graph?.getLink?.(id);
    return link ? node.graph.getNodeById(link.origin_id) : null;
}

// Canvas nodes that feed (directly or through other nodes) into `node`.
function upstreamEditors(node, targets) {
    const byNode = new Map(targets.map((ed) => [ed.node, ed]));
    const found = [];
    const seen = new Set([node]);
    const queue = [node];
    while (queue.length) {
        const n = queue.shift();
        for (let i = 0; i < (n.inputs?.length || 0); i++) {
            const up = inputOrigin(n, i);
            if (!up || seen.has(up)) continue;
            seen.add(up);
            if (byNode.has(up)) found.push(byNode.get(up));
            queue.push(up);
        }
    }
    return found;
}

// The image of the canvas that feeds `node` (or the only canvas), as a loaded
// <img>, or null. Used by Inpaint Result's live preview.
function upstreamCanvasImage(node) {
    const targets = canvasTargets(node);
    const upstream = upstreamEditors(node, targets);
    const ed = upstream[0] ?? (targets.length === 1 ? targets[0] : null);
    const img = ed?.image;
    return img?.complete && img.naturalWidth ? img : null;
}

// Where an image from `node` goes: `direct` = the single upstream canvas (send
// without asking), else `ordered` = all canvases, upstream ones first.
function resolveTargets(node) {
    const targets = canvasTargets(node);
    const upstream = upstreamEditors(node, targets);
    if (upstream.length === 1) return { direct: upstream[0], ordered: targets };
    const rest = targets.filter((ed) => !upstream.includes(ed));
    return { direct: targets.length === 1 ? targets[0] : null, ordered: [...upstream, ...rest] };
}

// Menu labels: node title; "#id" only where titles repeat.
function editorLabels(editors) {
    const title = (ed) => ed.node.title || "XenoForge Inpaint Canvas";
    const count = new Map();
    for (const ed of editors) count.set(title(ed), (count.get(title(ed)) || 0) + 1);
    return editors.map((ed) => (count.get(title(ed)) > 1 ? `${title(ed)} #${ed.node.id}` : title(ed)));
}

function toast(severity, detail) {
    app.extensionManager?.toast?.add({ severity, summary: "XenoForge Inpaint Canvas", detail, life: 4000 });
}

function getSetting(id, fallback) {
    const v = app.extensionManager?.setting?.get(id);
    return v === undefined || v === null ? fallback : v;
}

// ---------- shortcuts (Settings > XenoForge > Shortcuts) ----------
// Letters only (work on any keyboard layout). Active only while the pointer
// is over an image area. If two actions share a key, the first in this list
// wins (the key handlers check in this order) and a toast warns.
// Fixed, not listed: Ctrl+C (copy image), Ctrl+V (paste), Ctrl+A, Esc,
// Shift (temporary eraser), Ctrl/Ctrl+Shift + click (fill / erase area).
const KEY_SETTINGS = [
    { action: "eraser", name: "Eraser on/off", def: "E", ctrl: false },
    { action: "brushSize", name: "Brush size (hold + mouse wheel)", def: "W", ctrl: false },
    { action: "brushOpacity", name: "Brush opacity (hold + mouse wheel)", def: "A", ctrl: false },
    { action: "center", name: "Center image (also Inpaint Result)", def: "R", ctrl: false },
    { action: "maximize", name: "Maximize (also Inpaint Result)", def: "F", ctrl: false },
    { action: "undo", name: "Undo: Ctrl + (Ctrl + Shift + it = redo)", def: "Z", ctrl: true },
    { action: "redo", name: "Redo: Ctrl +", def: "Y", ctrl: true },
    { action: "clear", name: "Clear mask: Ctrl +", def: "X", ctrl: true },
].map((s) => ({ ...s, id: `XenoForgeInpaintCanvas.Key.${s.action[0].toUpperCase()}${s.action.slice(1)}` }));
const SETTING_KEY_RESET = "XenoForgeInpaintCanvas.Key.Reset";
const KEY_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
const CTRL_KEY_LETTERS = KEY_LETTERS.filter((l) => !"ACV".includes(l)); // select all / copy / paste stay

// The key of an action, lower case (as KeyboardEvent.key.toLowerCase()).
function shortcutKey(action) {
    const s = KEY_SETTINGS.find((x) => x.action === action);
    const v = getSetting(s.id, s.def);
    return (typeof v === "string" && /^[A-Za-z]$/.test(v) ? v : s.def).toLowerCase();
}

// Toast for keys used twice in the same group (plain / Ctrl).
let shortcutCheckPending = false;
function scheduleShortcutCheck() {
    if (shortcutCheckPending) return;
    shortcutCheckPending = true;
    setTimeout(() => {
        shortcutCheckPending = false;
        for (const ctrl of [false, true]) {
            const byKey = new Map();
            for (const s of KEY_SETTINGS.filter((x) => x.ctrl === ctrl)) {
                const k = shortcutKey(s.action).toUpperCase();
                byKey.set(k, [...(byKey.get(k) || []), s.name.split(/[:(]/)[0].trim()]);
            }
            for (const [k, names] of byKey) {
                if (names.length > 1) toast("warn", `Shortcut ${ctrl ? "Ctrl+" : ""}${k} is used ${names.length} times (${names.join(", ")}) - only "${names[0]}" works.`);
            }
        }
    }, 0);
}

function shortcutSettings() {
    const settings = KEY_SETTINGS.map((s) => ({
        id: s.id,
        category: ["XenoForge", "Inpaint Canvas: Shortcuts", s.name],
        name: s.name,
        tooltip: `Default: ${s.ctrl ? "Ctrl+" : ""}${s.def}. Works while the pointer is over the image area. Letters only, so any keyboard layout works.`,
        type: "combo",
        options: s.ctrl ? CTRL_KEY_LETTERS : KEY_LETTERS,
        defaultValue: s.def,
        onChange: scheduleShortcutCheck,
    }));
    // A button, not a value (custom-rendered setting entry).
    settings.push({
        id: SETTING_KEY_RESET,
        category: ["XenoForge", "Inpaint Canvas: Shortcuts", "~Reset"],
        name: "Reset shortcuts to default",
        type: () => {
            const b = document.createElement("button");
            b.type = "button";
            b.textContent = "Reset to default";
            b.className = "p-button p-component p-button-secondary p-button-sm";
            b.addEventListener("click", async () => {
                const store = app.extensionManager?.setting;
                for (const s of KEY_SETTINGS) await store?.set(s.id, s.def);
                toast("success", "Shortcuts reset to default.");
            });
            return b;
        },
        defaultValue: false,
    });
    return settings;
}

// ---------- cleanup (Settings > XenoForge > Canvas files) ----------
// Deletes the canvas' own old uploads in input/xenoforge-inpaint-canvas/
// (server route in cleanup.py). Files the open workflows use are kept.

const SETTING_CLEANUP_DAYS = "XenoForgeInpaintCanvas.CleanupDays";
const SETTING_CLEANUP_RUN = "XenoForgeInpaintCanvas.CleanupRun";
const OWN_FILE_IN_JSON = /xenoforge-inpaint-canvas\/((?:image|mask)-\d+(?: \(\d+\))?\.png)/g;

// File names (no folder) of canvas files the open workflows refer to: the
// current graph (subgraphs included), every open workflow tab the frontend
// exposes, and the unsaved canvas states kept for undo / tab switches.
function filesInUse() {
    const keep = new Set();
    const scan = (value) => {
        if (!value) return;
        const text = typeof value === "string" ? value : JSON.stringify(value);
        for (const m of text.matchAll(OWN_FILE_IN_JSON)) keep.add(m[1]);
    };
    try { scan(app.graph?.serialize?.()); } catch { /* keep going */ }
    try {
        for (const w of app.extensionManager?.workflow?.openWorkflows ?? []) {
            scan(w?.activeState ?? w?.changeTracker?.activeState);
        }
    } catch { /* not exposed by this frontend */ }
    for (const s of sessionStates.values()) scan(s.maskRef);
    for (const ed of liveEditors) { scan(ed.imageRef); scan(ed.maskRef); }
    return [...keep];
}

async function cleanupRequest(dryRun) {
    const days = Number(getSetting(SETTING_CLEANUP_DAYS, 7)) || 7;
    const res = await api.fetchApi(`${API_BASE}/cleanup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ days, keep: filesInUse(), dry_run: dryRun }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
    return { ...data, days };
}

function cleanupSettings() {
    return [
        {
            id: SETTING_CLEANUP_DAYS,
            category: ["XenoForge", "Inpaint Canvas: Canvas files", "Age"],
            name: "Clean up: canvas files older than (days)",
            tooltip: "Every loaded image and every changed mask is saved as a PNG in input/xenoforge-inpaint-canvas/. \"Clean up now\" deletes the ones older than this. Files used by the open workflows are kept.",
            type: "number",
            attrs: { min: 1, max: 3650, step: 1 },
            defaultValue: 7,
        },
        {
            id: SETTING_CLEANUP_RUN,
            category: ["XenoForge", "Inpaint Canvas: Canvas files", "~Run"],
            name: "Delete old canvas files",
            type: () => {
                const b = document.createElement("button");
                b.type = "button";
                b.textContent = "Clean up now…";
                b.className = "p-button p-component p-button-secondary p-button-sm";
                b.addEventListener("click", async () => {
                    b.disabled = true;
                    try {
                        const probe = await cleanupRequest(true);
                        if (!probe.count) {
                            toast("info", `No canvas files older than ${probe.days} days.`);
                            return;
                        }
                        const mb = (probe.bytes / 1048576).toFixed(1);
                        const ok = window.confirm(
                            `Delete ${probe.count} canvas files older than ${probe.days} days (${mb} MB) from input/xenoforge-inpaint-canvas/?\n\n`
                            + "Files used by the open workflows are kept. Other saved workflows that use the deleted files open without their image / mask.",
                        );
                        if (!ok) return;
                        const done = await cleanupRequest(false);
                        toast(done.deleted === done.count ? "success" : "warn",
                            `Deleted ${done.deleted} of ${done.count} canvas files.`);
                    } catch (err) {
                        toast("error", `Clean up failed: ${err.message}`);
                    } finally {
                        b.disabled = false;
                    }
                });
                return b;
            },
            defaultValue: false,
        },
    ];
}

// Send button on Preview / Save Image: the single upstream canvas (or the only
// canvas) -> send; otherwise a small menu at the pointer (fallback without a
// pointer event: the canvas used last).
function onSendButton(node, event) {
    const ref = nodeImageRef(node);
    if (!ref) return toast("warn", node.ficNoImageText ?? "This node shows no image yet - run the workflow first.");
    const { direct, ordered } = resolveTargets(node);
    if (!ordered.length) return toast("warn", "No XenoForge Inpaint Canvas node in this workflow.");
    if (direct) return sendTo(direct, ref, node);
    const Menu = globalThis.LiteGraph?.ContextMenu;
    if (Menu && event) {
        const labels = editorLabels(ordered);
        new Menu(
            ordered.map((ed, i) => ({ content: labels[i], callback: () => sendTo(ed, ref, node) })),
            { event, title: SEND_LABEL },
        );
        return;
    }
    sendTo(ordered.includes(lastUsedEditor) ? lastUsedEditor : ordered[0], ref, node);
}

function sendTo(editor, ref, sourceNode) {
    setSendPending(sourceNode, false);
    return editor.loadFromRef(ref);
}

// Send button label: "⚠ Send to Inpaint Canvas" while the node shows a result
// that was not sent back yet. (The button widget has no colour option; its
// label works in both renderers.)
function setSendPending(node, pending) {
    node?.ficOnSendPending?.(pending); // own nodes can show more (Inpaint Result)
    const w = node?.widgets?.find((x) => x.ficSendButton);
    if (!w) return;
    const label = pending ? SEND_PENDING_LABEL : SEND_LABEL;
    if (w.label === label) return;
    w.label = label;
    node.setDirtyCanvas?.(true, true);
}

function addSendButton(node) {
    const w = node.addWidget("button", SEND_LABEL, null, (_v, _canvas, _node, _pos, event) => onSendButton(node, event ?? globalThis.event), { serialize: false });
    w.label = SEND_LABEL;
    w.serialize = false; // not part of the workflow: loads cleanly without this pack
    w.hidden = true; // shown by updateSendButtons if the workflow has a canvas node
    w.ficSendButton = true;
    scheduleSendButtonUpdate();
}

// Send buttons are shown only if the setting is on and the open workflow has
// a canvas node. Re-checked whenever a canvas or button node is created or
// removed (also covers workflow load / tab switch: all nodes are recreated).
function updateSendButtons() {
    const visible = getSetting(SETTING_SEND_BUTTON, true) !== false && canvasTargets(null).length > 0;
    for (const node of app.graph?.nodes || []) {
        const w = node.widgets?.find((x) => x.ficSendButton);
        if (w && w.hidden !== !visible) {
            w.hidden = !visible;
            node.setDirtyCanvas?.(true, true);
        }
    }
}

// Deferred: nodeCreated / onRemoved run before the node is in / out of the graph.
let sendButtonUpdatePending = false;
function scheduleSendButtonUpdate() {
    if (sendButtonUpdatePending) return;
    sendButtonUpdatePending = true;
    setTimeout(() => {
        sendButtonUpdatePending = false;
        updateSendButtons();
    }, 0);
}

// A real text field has focus (not our own focus sink, see FOCUS_SINK).
function isTextInput(e) {
    if (!e || e.classList?.contains("fic-keys")) return false;
    return e.tagName === "INPUT" || e.tagName === "TEXTAREA" || e.isContentEditable;
}

// ---------- fill (ported from ForgeNeo-inpaintFill, MIT) ----------
//   Ctrl + click         fill the connected unpainted area under the pointer,
//                        bounded by strokes and the image border
//   Ctrl + Shift + click erase the connected painted area (also Ctrl + click
//                        while the eraser is active)
//   macOS: Cmd instead of Ctrl (Ctrl + click is a right click there)

const FILL_WALL_ALPHA = 32; // mask pixels at least this opaque (0-255) bound a fill
const FILL_GROW = 2; // the fill grows this many px into the strokes' soft edges
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || "");

function fillModifier(e) {
    return IS_MAC ? e.metaKey : e.ctrlKey;
}

// 4-connected flood fill from (sx, sy) over pixels that are painted (erase)
// or unpainted (fill), like the start pixel. Uint8Array region (1 = in), or null.
function floodRegion(alpha, w, h, sx, sy, painted) {
    const inside = painted ? (i) => alpha[i] >= FILL_WALL_ALPHA : (i) => alpha[i] < FILL_WALL_ALPHA;
    const start = sy * w + sx;
    if (!inside(start)) return null;
    const region = new Uint8Array(w * h);
    const stack = new Int32Array(w * h);
    let sp = 0;
    region[start] = 1;
    stack[sp++] = start;
    while (sp > 0) {
        const i = stack[--sp];
        const x = i % w;
        if (x > 0 && !region[i - 1] && inside(i - 1)) { region[i - 1] = 1; stack[sp++] = i - 1; }
        if (x < w - 1 && !region[i + 1] && inside(i + 1)) { region[i + 1] = 1; stack[sp++] = i + 1; }
        if (i >= w && !region[i - w] && inside(i - w)) { region[i - w] = 1; stack[sp++] = i - w; }
        if (i < w * (h - 1) && !region[i + w] && inside(i + w)) { region[i + w] = 1; stack[sp++] = i + w; }
    }
    return region;
}

// Square dilation by r px (separable max): closes the seam along soft stroke edges.
function growRegion(region, w, h, r) {
    if (r <= 0) return region;
    const tmp = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
            if (!region[row + x]) continue;
            for (let dx = Math.max(0, x - r); dx <= Math.min(w - 1, x + r); dx++) tmp[row + dx] = 1;
        }
    }
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (!tmp[y * w + x]) continue;
            for (let dy = Math.max(0, y - r); dy <= Math.min(h - 1, y + r); dy++) out[dy * w + x] = 1;
        }
    }
    return out;
}

function regionCanvas(region, w, h) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    const data = ctx.createImageData(w, h);
    for (let i = 0; i < region.length; i++) if (region[i]) data.data[i * 4 + 3] = 255;
    ctx.putImageData(data, 0, 0);
    return c;
}

// ---------- mask box readout ----------

const boxCache = new WeakMap(); // undo snapshot -> box (snapshots are never changed)

// ---------- zoomable image area (shared: canvas, Inpaint Result) ----------

// Image area with layered elements: fitted, wheel zoom at the cursor,
// right-drag pan, R = re-center, F = maximize (Esc leaves), and a bottom bar
// (info + status | Center, Maximize) styled like Save 3D's menu bar.
// Subclasses build the DOM - this.root (buildRoot), this.stage,
// this.bars, this.focusEl, the bottom bar (buildBottomBar) - then call
// bindViewEvents(), and implement contentSize() / layers(); afterLayout(),
// canPan() and onPanStart() are optional hooks.
class ImageArea {
    constructor() {
        this.zoom = 1; // relative to "fit"
        this.panX = 0; // CSS px offset from centered
        this.panY = 0;
        this.view = null; // last layout: { base, left, top, dw, dh }
        this.pan = null; // active right-drag
    }

    // ----- hooks -----
    copySource() { return null; } // loaded <img> or <canvas> the Copy button copies, or null
    copyTitle() { return "Copy the image to the clipboard (PNG, Ctrl+C)"; }
    contentSize() { return null; } // { w, h } in image px, or null
    layers() { return []; } // elements placed in the content box
    afterLayout() {}
    canPan() { return !!this.contentSize(); }
    onPanStart() {}

    // ----- DOM -----

    buildBottomBar(infoChildren) {
        this.btnCopy = iconButton("copy", "Copy", this.copyTitle());
        this.btnCenter = iconButton("center", "Center", "");
        this.btnMax = iconButton("maximize", "Maximize", "");
        this.status = el("span", { class: "fic-status" });
        return el("div", { class: "fic-bar fic-bottom" }, [
            el("div", { class: "fic-info" }, [...infoChildren, this.status]),
            el("div", { class: "fic-group" }, [this.btnCopy, this.btnCenter, this.btnMax]),
        ]);
    }

    // Manual popover: showPopover() lifts the area into the browser's top
    // layer (maximize) without moving it in the DOM; the CSS keeps it as a
    // normal element while closed.
    buildRoot(children) {
        return el("div", { class: "fic-root", popover: "manual" }, children);
    }

    bindViewEvents() {
        const { root, stage } = this;
        // Wheel: only the image area keeps it; the bars swallow it too (as Save
        // 3D's), so it doesn't zoom the workflow area while over a button.
        stage.addEventListener("wheel", (e) => { e.stopPropagation(); this.onWheel(e); }, { passive: false });
        for (const bar of this.bars) bar.addEventListener("wheel", (e) => e.stopPropagation());
        // Right-drag = pan (anywhere in the image area).
        stage.addEventListener("pointerdown", (e) => this.startPan(e));
        stage.addEventListener("pointermove", (e) => this.movePan(e));
        stage.addEventListener("pointerup", (e) => this.endPan(e));
        stage.addEventListener("pointercancel", (e) => this.endPan(e));
        root.addEventListener("toggle", (e) => {
            if (e.target !== root) return;
            this.btnMax.classList.toggle("fic-active", e.newState === "open");
            this.focusEl.focus({ preventScroll: true });
        });
        // Tooltips name the keys from the settings: refreshed on entering.
        root.addEventListener("pointerenter", () => this.updateShortcutTitles());
        this.updateShortcutTitles();
        this.btnCopy.addEventListener("click", () => this.copyImage());
        this.btnCenter.addEventListener("click", () => this.resetView());
        this.btnMax.addEventListener("click", () => this.toggleMaximize());
        new ResizeObserver(() => this.layout()).observe(stage);
    }

    // Center / Maximize keys (settings, default R / F), Esc, Ctrl+C (copy
    // image); true if handled.
    handleViewKey(e) {
        const k = e.key.toLowerCase();
        const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
        const mod = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
        if (plain && k === shortcutKey("center")) this.resetView();
        else if (plain && k === shortcutKey("maximize")) { if (!e.repeat) this.toggleMaximize(); }
        else if (mod && k === "c") { if (!e.repeat) this.copyImage(); }
        else if (k === "escape" && this.isMaximized()) this.toggleMaximize();
        else return false;
        return true;
    }

    // error = red, busy = yellow (work in progress).
    setStatus(text, error, busy) {
        this.status.textContent = text || "";
        this.status.title = text || ""; // full text when cut off
        this.status.classList.toggle("fic-error", !!error);
        this.status.classList.toggle("fic-busy", !error && !!busy);
        if (error) console.error(TAG, text);
    }

    updateShortcutTitles() {
        const key = (a) => shortcutKey(a).toUpperCase();
        this.btnCenter.title = `Re-center (${key("center")}). Mouse wheel = zoom, right-drag = pan`;
        this.btnMax.title = `Maximize to the browser window (${key("maximize")}, Esc to leave)`;
    }

    // Copy button: copySource() as PNG to the system clipboard. The blob is
    // passed as a promise so write() runs within the click (browsers allow
    // clipboard writes only during a user action).
    copyImage() {
        if (!window.ClipboardItem || !navigator.clipboard?.write) {
            return this.flashStatus("Copy needs the browser clipboard (page on localhost or https)", true);
        }
        const img = this.copySource();
        const width = img?.naturalWidth ?? img?.width; // <img> or <canvas>
        const height = img?.naturalHeight ?? img?.height;
        if (!width || img.complete === false) return this.flashStatus("No image to copy", true);
        const png = new Promise((resolve, reject) => {
            const c = document.createElement("canvas");
            c.width = width;
            c.height = height;
            c.getContext("2d").drawImage(img, 0, 0);
            c.toBlob((b) => (b ? resolve(b) : reject(new Error("could not encode PNG"))), "image/png");
        });
        navigator.clipboard.write([new ClipboardItem({ "image/png": png })])
            .then(() => this.flashStatus(`Image copied (${width}×${height})`))
            .catch((err) => this.flashStatus(`Copy failed: ${err?.message || err}`, true));
    }

    // Status that clears itself after a few seconds (unless replaced).
    flashStatus(text, error) {
        this.setStatus(text, error);
        setTimeout(() => { if (this.status.textContent === text) this.setStatus(""); }, error ? 5000 : 2500);
    }

    // ----- view -----

    // Place the layers in the stage (CSS px of the untransformed layout):
    // fitted, times zoom, centered, plus pan.
    layout() {
        const size = this.contentSize();
        const sw = this.stage.clientWidth;
        const sh = this.stage.clientHeight;
        if (!size || !sw || !sh) return;
        const base = Math.min(sw / size.w, sh / size.h);
        const dw = size.w * base * this.zoom;
        const dh = size.h * base * this.zoom;
        const left = (sw - dw) / 2 + this.panX;
        const top = (sh - dh) / 2 + this.panY;
        for (const e of this.layers()) {
            e.style.width = `${dw}px`;
            e.style.height = `${dh}px`;
            e.style.left = `${left}px`;
            e.style.top = `${top}px`;
        }
        this.view = { base, left, top, dw, dh };
        this.afterLayout();
    }

    // Screen px -> stage-local CSS px. getBoundingClientRect includes the
    // graph's CSS transform (classic overlay or Vue node), clientWidth does not.
    stageScale() {
        return this.stage.clientWidth / (this.stage.getBoundingClientRect().width || 1);
    }

    stagePoint(e) {
        const r = this.stage.getBoundingClientRect();
        const k = this.stage.clientWidth / (r.width || 1);
        return { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k };
    }

    // Wheel = zoom at the cursor.
    onWheel(e) {
        if (!e.deltaY) return;
        e.preventDefault();
        if (!this.contentSize() || !this.view) return;
        // deltaMode: 0 = px, 1 = lines (Firefox), 2 = pages. One mouse notch ~ 100 px.
        const px = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
        const factor = Math.exp(-Math.max(-300, Math.min(300, px)) * 0.0015);
        this.zoomAt(this.stagePoint(e), this.zoom * factor);
    }

    // Zoom so that the image point under p (stage px) stays under p.
    zoomAt(p, zoom) {
        const v = this.view;
        const maxZoom = Math.max(1, MAX_PIXEL_SCALE / v.base);
        zoom = Math.max(ZOOM_MIN, Math.min(maxZoom, zoom));
        if (zoom === this.zoom) return;
        const f = zoom / this.zoom;
        const dw = v.dw * f;
        const dh = v.dh * f;
        this.panX = p.x - (p.x - v.left) * f - (this.stage.clientWidth - dw) / 2;
        this.panY = p.y - (p.y - v.top) * f - (this.stage.clientHeight - dh) / 2;
        this.zoom = zoom;
        this.layout();
    }

    resetView() {
        this.zoom = 1;
        this.panX = 0;
        this.panY = 0;
        this.layout();
    }

    startPan(e) {
        if (e.button !== 2 || !this.canPan()) return;
        e.preventDefault();
        this.stage.setPointerCapture(e.pointerId);
        this.pan = { id: e.pointerId, x: e.clientX, y: e.clientY, panX: this.panX, panY: this.panY };
        this.stage.classList.add("fic-panning");
        this.onPanStart();
    }

    movePan(e) {
        if (!this.pan || e.pointerId !== this.pan.id) return;
        const k = this.stageScale();
        this.panX = this.pan.panX + (e.clientX - this.pan.x) * k;
        this.panY = this.pan.panY + (e.clientY - this.pan.y) * k;
        this.layout();
    }

    endPan(e) {
        if (!this.pan || e.pointerId !== this.pan.id) return;
        if (this.stage.hasPointerCapture(e.pointerId)) this.stage.releasePointerCapture(e.pointerId);
        this.pan = null;
        this.stage.classList.remove("fic-panning");
    }

    // Maximize the whole area to the browser window. The top layer escapes
    // the graph's transform / clipping in both renderers.
    isMaximized() {
        return this.root.matches(":popover-open");
    }

    toggleMaximize() {
        try {
            if (this.isMaximized()) this.root.hidePopover();
            else this.root.showPopover();
        } catch (err) {
            this.setStatus(`maximize failed: ${err.message}`, true);
        }
    }
}

// ---------- editor ----------

class CanvasEditor extends ImageArea {
    constructor(node) {
        super();
        this.node = node;
        this.imageWidget = null; // set in nodeCreated
        this.imageRef = "";
        this.maskRef = "";
        this.maskDirty = false;
        this.uploadToken = 0;
        this.imageUpload = null;
        this.objectUrl = null;
        this.history = [];
        this.historyIndex = -1;
        this.brushSize = 40;
        this.brushOpacity = 1; // 0.05 - 1; the mask alpha a stroke paints (soft_mask)
        this.erase = false;
        this.heldW = false;
        this.heldA = false;
        this.strokeBase = null; // mask before the stroke (see beginStrokeLayer)
        this.strokeLayer = null; // the stroke at full alpha
        this.heldShift = false;
        this.strokeErase = false;
        this.drawing = false;
        this.last = null;
        this.overMask = false;
        this.buildDom();
    }

    // Widget min height / initial node size (variants with extra UI override these).
    get minHeight() { return 300; }
    get minNodeSize() { return [480, 580]; }

    // ----- native widgets (layout: Load button row, panel, variant rows) -----

    // Before the panel's DOM widget.
    addWidgetsBefore(node) {
        this.loadWidget = addUiWidget(node, "button", "Load image", null, () => this.fileInput.click());
    }

    // After the panel's DOM widget (variants add theirs here).
    addWidgetsAfter(node) {}

    // ----- DOM -----
    // One panel styled like Save 3D's menu bar (Load3DMenuBar.vue): top bar =
    // painting tools, image area, bottom bar = mask size / status + view.

    buildDom() {
        this.fileInput = el("input", { type: "file", accept: "image/*", class: "fic-file" });
        this.btnBrush = iconButton("brush", "Brush", "Brush");
        this.btnBrush.classList.add("fic-active");
        this.btnEraser = iconButton("eraser", "Eraser", "");
        this.size = el("input", { type: "range", min: "1", max: "300", step: "1", value: String(this.brushSize), class: "fic-range" });
        this.sizeLabel = el("span", { class: "fic-value", text: String(this.brushSize) });
        this.updateSizeFill();
        this.opacity = el("input", { type: "range", min: "5", max: "100", step: "5", value: "100", class: "fic-range" });
        this.opacityLabel = el("span", { class: "fic-value fic-pct", text: "100%" });
        this.updateOpacityFill();
        this.btnUndo = iconButton("undo", "Undo", "");
        this.btnRedo = iconButton("redo", "Redo", "");
        this.btnClear = iconButton("trash", "Clear", "");
        this.boxReadout = el("span", { class: "fic-box", title: "Mask size: the box around all masked areas, in image pixels" });

        this.image = el("img", { class: "fic-image", draggable: "false" });
        this.mask = el("canvas", { class: "fic-mask" });
        this.boxFrame = el("div", { class: "fic-box-frame" });
        this.cursor = el("div", { class: "fic-cursor" });
        this.hint = el("div", { class: "fic-hint", text: "Drop, paste (Ctrl+V) or load an image" });
        // The image area takes focus (shortcuts, paste) and, while focused, keeps
        // the wheel: data-capture-wheel is the frontend's opt-out from Nodes 2.0
        // forwarding wheel events to the workflow area (useCanvasInteractions.ts).
        // (data-capture-wheel only needs the focused element to be inside it.)
        if (FOCUS_SINK) {
            this.keySink = el("textarea", { class: "fic-keys", readonly: "", tabindex: "-1", "aria-hidden": "true", autocomplete: "off", spellcheck: "false" });
            this.stage = el("div", { class: "fic-stage", "data-capture-wheel": "true" }, [this.image, this.mask, this.boxFrame, this.cursor, this.hint, this.keySink]);
            this.focusEl = this.keySink;
        } else {
            this.stage = el("div", { class: "fic-stage", tabindex: "-1", "data-capture-wheel": "true" }, [this.image, this.mask, this.boxFrame, this.cursor, this.hint]);
            this.focusEl = this.stage;
        }

        const group = (children) => el("div", { class: "fic-group" }, children);
        const topBar = el("div", { class: "fic-bar" }, [
            group([this.btnBrush, this.btnEraser]),
            el("label", { class: "fic-size" }, [this.size, this.sizeLabel]),
            el("label", { class: "fic-size" }, [this.opacity, this.opacityLabel]),
            el("div", { class: "fic-sep" }),
            group([this.btnUndo, this.btnRedo, this.btnClear]),
        ]);
        const bottomBar = this.buildBottomBar([this.boxReadout]);
        this.root = this.buildRoot([topBar, this.stage, bottomBar, this.fileInput]);
        this.bars = [topBar, bottomBar];

        this.mask.width = 1;
        this.mask.height = 1;
        this.ctx = this.mask.getContext("2d", { willReadFrequently: true });
        this.applyOpacity();

        this.bindEvents();
        this.bindViewEvents();
        this.updateButtons();
    }

    bindEvents() {
        const root = this.root;
        const stage = this.stage;

        // Keep pointer / menu events away from the workflow area (pan, select, drag).
        for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "dblclick"]) {
            root.addEventListener(type, (e) => e.stopPropagation());
        }
        root.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
        // Wheel, right-drag pan, Center / Maximize: bindViewEvents (ImageArea).

        // Focus: shortcuts, paste and the wheel only act while the image area has focus.
        const focusEl = this.focusEl;
        const focusStage = () => { lastUsedEditor = this; focusEl.focus({ preventScroll: true }); };
        stage.addEventListener("pointerdown", focusStage, true);
        // The browser's own mousedown focus handling would move focus away from
        // the sink (to the nearest focusable ancestor / body).
        if (FOCUS_SINK) stage.addEventListener("mousedown", (e) => e.preventDefault());
        // FOCUS_SINK: the whole widget (toolbar, bars, image area) holds the
        // keyboard while hovered, so Ctrl+Z over a button undoes our stroke, not
        // the workflow. Old behaviour: only the image area.
        const hoverEl = FOCUS_SINK ? root : stage;
        hoverEl.addEventListener("pointerenter", () => {
            if (!isTextInput(document.activeElement)) focusStage();
        });
        hoverEl.addEventListener("pointerleave", () => {
            if (this.drawing || this.pan) return;
            // also a slider / select inside the widget: keys must not stay here
            const a = document.activeElement;
            if (a === focusEl || (FOCUS_SINK && a && a !== document.body && root.contains(a))) a.blur();
        });
        focusEl.addEventListener("blur", () => { this.heldW = false; this.heldA = false; this.setHeldShift(false); });
        // Key / paste events bubble from the focused image area (or a toolbar control).
        root.addEventListener("keydown", (e) => this.onKeyDown(e));
        root.addEventListener("keyup", (e) => {
            const k = e.key.toLowerCase();
            if (k === "control" || k === "meta") this.updateFillCursor(e);
            if (k === shortcutKey("brushSize")) this.heldW = false;
            if (k === shortcutKey("brushOpacity")) this.heldA = false;
            if (k === "shift") this.setHeldShift(false);
            e.stopPropagation();
        });
        root.addEventListener("paste", (e) => this.onPaste(e));

        // Drop: an image file goes into the canvas, not into Comfy's drop handler.
        root.addEventListener("dragover", (e) => { e.preventDefault(); e.stopPropagation(); });
        root.addEventListener("drop", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const file = [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith("image/"));
            if (file) this.loadImageFile(file);
        });

        // Toolbar buttons don't take focus on click: a focused button would let a
        // following Ctrl+Z reach Comfy's workflow undo as well (see FOCUS_SINK).
        if (FOCUS_SINK) {
            for (const b of root.querySelectorAll(".fic-btn")) b.addEventListener("mousedown", (e) => e.preventDefault());
        }

        this.fileInput.addEventListener("change", () => {
            const file = this.fileInput.files?.[0];
            this.fileInput.value = "";
            if (file) this.loadImageFile(file);
        });
        this.btnBrush.addEventListener("click", () => this.setErase(false));
        this.btnEraser.addEventListener("click", () => this.setErase(true));
        this.size.addEventListener("input", () => this.setBrushSize(Number(this.size.value)));
        this.opacity.addEventListener("input", () => this.setBrushOpacity(Number(this.opacity.value) / 100));
        this.btnUndo.addEventListener("click", () => this.undo());
        this.btnRedo.addEventListener("click", () => this.redo());
        this.btnClear.addEventListener("click", () => this.clear());

        const m = this.mask;
        m.addEventListener("pointerdown", (e) => this.startStroke(e));
        m.addEventListener("pointermove", (e) => {
            this.updateFillCursor(e);
            this.moveCursor(e);
            if (this.drawing) this.continueStroke(e);
        });
        m.addEventListener("pointerup", (e) => this.endStroke(e));
        m.addEventListener("pointercancel", (e) => this.endStroke(e));
        m.addEventListener("pointerenter", (e) => { this.overMask = true; this.updateFillCursor(e); });
        m.addEventListener("pointerleave", () => { this.overMask = false; this.cursor.style.display = "none"; });
    }

    onKeyDown(e) {
        const k = e.key.toLowerCase();
        if (k === "shift") { this.setHeldShift(true); return; }
        if (k === "control" || k === "meta") { this.updateFillCursor(e); return; }
        const mod = e.ctrlKey || e.metaKey;
        const plain = !mod && !e.altKey;
        // Keys from the settings (defaults Ctrl+Z / Y / X, E, W, R, F); checked in
        // the settings' order, so with a doubled key the first action wins.
        const keyUndo = shortcutKey("undo");
        let handled = true;
        if (mod && k === keyUndo && !e.shiftKey) this.undo();
        else if (mod && (k === shortcutKey("redo") || (k === keyUndo && e.shiftKey))) this.redo();
        else if (mod && k === shortcutKey("clear") && !e.shiftKey) this.clear(); // Ctrl+X as in Forge Neo
        else if (plain && k === shortcutKey("eraser")) { if (!e.repeat) this.setErase(!this.erase); }
        else if (plain && k === shortcutKey("brushSize")) this.heldW = true; // held + wheel = brush size
        else if (plain && k === shortcutKey("brushOpacity")) this.heldA = true; // held + wheel = opacity
        else if (this.handleViewKey(e)) { /* center, maximize, Esc, Ctrl+C */ }
        else handled = false;

        if (handled) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        // Plain letter keys stay in the canvas while it has focus: Comfy binds
        // single letters (e.g. W = workflows panel).
        if (!mod && !e.altKey && /^[a-z]$/.test(k)) {
            e.stopPropagation();
            return;
        }
        // Keys that would act on the graph / node while painting: keep them here,
        // without preventDefault so the browser still fires paste etc.
        if (k === "delete" || k === "backspace" || (mod && ["v", "c", "x", "a"].includes(k))) {
            e.stopPropagation();
        }
        // Everything else (e.g. Ctrl+Enter to queue) reaches Comfy.
    }

    // W + wheel = brush size, A + wheel = opacity; else zoom (ImageArea).
    onWheel(e) {
        if (!e.deltaY) return;
        if (this.heldA) {
            e.preventDefault();
            this.setBrushOpacity(this.brushOpacity - Math.sign(e.deltaY) * 0.05);
            return;
        }
        if (this.heldW) {
            e.preventDefault();
            const step = Math.max(2, Math.round(this.brushSize * 0.1));
            this.setBrushSize(this.brushSize - Math.sign(e.deltaY) * step);
            this.moveCursor(e);
            return;
        }
        super.onWheel(e);
        this.moveCursor(e);
    }

    // ImageArea hooks: the content is the image + mask.
    contentSize() {
        return this.hasImage() ? { w: this.mask.width, h: this.mask.height } : null;
    }

    updateShortcutTitles() {
        super.updateShortcutTitles();
        const key = (a) => shortcutKey(a).toUpperCase();
        this.btnEraser.title = `Eraser (${key("eraser")} toggles, hold Shift for a temporary eraser)`;
        this.size.title = `Brush size (${key("brushSize")} + mouse wheel)`;
        this.opacity.title = `Brush opacity: how strongly a stroke masks, for the soft_mask output (${key("brushOpacity")} + mouse wheel). One stroke does not build up on itself; the eraser always erases fully`;
        this.btnUndo.title = `Undo (Ctrl+${key("undo")})`;
        this.btnRedo.title = `Redo (Ctrl+${key("redo")})`;
        this.btnClear.title = `Clear the mask (Ctrl+${key("clear")})`;
    }

    copySource() { return this.hasImage() ? this.image : null; }
    copyTitle() { return "Copy the image to the clipboard (PNG, without the mask, Ctrl+C)"; }

    layers() {
        return [this.image, this.mask];
    }

    afterLayout() {
        this.updateCursorSize();
        this.updateBoxFrame();
    }

    canPan() {
        return !this.drawing && this.hasImage();
    }

    onPanStart() {
        this.cursor.style.display = "none";
    }

    onPaste(e) {
        const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
        e.stopPropagation();
        if (!item) return;
        e.preventDefault();
        this.loadImageFile(item.getAsFile());
    }

    setErase(erase) {
        this.erase = erase;
        this.updateToolButtons();
    }

    // Shift held = temporary eraser (as in Forge Neo).
    setHeldShift(held) {
        if (this.heldShift === held) return;
        this.heldShift = held;
        this.updateToolButtons();
    }

    isErasing() {
        return this.erase || this.heldShift;
    }

    updateToolButtons() {
        const erasing = this.isErasing();
        this.btnBrush.classList.toggle("fic-active", !erasing);
        this.btnEraser.classList.toggle("fic-active", erasing);
    }

    setBrushSize(size) {
        this.brushSize = Math.max(1, Math.min(300, Math.round(size)));
        this.size.value = String(this.brushSize);
        this.sizeLabel.textContent = String(this.brushSize);
        this.updateSizeFill();
        this.updateCursorSize();
    }

    updateSizeFill() {
        this.size.style.setProperty("--pct", `${((this.brushSize - 1) / 299) * 100}%`);
    }

    setBrushOpacity(opacity) {
        const pct = Math.max(5, Math.min(100, Math.round((opacity * 100) / 5) * 5));
        this.brushOpacity = pct / 100;
        this.opacity.value = String(pct);
        this.opacityLabel.textContent = `${pct}%`;
        this.updateOpacityFill();
    }

    updateOpacityFill() {
        this.opacity.style.setProperty("--pct", `${((Number(this.opacity.value) - 5) / 95) * 100}%`);
    }

    hasImage() {
        return this.mask.width > 1 && !!this.image.getAttribute("src");
    }

    updateCursorSize() {
        const cssWidth = parseFloat(this.mask.style.width) || 0;
        const d = this.mask.width > 1 ? (this.brushSize * cssWidth) / this.mask.width : 0;
        this.cursor.style.width = `${d}px`;
        this.cursor.style.height = `${d}px`;
    }

    moveCursor(e) {
        const p = this.stagePoint(e);
        const d = parseFloat(this.cursor.style.width) || 0;
        this.cursor.style.transform = `translate(${p.x - d / 2}px, ${p.y - d / 2}px)`;
    }

    // Pointer -> image pixel coordinates.
    toImage(e) {
        const r = this.mask.getBoundingClientRect();
        return {
            x: ((e.clientX - r.left) * this.mask.width) / (r.width || 1),
            y: ((e.clientY - r.top) * this.mask.height) / (r.height || 1),
        };
    }

    // ----- painting -----

    startStroke(e) {
        if (e.button !== 0 || !this.hasImage()) return;
        e.preventDefault();
        if (fillModifier(e)) {
            this.fillAt(e, e.shiftKey || this.isErasing());
            return;
        }
        this.mask.setPointerCapture(e.pointerId);
        this.drawing = true;
        this.strokeErase = this.isErasing() || e.shiftKey; // fixed for the whole stroke
        this.beginStrokeLayer();
        const p = this.toImage(e);
        const r = this.brushSize / 2;
        const lc = this.strokeLayer.getContext("2d");
        lc.fillStyle = overlayFill(lc);
        lc.beginPath();
        lc.arc(p.x, p.y, r, 0, Math.PI * 2);
        lc.fill();
        this.compositeStroke(p.x - r, p.y - r, p.x + r, p.y + r);
        this.last = p;
    }

    continueStroke(e) {
        const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
        const lc = this.strokeLayer.getContext("2d");
        lc.save();
        lc.strokeStyle = overlayFill(lc);
        lc.lineWidth = this.brushSize;
        lc.lineCap = "round";
        lc.lineJoin = "round";
        lc.beginPath();
        lc.moveTo(this.last.x, this.last.y);
        let x0 = this.last.x, y0 = this.last.y, x1 = x0, y1 = y0;
        for (const ev of events.length ? events : [e]) {
            const p = this.toImage(ev);
            lc.lineTo(p.x, p.y);
            x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
            x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
            this.last = p;
        }
        lc.stroke();
        lc.restore();
        const r = this.brushSize / 2;
        this.compositeStroke(x0 - r, y0 - r, x1 + r, y1 + r);
    }

    // A stroke is painted at full alpha on its own layer and composited over a
    // copy of the mask from before the stroke at the brush opacity, so one
    // stroke does not build up on itself (separate strokes do). The eraser
    // always erases fully.
    beginStrokeLayer() {
        const w = this.mask.width;
        const h = this.mask.height;
        if (!this.strokeBase) {
            this.strokeBase = document.createElement("canvas");
            this.strokeLayer = document.createElement("canvas");
        }
        for (const c of [this.strokeBase, this.strokeLayer]) {
            if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
            c.getContext("2d").clearRect(0, 0, w, h);
        }
        this.strokeBase.getContext("2d").drawImage(this.mask, 0, 0);
    }

    // Re-composite only the area the stroke just touched (image pixels).
    compositeStroke(left, top, right, bottom) {
        const x = Math.max(0, Math.floor(left) - 2);
        const y = Math.max(0, Math.floor(top) - 2);
        const w = Math.min(this.mask.width, Math.ceil(right) + 2) - x;
        const h = Math.min(this.mask.height, Math.ceil(bottom) + 2) - y;
        if (w <= 0 || h <= 0) return;
        const ctx = this.ctx;
        ctx.save();
        ctx.clearRect(x, y, w, h);
        ctx.drawImage(this.strokeBase, x, y, w, h, x, y, w, h);
        ctx.globalAlpha = this.strokeErase ? 1 : this.brushOpacity;
        ctx.globalCompositeOperation = this.strokeErase ? "destination-out" : "source-over";
        ctx.drawImage(this.strokeLayer, x, y, w, h, x, y, w, h);
        ctx.restore();
    }

    endStroke(e) {
        if (!this.drawing) return;
        if (this.mask.hasPointerCapture(e.pointerId)) this.mask.releasePointerCapture(e.pointerId);
        this.drawing = false;
        this.last = null;
        this.pushHistory();
        this.maskDirty = true;
    }

    // Paint-bucket fill / erase of the connected area under the pointer; one undo step.
    fillAt(e, erase) {
        const w = this.mask.width;
        const h = this.mask.height;
        const p = this.toImage(e);
        const x = Math.floor(p.x);
        const y = Math.floor(p.y);
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        const rgba = this.ctx.getImageData(0, 0, w, h).data;
        const alpha = new Uint8Array(w * h);
        for (let i = 0, j = 3; i < alpha.length; i++, j += 4) alpha[i] = rgba[j];
        const region = floodRegion(alpha, w, h, x, y, erase);
        if (!region) return; // fill on a painted pixel / erase on an empty one
        const grown = growRegion(region, w, h, FILL_GROW);
        const ctx = this.ctx;
        if (erase) {
            ctx.save();
            ctx.globalCompositeOperation = "destination-out";
            ctx.drawImage(regionCanvas(grown, w, h), 0, 0);
            ctx.restore();
        } else {
            // Fill at the brush opacity: the unpainted area itself gets the
            // opacity; the FILL_GROW seam into the strokes' edges only goes
            // up to it (max), so a faint fill never cuts into a stronger
            // stroke. At 100 % this is the plain full fill.
            const target = Math.round(this.brushOpacity * 255);
            const f = document.createElement("canvas");
            f.width = w;
            f.height = h;
            const fctx = f.getContext("2d");
            fctx.fillStyle = overlayFill(fctx);
            fctx.fillRect(0, 0, w, h);
            const color = fctx.getImageData(0, 0, w, h).data;
            const img = ctx.getImageData(0, 0, w, h);
            const d = img.data;
            for (let i = 0, j = 0; i < grown.length; i++, j += 4) {
                if (!grown[i]) continue;
                const a = region[i] ? target : Math.max(d[j + 3], target);
                if (a === d[j + 3]) continue;
                d[j] = color[j];
                d[j + 1] = color[j + 1];
                d[j + 2] = color[j + 2];
                d[j + 3] = a;
            }
            ctx.putImageData(img, 0, 0);
        }
        this.pushHistory();
        this.maskDirty = true;
    }

    // Brush circle vs. fill cursor (crosshair) while Ctrl / Cmd is held.
    updateFillCursor(e) {
        const fill = fillModifier(e);
        this.stage.classList.toggle("fic-fill", fill);
        if (fill || !this.overMask) this.cursor.style.display = "none";
        else if (this.hasImage() && !this.pan) this.cursor.style.display = "block";
    }

    // Repaint all mask pixels in the current overlay colour / pattern, alpha unchanged.
    recolor() {
        const ctx = this.ctx;
        ctx.save();
        ctx.globalCompositeOperation = "source-in";
        ctx.fillStyle = overlayFill(ctx);
        ctx.fillRect(0, 0, this.mask.width, this.mask.height);
        ctx.restore();
    }

    applyOpacity() {
        this.mask.style.opacity = String(overlay.opacity);
    }

    // Node menu "Clear image": back to the empty node (no image, no mask),
    // e.g. before saving a workflow to share. No canvas undo step (the canvas
    // undo covers the mask only); ComfyUI's workflow undo restores the image.
    clearImage() {
        this.uploadToken++; // a running upload must not set its ref afterwards
        this.imageUpload = null;
        if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = null;
        this.image.removeAttribute("src");
        this.hint.style.display = "";
        this.mask.width = 1;
        this.mask.height = 1;
        this.ctx = this.mask.getContext("2d", { willReadFrequently: true });
        this.maskRef = "";
        this.maskDirty = false;
        this.history = [];
        this.historyIndex = -1;
        this.updateButtons();
        this.imageRef = "";
        if (this.imageWidget) this.imageWidget.value = "";
        this.setStatus("");
        this.resetView();
        this.node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }

    clear() {
        if (!this.hasImage()) return;
        this.ctx.clearRect(0, 0, this.mask.width, this.mask.height);
        this.pushHistory();
        this.maskDirty = true;
    }

    // ----- history -----

    resetHistory() {
        this.history = [];
        this.historyIndex = -1;
        this.pushHistory(false);
    }

    // Snapshots hold only the alpha channel (the mask); the colour is display
    // only and repainted on restore. 1 byte per pixel instead of 4.
    // A new undo step = the mask changed (needs uploading on queue); set before
    // trimHistory -> updateButtons -> saveSession records the state.
    pushHistory(changed = true) {
        if (changed) this.maskDirty = true;
        this.history = this.history.slice(0, this.historyIndex + 1);
        this.history.push(this.alphaSnapshot());
        this.historyIndex = this.history.length - 1;
        this.trimHistory();
    }

    // The mask's alpha channel (0-255, w*h).
    alphaSnapshot() {
        const rgba = this.ctx.getImageData(0, 0, this.mask.width, this.mask.height).data;
        const alpha = new Uint8Array(rgba.length / 4);
        for (let i = 0, j = 3; i < alpha.length; i++, j += 4) alpha[i] = rgba[j];
        return alpha;
    }

    // Replace the whole mask with an alpha channel, painted in the overlay
    // colour / pattern. No history step (callers decide).
    paintAlpha(alpha) {
        const img = this.ctx.createImageData(this.mask.width, this.mask.height); // rgb 0
        const d = img.data;
        for (let i = 0, j = 3; i < alpha.length; i++, j += 4) d[j] = alpha[i];
        this.ctx.putImageData(img, 0, 0);
        this.recolor();
    }

    // Keep at most undoSteps undo states (+ the current one). Drops the oldest
    // first; redo states only if the current state is the oldest.
    trimHistory() {
        const max = undoConfig.steps + 1;
        while (this.history.length > max && this.historyIndex > 0) {
            this.history.shift();
            this.historyIndex--;
        }
        if (this.history.length > max) this.history.length = max;
        this.updateButtons();
    }

    restoreHistory() {
        this.paintAlpha(this.history[this.historyIndex]); // colour from the current overlay
        this.maskDirty = true;
        this.updateButtons();
    }

    undo() {
        if (this.historyIndex <= 0) return;
        this.historyIndex--;
        this.restoreHistory();
    }

    redo() {
        if (this.historyIndex >= this.history.length - 1) return;
        this.historyIndex++;
        this.restoreHistory();
    }

    updateButtons() {
        this.btnUndo.disabled = this.historyIndex <= 0;
        this.btnRedo.disabled = this.historyIndex >= this.history.length - 1;
        this.updateBoxReadout();
        this.saveSession(); // runs after every history change
    }

    // Same rule as the Python check (canvas_node.mask_file_empty): no painted
    // pixel at all (alpha 0 everywhere); faint strokes count.
    // Unknown (no image / no history yet) counts as not empty: Python decides.
    maskEmpty() {
        const alpha = this.history?.[this.historyIndex];
        if (!alpha || !this.hasImage()) return false;
        for (let i = 0; i < alpha.length; i++) if (alpha[i] > 0) return false;
        return true;
    }

    // Box around all masked pixels { x, y, w, h } in image pixels, null = no
    // mask, undefined = no image. From the current undo snapshot (cached), so
    // it changes when a stroke ends.
    currentBox() {
        const alpha = this.history?.[this.historyIndex];
        if (!alpha || !this.hasImage()) return undefined;
        let box = boxCache.get(alpha);
        if (box === undefined) {
            box = maskBox(alpha, this.mask.width, this.mask.height);
            boxCache.set(alpha, box);
        }
        return box;
    }

    // Bottom bar: the box's size.
    updateBoxReadout() {
        const box = this.currentBox();
        if (box === undefined) this.boxReadout.textContent = "";
        else this.boxReadout.textContent = box ? `Mask ${box.w}×${box.h}` : "No mask";
        this.updateBoxFrame();
    }

    // The box as a rectangle over the image (setting). An element, not drawn
    // into the mask: the line keeps its width at any zoom.
    updateBoxFrame() {
        const box = boxFrame.show && this.view ? this.currentBox() : null;
        const s = this.boxFrame.style;
        s.display = box ? "block" : "none";
        if (!box) return;
        const { left, top, dw, dh } = this.view;
        const kx = dw / this.mask.width;
        const ky = dh / this.mask.height;
        s.left = `${left + box.x * kx}px`;
        s.top = `${top + box.y * ky}px`;
        s.width = `${box.w * kx}px`;
        s.height = `${box.h * ky}px`;
        s.borderColor = boxFrame.color;
    }

    // ----- session memory -----
    // Comfy's workflow undo and tab switches reload the whole graph: this
    // editor is thrown away and a new one is built from the saved files (the
    // mask file is only written on queue). The new editor takes its mask and
    // undo steps from here instead, if node id and image file match.

    saveSession() {
        if (this.restoring || !this.imageRef || !this.hasImage()) return;
        const key = sessionKey(this.node.id, this.imageRef);
        sessionStates.delete(key); // re-insert = most recent
        sessionStates.set(key, {
            w: this.mask.width,
            h: this.mask.height,
            history: this.history.slice(), // snapshots are shared, not copied
            historyIndex: this.historyIndex,
            maskRef: this.maskRef,
            maskDirty: this.maskDirty,
        });
        while (sessionStates.size > SESSION_MAX) sessionStates.delete(sessionStates.keys().next().value);
    }

    applySession(s) {
        this.history = s.history.slice();
        this.historyIndex = s.historyIndex;
        this.paintAlpha(this.history[this.historyIndex]);
        this.maskRef = s.maskRef;
        this.maskDirty = s.maskDirty;
        this.trimHistory(); // undo-steps setting may have changed
    }

    // ----- image / mask in -----

    // Show an image. Same size as before: the mask stays (Forge behaviour).
    showImage(src, w, h) {
        const sameSize = this.mask.width === w && this.mask.height === h;
        this.image.src = src;
        this.hint.style.display = "none";
        if (!sameSize) {
            this.mask.width = w;
            this.mask.height = h;
            this.ctx = this.mask.getContext("2d", { willReadFrequently: true });
            this.maskRef = "";
            this.maskDirty = false;
        }
        this.resetHistory();
        this.resetView();
    }

    async loadImageFile(file) {
        let upload = null;
        try {
            const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
            const c = document.createElement("canvas");
            c.width = bitmap.width;
            c.height = bitmap.height;
            c.getContext("2d").drawImage(bitmap, 0, 0);
            bitmap.close();
            const blob = await canvasToBlob(c);

            if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
            this.objectUrl = URL.createObjectURL(blob);
            this.imageRef = ""; // until uploaded: keeps the session memory of the old image intact
            this.showImage(this.objectUrl, c.width, c.height);

            const token = ++this.uploadToken;
            this.setStatus("uploading...");
            upload = uploadBlob(blob, `image-${Date.now()}.png`);
            this.imageUpload = upload;
            const ref = await upload;
            if (token !== this.uploadToken) return; // a newer image replaced this one
            this.setImageRef(ref);
            this.setStatus("");
        } catch (err) {
            this.setStatus(`image load failed: ${err.message}`, true);
        } finally {
            if (upload && this.imageUpload === upload) this.imageUpload = null;
        }
    }

    // "Send to Inpaint Canvas": fetch the image from the server and load it
    // like a dropped file (re-encoded and uploaded to input/xenoforge-inpaint-canvas/,
    // so it survives temp/ cleanup). Same size: the mask stays.
    async loadFromRef({ filename, subfolder, type }) {
        try {
            this.setStatus("loading...");
            const params = new URLSearchParams({ filename, subfolder, type, rand: String(Math.random()) });
            const res = await api.fetchApi(`/view?${params}`);
            if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
            await this.loadImageFile(await res.blob());
        } catch (err) {
            this.setStatus(`send failed: ${err.message}`, true);
        }
    }

    setImageRef(ref) {
        this.imageRef = ref;
        if (this.imageWidget) this.imageWidget.value = ref;
        this.node.setDirtyCanvas?.(true, true);
        this.saveSession();
    }

    // Workflow loaded / node configured (also after Comfy's undo / a tab
    // switch): show the stored image, then the mask from the session memory
    // (same node + image) or else from the mask file.
    async restore() {
        const imageRef = this.imageWidget?.value || "";
        const maskRef = this.maskRef;
        this.imageRef = imageRef;
        if (!imageRef) return;
        const session = sessionStates.get(sessionKey(this.node.id, imageRef)); // before showImage overwrites it
        this.restoring = true;
        try {
            const img = await loadImageElement(viewUrl(imageRef));
            this.showImage(img.src, img.naturalWidth, img.naturalHeight);
            this.maskRef = maskRef;
            this.maskDirty = false;
            if (session && session.w === this.mask.width && session.h === this.mask.height) {
                this.applySession(session);
            } else if (maskRef) {
                const m = await loadImageElement(viewUrl(maskRef));
                this.ctx.clearRect(0, 0, this.mask.width, this.mask.height);
                this.ctx.drawImage(m, 0, 0, this.mask.width, this.mask.height);
                this.recolor(); // saved with the colour of its time
                this.resetHistory();
            }
            this.setStatus("");
        } catch (err) {
            this.setStatus(`restore failed: ${err.message}`, true);
        } finally {
            this.restoring = false;
            this.saveSession();
        }
    }

    // ----- serialization (widget value = mask file) -----

    setValue(v) {
        this.maskRef = typeof v === "string" ? v : "";
        this.maskDirty = false;
    }

    isMaskEmpty() {
        const a = this.ctx.getImageData(0, 0, this.mask.width, this.mask.height).data;
        for (let i = 3; i < a.length; i += 4) if (a[i]) return false;
        return true;
    }

    // Called when the workflow is queued (and when it is serialized).
    async serialize() {
        if (this.imageUpload) await this.imageUpload.catch(() => {});
        if (!this.maskDirty || !this.hasImage()) return this.maskRef;
        if (this.isMaskEmpty()) {
            this.maskRef = "";
        } else {
            const blob = await canvasToBlob(this.mask);
            this.maskRef = await uploadBlob(blob, `mask-${Date.now()}.png`);
        }
        this.maskDirty = false;
        this.saveSession();
        return this.maskRef;
    }
}

// ---------- extension ----------

const css = el("link", { rel: "stylesheet", href: new URL("./forge_inpaint_canvas.css", import.meta.url).href });
document.head.appendChild(css);

app.registerExtension({
    name: "XenoForgeInpaintCanvas",

    // Comfy settings dialog -> "XenoForge Inpaint Canvas".
    settings: [
        {
            id: SETTING_COLOR,
            category: ["XenoForge", "Inpaint Canvas: Mask overlay", "Color"],
            name: "Mask overlay color",
            tooltip: "Display only - the mask output uses only where you painted.",
            type: "color",
            defaultValue: DEFAULT_COLOR,
            onChange: (v) => setOverlayColor(v),
        },
        {
            id: SETTING_OPACITY,
            category: ["XenoForge", "Inpaint Canvas: Mask overlay", "Opacity"],
            name: "Mask overlay opacity (%)",
            tooltip: "Display only - how see-through the painted mask is over the image.",
            type: "slider",
            attrs: { min: 0, max: 100, step: 5 },
            defaultValue: DEFAULT_OPACITY,
            onChange: (v) => setOverlayOpacity(v),
        },
        {
            id: SETTING_STYLE,
            category: ["XenoForge", "Inpaint Canvas: Mask overlay", "Style"],
            name: "Mask overlay style",
            tooltip: "Display only. Checkerboard = high contrast, visible on any image.",
            type: "combo",
            options: [
                { text: "Solid", value: "solid" },
                { text: "Checkerboard (selected color)", value: "checker" },
                { text: "Checkerboard (black/white, as Forge Neo)", value: "checker-bw" },
            ],
            defaultValue: "solid",
            onChange: (v) => setOverlayStyle(v),
        },
        {
            id: SETTING_BOX,
            category: ["XenoForge", "Inpaint Canvas: Mask box", "Show"],
            name: "Show a rectangle around the mask",
            tooltip: "Display only. The box around all masked areas, without padding. Also shows forgotten dots far away. With padding: Inpaint Area Preview.",
            type: "boolean",
            defaultValue: true,
            onChange: (v) => setBoxFrame({ show: v !== false }),
        },
        {
            id: SETTING_BOX_COLOR,
            category: ["XenoForge", "Inpaint Canvas: Mask box", "Color"],
            name: "Rectangle color",
            type: "color",
            defaultValue: DEFAULT_BOX_COLOR,
            onChange: (v) => setBoxFrame({ color: parseColor(v, DEFAULT_BOX_COLOR) }),
        },
        {
            id: SETTING_UNDO,
            category: ["XenoForge", "Inpaint Canvas: Editing", "Undo steps"],
            name: "Undo steps",
            tooltip: `1-${MAX_UNDO_STEPS}. Memory per step and canvas node = image width x height bytes (2048x2048: 4 MB).`,
            type: "slider",
            attrs: { min: 1, max: MAX_UNDO_STEPS, step: 1 },
            defaultValue: DEFAULT_UNDO_STEPS,
            onChange: (v) => setUndoSteps(v),
        },
        {
            id: SETTING_SEND_BUTTON,
            category: ["XenoForge", "Inpaint Canvas: Send to", "Button"],
            name: "Show \"Send to Inpaint Canvas\" button on Preview / Save Image / Inpaint Result nodes",
            tooltip: "The node right-click menu entry is always there.",
            type: "boolean",
            defaultValue: true,
            onChange: () => scheduleSendButtonUpdate(),
        },
        {
            id: SETTING_REQUIRE_MASK,
            category: ["XenoForge", "Inpaint Canvas: Generation", "Require mask"],
            name: "Abort when the mask is empty",
            tooltip: "The run stops before it starts if the canvas mask is empty (also checked by Inpaint Size from Mask). Off = an empty mask is passed on.",
            type: "boolean",
            defaultValue: true,
        },
        {
            id: SETTING_HARD_MASK_DROP,
            category: ["XenoForge", "Inpaint Canvas: Generation", "Hard mask"],
            name: "Hard mask (hard_mask output): leave out strokes below (%)",
            tooltip: "The canvas' hard_mask output: painted pixels are fully masked. 0 = every stroke counts, whatever its brush opacity. 50 = as Forge: strokes below 50 % are left out. soft_mask always keeps the painted grey values.",
            type: "slider",
            attrs: { min: 0, max: 100, step: 5 },
            defaultValue: 0,
        },
        {
            id: SETTING_GREY_PASTE_BACK,
            category: ["XenoForge", "Inpaint Canvas: Generation", "Grey paste-back"],
            name: "Inpaint Prepare: paste grey mask areas back",
            tooltip: "Fully = grey (e.g. soft_mask strokes below 100 %) only steers the sampler (with Differential Diffusion: how much may change); Merge then pastes the whole painted area back, with the soft edge. As painted = Merge pastes grey areas back only partly, so grey counts twice. Hard masks give the same result either way.",
            type: "combo",
            options: [
                { text: "Fully (recommended)", value: "full" },
                { text: "As painted", value: "as_mask" },
            ],
            defaultValue: "full",
        },
        ...cleanupSettings(),
        ...shortcutSettings(),
    ],

    setup() {
        // A node shows a new result: its send button gets the "not sent" label.
        api.addEventListener("executed", ({ detail }) => {
            const id = String(detail?.node ?? "");
            if (!id || id.includes(":")) return; // subgraph nodes: not supported yet
            setSendPending(app.graph?.getNodeById?.(Number(id)), true);
        });
        const s = app.extensionManager?.setting;
        if (!s) return;
        setOverlayColor(s.get(SETTING_COLOR));
        setOverlayOpacity(s.get(SETTING_OPACITY));
        setOverlayStyle(s.get(SETTING_STYLE));
        setUndoSteps(s.get(SETTING_UNDO));
        setBoxFrame({ show: s.get(SETTING_BOX) !== false, color: parseColor(s.get(SETTING_BOX_COLOR), DEFAULT_BOX_COLOR) });
    },

    // Right-click menu of any node showing an image: "Send to Inpaint Canvas"
    // (submenu when there are several canvas nodes).
    // Canvas nodes also get "Clear image".
    getNodeMenuItems(node) {
        const items = [];
        const editor = editors.get(node);
        if (editor) items.push({ content: "Clear image", disabled: !editor.hasImage(), callback: () => editor.clearImage() });
        const ref = nodeImageRef(node);
        if (!ref) return items;
        const { direct, ordered } = resolveTargets(node);
        if (!ordered.length) return items;
        if (direct) return [...items, { content: SEND_LABEL, callback: () => sendTo(direct, ref, node) }];
        const labels = editorLabels(ordered);
        return [...items, {
            content: SEND_LABEL,
            has_submenu: true,
            submenu: { options: ordered.map((ed, i) => ({ content: labels[i], callback: () => sendTo(ed, ref, node) })) },
        }];
    },

    getCustomWidgets() {
        return {
            [WIDGET_TYPE](node, inputName) {
                const EditorClass = editorClasses.get(node.constructor?.comfyClass ?? node.comfyClass) || CanvasEditor;
                const editor = new EditorClass(node);
                editors.set(node, editor);
                liveEditors.add(editor);
                const onRemoved = node.onRemoved;
                node.onRemoved = function (...args) {
                    liveEditors.delete(editor);
                    scheduleSendButtonUpdate();
                    return onRemoved?.apply(this, args);
                };
                scheduleSendButtonUpdate();
                // Native rows around the panel are created here, in widget
                // order (as core's image upload widget adds its button).
                editor.addWidgetsBefore(node);
                const widget = node.addDOMWidget(inputName, WIDGET_TYPE, editor.root, {
                    socketless: true, // the frontend adds an input socket unless the widget says so
                    getValue: () => editor.maskRef,
                    setValue: (v) => editor.setValue(v),
                    getMinHeight: () => editor.minHeight,
                });
                widget.serializeValue = () => editor.serialize();
                editor.addWidgetsAfter(node);
                return { widget };
            },
        };
    },

    nodeCreated(node) {
        keepWidgetSocketsOff(node); // every node class of this pack that needs it
        if (node.constructor.comfyClass === PREPARE_NODE_CLASS) {
            bindGreyPasteBackWidget(node);
            return;
        }
        if (SEND_BUTTON_NODES.has(node.constructor.comfyClass)) {
            addSendButton(node);
            return;
        }
        if (!editorClasses.has(node.constructor.comfyClass)) return;
        const editor = editors.get(node);
        if (!editor) {
            console.warn(TAG, "canvas widget missing on node", node.id);
            return;
        }
        const imageWidget = node.widgets?.find((w) => w.name === "image");
        if (imageWidget) {
            imageWidget.hidden = true;
            editor.imageWidget = imageWidget;
        }
        bindRequireMaskWidget(node);
        bindHardMaskWidget(node);
        const onConfigure = node.onConfigure;
        node.onConfigure = function (...args) {
            const r = onConfigure?.apply(this, args);
            editor.restore();
            return r;
        };
        const [w, h] = node.size;
        node.setSize([Math.max(w, editor.minNodeSize[0]), Math.max(h, editor.minNodeSize[1])]);
    },
});

// Inputs that are widgets only (the canvas / prompt editor, hidden setting
// inputs), per node class. The frontend gives every widget an input socket
// unless the widget's own options say socketless; the Python `socketless`
// flag does not reach the built-in widgets, and a saved workflow brings saved
// sockets back on load. Unremoved, they show as unlabeled sockets, and a link
// to one hides the widget.
const WIDGET_ONLY_INPUTS = {
    XenoForgeInpaintCanvas: ["image", "mask", "require_mask", "hard_mask_drop"],
    XenoForgeInpaintCanvasAutoMask: ["image", "mask", "require_mask", "hard_mask_drop"],
    XenoForgeInpaintSizeFromMask: ["require_mask"],
    XenoForgeInpaintPrepare: ["grey_paste_back"],
    XenoForgePrompt: ["prompt", "separator", "used_outputs"],
    XenoForgeSaveImage: ["calculate_hash", "date_folder", "name_style", "forge_metadata", "disabled_blocks"],
    XenoForgeUpscale: ["image", "upscale_method", "scale", "multiple", "result"],
};

function dropWidgetSockets(node, names) {
    for (const name of names) {
        const i = node.inputs?.findIndex((inp) => inp.name === name) ?? -1;
        if (i < 0) continue;
        if (node.inputs[i].link != null) node.disconnectInput?.(i);
        node.removeInput(i);
    }
}

// Removes the widget-only sockets now and after every configure (load).
function keepWidgetSocketsOff(node) {
    const names = WIDGET_ONLY_INPUTS[node.constructor?.comfyClass];
    if (!names) return;
    dropWidgetSockets(node, names);
    const onConfigure = node.onConfigure;
    node.onConfigure = function (...args) {
        const r = onConfigure?.apply(this, args);
        dropWidgetSockets(this, names);
        return r;
    };
}

// Hidden "require_mask" input (canvas nodes, Inpaint Size from Mask): its
// prompt value is the "Abort when the mask is empty" setting at queue time,
// so the Python check follows the setting. The workflow keeps the default.
// Canvas nodes also show a toast right away when the mask is empty: Comfy
// lists the failed check only as "Invalid input" per input, with our text
// hidden in the details.
let lastEmptyMaskToast = 0;
function bindRequireMaskWidget(node) {
    const w = node.widgets?.find((x) => x.name === "require_mask");
    if (!w) return;
    w.hidden = true;
    w.serializeValue = () => {
        const required = getSetting(SETTING_REQUIRE_MASK, true) !== false;
        // once per queue click (batch count > 1 serializes several times)
        if (required && editors.get(node)?.maskEmpty() && Date.now() - lastEmptyMaskToast > 1500) {
            lastEmptyMaskToast = Date.now();
            toast("error", "The mask is empty - paint a mask, or turn off \"Abort when the mask is empty\" in Settings > XenoForge.");
        }
        return required;
    };
}

// Hidden "hard_mask_drop" input (canvas nodes): its prompt value is the
// "Hard mask" setting at queue time, like require_mask above.
function bindHardMaskWidget(node) {
    const w = node.widgets?.find((x) => x.name === "hard_mask_drop");
    if (!w) return;
    w.hidden = true;
    w.serializeValue = () => {
        const v = Number(getSetting(SETTING_HARD_MASK_DROP, 0));
        return Number.isFinite(v) ? Math.min(Math.max(Math.round(v), 0), 100) : 0;
    };
}

// Hidden "grey_paste_back" input (Inpaint Prepare): its prompt value is the
// "Grey paste-back" setting at queue time.
function bindGreyPasteBackWidget(node) {
    const w = node.widgets?.find((x) => x.name === "grey_paste_back");
    if (!w) return;
    w.hidden = true;
    w.serializeValue = () => (getSetting(SETTING_GREY_PASTE_BACK, "full") === "as_mask" ? "as_mask" : "full");
}

// ---------- for variants (automask.js) ----------

editorClasses.set(NODE_CLASS, CanvasEditor);

export function registerEditorClass(nodeClass, EditorClass) {
    editorClasses.set(nodeClass, EditorClass);
}

// The mask / image of a canvas node, for Inpaint Area Preview; null for other nodes.
function canvasSource(node) {
    const ed = editors.get(node);
    return ed && { image: ed.image, alpha: ed.hasImage() ? ed.history[ed.historyIndex] : null, w: ed.mask.width, h: ed.mask.height };
}

// Settings at queue time that change the mask / area.
const maskSettings = () => ({
    hardMaskDrop: getSetting(SETTING_HARD_MASK_DROP, 0),
    greyPasteBack: getSetting(SETTING_GREY_PASTE_BACK, "full") === "as_mask" ? "as_mask" : "full",
});

export { canvasSource, maskSettings, CanvasEditor, ImageArea, el, iconButton, TAG, FOCUS_SINK, addUiWidget, addUiIntSlider, addSendButton, bindRequireMaskWidget, upstreamCanvasImage, setSendPending, uploadBlob, canvasToBlob, viewUrl, loadImageElement };
