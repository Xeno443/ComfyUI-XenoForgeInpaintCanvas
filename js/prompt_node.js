// XenoForge Prompt: the block editor (a DOM widget). A positive and a
// negative section, each with an always-on BASE and blocks that are switched
// on / off (click the dot, Alt+1..0; Shift = solo within the section),
// linked (a linked block counts only while at least one block it links to
// counts), reordered (drag ≡), renamed, added and deleted.
//
// The widget value is the blocks as JSON (see prompt_node.py); the Python
// node assembles and encodes the text, so a queued / API workflow carries
// everything. Which blocks are open is view state only (not saved).
//
// Text undo: the rows are built once per block and updated in place, so a
// textarea is never re-created while it exists - the browser's own Ctrl+Z
// in it keeps working. Block changes are widget value changes, which
// ComfyUI's own workflow undo tracks.
import { app } from "../../scripts/app.js";
import { attachAutocomplete, AUTOCOMPLETE_SETTINGS, refreshFileList } from "./prompt_autocomplete.js";

const NODE_CLASS = "XenoForgePrompt";
const WIDGET_TYPE = "XENOFORGE_PROMPT";
const STATE_VERSION = 1;
const SETTING_SEPARATOR = "XenoForgePrompt.BlockSeparator";
const SETTING_CLOSE_ON_OFF = "XenoForgePrompt.CloseOnSwitchOff";
const TAG = "[XenoForge Prompt]";

// Lucide icons (ISC licence): maximize-2 / minimize-2.
const ICONS = {
    expand: '<path d="M15 3h6v6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/><path d="M9 21H3v-6"/>',
    collapse: '<path d="m14 10 7-7"/><path d="M20 10h-6V4"/><path d="m3 21 7-7"/><path d="M4 14h6v6"/>',
};

const h = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === "class") e.className = v;
        else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
        else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid != null) e.append(kid);
    return e;
};

const svgIcon = (paths) => {
    const span = document.createElement("span");
    span.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" `
        + `stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
    return span.firstChild;
};

function getSetting(id, fallback) {
    const v = app.extensionManager?.setting?.get(id);
    return v === undefined || v === null ? fallback : v;
}

const CSS = `
.xfp { font: 12px/1.35 sans-serif; color: var(--input-text, #ddd); padding: 2px 4px 4px; box-sizing: border-box; }
.xfp * { box-sizing: border-box; }
.xfp-head { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin-bottom: 2px; }
.xfp-btn { background: var(--comfy-input-bg, #222); color: var(--input-text, #ddd); border: 1px solid var(--border-color, #444);
    border-radius: 4px; padding: 0 6px; font-size: 11px; line-height: 17px; cursor: pointer; }
.xfp-btn:hover { filter: brightness(1.3); }
.xfp-btn.on { border-color: #4a8; color: #8d8; }
.xfp-btn.inactive, .xfp-btn.inactive:hover { opacity: .35; cursor: default; filter: none; }
.xfp-btn.xfp-icon { padding: 0 4px; display: inline-flex; align-items: center; height: 19px; }
.xfp-block { border-bottom: 1px solid var(--border-color, #3a3a3a); }
.xfp-block.open { background: rgba(255, 255, 255, .04); border-radius: 4px; }
.xfp-block.off .xfp-name, .xfp-block.off .xfp-prev { opacity: .5; }
.xfp-block.drop-before { box-shadow: inset 0 2px 0 #6af; }
.xfp-block.drop-after { box-shadow: inset 0 -2px 0 #6af; }
.xfp-block.from-input .xfp-prev { font-style: italic; color: #6af; }
.xfp-block.from-input > .xfp-row { cursor: default; }
.xfp-row { display: flex; align-items: center; gap: 6px; height: 24px; padding: 0 4px; cursor: text; }
.xfp-row:hover { background: rgba(255, 255, 255, .03); }
.xfp-block.open > .xfp-row { cursor: pointer; }
.xfp-hover { visibility: hidden; }
.xfp-row:hover .xfp-hover, .xfp-block.open .xfp-hover { visibility: visible; }
.xfp-handle { cursor: grab; color: var(--descrip-text, #888); width: 10px; text-align: center; }
.xfp-dot { width: 16px; height: 16px; border-radius: 50%; border: 1.5px solid #4a8; cursor: pointer; flex: none;
    font-size: 10px; line-height: 13px; text-align: center; color: #4a8; font-weight: 700; user-select: none; }
.xfp-dot.on { background: #4a8; color: #111; }
.xfp-neg .xfp-dot { border-color: #c66; color: #c66; }
.xfp-neg .xfp-dot.on { background: #c66; color: #111; }
.xfp-dot.wait, .xfp-neg .xfp-dot.wait { background: transparent; border-style: dashed; opacity: .6; }
.xfp-dot.base, .xfp-neg .xfp-dot.base { border-color: #777; background: #777; cursor: default; }
.xfp-linkmark { color: #6af; font-size: 10px; }
.xfp-name { font-weight: 600; white-space: nowrap; max-width: 110px; overflow: hidden; text-overflow: ellipsis; }
.xfp-name-in { font: inherit; font-weight: 600; width: 110px; background: transparent; color: inherit;
    border: 1px solid var(--border-color, #444); border-radius: 3px; padding: 0 3px; }
.xfp-prev { flex: 1; min-width: 0; color: var(--descrip-text, #999); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.xfp-ico { cursor: pointer; color: var(--descrip-text, #999); padding: 0 2px; user-select: none; }
.xfp-ico:hover { color: var(--input-text, #fff); }
.xfp-ico.active { color: #6af; }
.xfp-body { padding: 0 6px 5px 6px; }
.xfp-ta { width: 100%; resize: none; overflow: hidden; font: 12px/1.35 sans-serif; color: var(--input-text, #ddd);
    background: var(--comfy-menu-bg, #181818); border: 1px solid var(--border-color, #444); border-radius: 4px; padding: 3px 5px; display: block; }
.xfp-neg .xfp-ta { border-left: 3px solid #a55; }
.xfp-links { margin-top: 4px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: 11px; }
.xfp-chip { padding: 0 6px; line-height: 16px; border-radius: 8px; cursor: pointer; user-select: none;
    border: 1px solid var(--border-color, #555); color: var(--descrip-text, #999); }
.xfp-chip:hover { color: var(--input-text, #fff); }
.xfp-chip.on { border-color: #6af; background: rgba(100, 170, 255, .2); color: var(--input-text, #fff); }
.xfp-chip.neg { border-style: dashed; }
.xfp-chip.blocked { opacity: .3; cursor: not-allowed; }
.xfp-chip.blocked:hover { color: var(--descrip-text, #999); }
.xfp-sec { display: flex; align-items: center; gap: 6px; margin: 6px 0 2px; color: #c66; font-size: 10px; letter-spacing: .05em; }
.xfp-sec::before, .xfp-sec::after { content: ""; flex: 1; border-top: 1px solid #6a3a3a; }
.xfp-add { color: var(--descrip-text, #888); font-size: 11px; cursor: pointer; padding: 2px 4px; display: inline-block; }
.xfp-add:hover { color: var(--input-text, #fff); }
.xfp-foot { display: flex; justify-content: flex-end; margin-top: 2px; }
`;

// {a|b|c} -> one option at random (nested allowed, \{ \} \| literal), the
// way ComfyUI treats its own prompt fields at queue time. Comments go first
// (Neo # lines count as comments, as in prompt_node.py), so a brace in a
// comment can't open a choice. Other escapes such as \( stay as they are.
function stripComments(text) {
    return String(text ?? "")
        .replace(/^([^\S\n]*)#+/gm, "$1//")
        // comment-only lines go with their line break (as prompt_node.py)
        .replace(/^[^\S\n]*(?:(?:\/\*[\s\S]*?\*\/|\/\/.*)[^\S\n]*)+(?:\n|$)/gm, "")
        .replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
}

function resolveChoices(text) {
    const input = stripComments(text);
    let i = 0;
    // Reads until the end of the text, or at depth > 0 until the closing
    // "}"; returns the options found at this level ("|" splits them).
    const readLevel = (depth) => {
        const options = [];
        let cur = "";
        while (i < input.length) {
            const c = input[i++];
            if (c === "\\" && i < input.length) cur += c + input[i++];
            else if (c === "{") {
                const inner = readLevel(depth + 1);
                cur += inner[Math.floor(Math.random() * inner.length)];
            } else if (c === "}" && depth > 0) break;
            else if (c === "|" && depth > 0) { options.push(cur); cur = ""; }
            else cur += c;
        }
        options.push(cur);
        return options;
    };
    return readLevel(0).join("").replace(/\\([{}|])/g, "$1");
}

const emptyState = () => ({ v: STATE_VERSION, base: { pos: "", neg: "" }, blocks: [], zero_neg: false });

let lastUsed = null; // the node Alt+digit goes to (last used, else the first)

class PromptEditor {
    constructor(node) {
        this.node = node;
        this.state = emptyState();
        this.open = new Set(["base-pos", "base-neg"]); // view state only
        this.linkOpen = null; // block id whose link chips are shown
        this.dragId = null;
        this.focusKey = null;
        this.views = new Map(); // key ("base-pos" / "base-neg" / block id) -> row view

        this.btnZero = h("button", { class: "xfp-btn", onclick: () => {
            if (this.zeroInactive) return; // the negative has text: Ø neg has no effect
            this.state.zero_neg = !this.state.zero_neg;
            this.changed();
        } }, "Ø neg");
        const head = h("div", { class: "xfp-head" },
            this.btnZero,
            h("button", { class: "xfp-btn xfp-icon", title: "Expand all", onclick: () => this.setAllOpen(true) }, svgIcon(ICONS.expand)),
            h("button", { class: "xfp-btn xfp-icon", title: "Collapse all", onclick: () => this.setAllOpen(false) }, svgIcon(ICONS.collapse)),
        );
        this.posList = h("div", {});
        this.negList = h("div", { class: "xfp-neg" });
        this.content = h("div", { class: "xfp" },
            head,
            this.posList,
            h("div", { class: "xfp-foot" }, h("span", { class: "xfp-add", title: "Add a positive block", onclick: () => this.addBlock("pos") }, "+ block")),
            h("div", { class: "xfp-sec" }, "NEGATIVE"),
            this.negList,
            h("div", { class: "xfp-foot" }, h("span", { class: "xfp-add", title: "Add a negative block", onclick: () => this.addBlock("neg") }, "+ block")),
        );
        this.root = h("div", {}, this.content);
        this.root.addEventListener("pointerdown", () => { lastUsed = this.node; });
        this.root.addEventListener("focusin", () => { lastUsed = this.node; });
        // ComfyUI hides a DOM widget while its node is out of view (and
        // mounts it only when first in view): sizes read 0 then. Shown again,
        // the text fields and the node are fitted once more.
        this.resizeObs = new ResizeObserver(() => {
            if (!this.shown()) return;
            for (const v of this.views.values()) if (this.open.has(v.key)) this.grow(v.ta);
            this.fit();
        });
        this.resizeObs.observe(this.content);
        this.render();
    }

    shown() { return this.content.getClientRects().length > 0; }

    // Height the node gives the editor: the content, measured only while
    // shown (hidden it reads 0 and the node would shrink). Undefined before
    // the first showing = the frontend's default.
    wantedHeight() {
        if (this.shown()) this.lastHeight = this.content.offsetHeight + 4;
        return this.lastHeight;
    }

    // --- value -----------------------------------------------------------

    getValue() { return JSON.stringify(this.state); }

    // The value sent when queueing: random choices resolved per text.
    queuedValue() {
        const s = structuredClone(this.state);
        s.base.pos = resolveChoices(s.base.pos);
        s.base.neg = resolveChoices(s.base.neg);
        for (const b of s.blocks) b.text = resolveChoices(b.text);
        return JSON.stringify(s);
    }

    setValue(v) {
        let s = null;
        try { s = typeof v === "string" ? (v ? JSON.parse(v) : null) : v; } catch { s = null; }
        if (s === null && typeof v === "string" && v) s = { base: { pos: v, neg: "" } }; // plain text = positive BASE
        const state = emptyState();
        if (s && typeof s === "object") {
            state.base.pos = String(s.base?.pos ?? "");
            state.base.neg = String(s.base?.neg ?? "");
            state.zero_neg = !!s.zero_neg;
            state.blocks = (Array.isArray(s.blocks) ? s.blocks : [])
                .filter((b) => b && typeof b === "object" && b.id != null)
                .map((b) => ({
                    id: b.id, kind: b.kind === "neg" ? "neg" : "pos", name: String(b.name ?? ""), text: String(b.text ?? ""),
                    on: b.on !== false, links: Array.isArray(b.links) ? b.links : [],
                }));
        }
        const firstLoad = !this.loaded;
        this.loaded = true;
        this.state = state;
        if (firstLoad) {
            // Loaded workflow: blocks closed; a BASE stays open while its
            // section has no blocks (it is the whole prompt then).
            this.open = new Set();
            if (!this.ofKind("pos").length) this.open.add("base-pos");
            if (!this.ofKind("neg").length) this.open.add("base-neg");
        }
        this.render();
    }

    // A change made in the editor: redraw and tell ComfyUI (workflow
    // modified / undo).
    changed() {
        this.render();
        this.node.graph?.setDirtyCanvas?.(true, true);
        app.graph?.change?.();
    }

    // --- model -------------------------------------------------------------

    block(id) { return this.state.blocks.find((b) => b.id === id); }
    ofKind(kind) { return this.state.blocks.filter((b) => b.kind === kind); }
    // Display / shortcut order: positive blocks, then negative blocks.
    ordered() { return [...this.ofKind("pos"), ...this.ofKind("neg")]; }

    // A linked block counts only while it is on itself AND at least one of
    // its linked blocks counts. Circles can't be made (greyed-out chips);
    // for old data the way back is ignored.
    isOn(b, seen = new Set()) {
        if (!b.on) return false;
        const links = (b.links || []).map((id) => this.block(id)).filter(Boolean);
        if (!links.length) return true;
        if (seen.has(b.id)) return true;
        seen.add(b.id);
        return links.some((x) => this.isOn(x, new Set(seen)));
    }

    // Does block `from` depend on `target`, directly or via other blocks?
    dependsOn(from, target, seen = new Set()) {
        if (seen.has(from.id)) return false;
        seen.add(from.id);
        return (from.links || []).some((id) => {
            if (id === target.id) return true;
            const x = this.block(id);
            return x ? this.dependsOn(x, target, seen) : false;
        });
    }

    toggle(b, solo) {
        const changed = solo ? this.ofKind(b.kind).filter((x) => x.on !== (x === b)) : [b];
        if (solo) for (const x of this.ofKind(b.kind)) x.on = x === b;
        else b.on = !b.on;
        // Setting: a block switched off closes (its text is out of the way).
        if (getSetting(SETTING_CLOSE_ON_OFF, true)) {
            for (const x of changed) {
                if (!x.on) {
                    this.open.delete(x.id);
                    if (this.linkOpen === x.id) this.linkOpen = null;
                }
            }
        }
        this.changed();
    }

    toggleIndex(i, solo) {
        const b = this.ordered()[i];
        if (b) this.toggle(b, solo);
    }

    addBlock(kind) {
        const s = this.state;
        const id = Math.max(0, ...s.blocks.map((b) => Number(b.id) || 0)) + 1;
        const n = this.ofKind(kind).length + 1;
        s.blocks.push({ id, kind, name: `${kind === "neg" ? "neg" : "block"} ${n}`, text: "", on: true, links: [] });
        this.open.add(id);
        this.focusKey = id;
        this.changed();
    }

    deleteBlock(b) {
        this.state.blocks = this.state.blocks.filter((x) => x !== b);
        for (const x of this.state.blocks) x.links = (x.links || []).filter((id) => id !== b.id);
        this.open.delete(b.id);
        if (this.linkOpen === b.id) this.linkOpen = null;
        this.changed();
    }

    setAllOpen(open) {
        this.open = open ? new Set(["base-pos", "base-neg", ...this.state.blocks.map((b) => b.id)]) : new Set();
        if (!open) this.linkOpen = null;
        this.render();
    }

    setOpen(key, open, focus) {
        if (this.baseLinked(key)) return; // BASE comes from its input
        if (open) {
            this.open.add(key);
            if (focus) this.focusKey = key;
        } else {
            this.open.delete(key);
            if (this.linkOpen === key) this.linkOpen = null;
        }
        this.render();
    }

    // --- views -------------------------------------------------------------

    // The texts of a key: BASE or a block.
    textOf(key) {
        if (key === "base-pos") return this.state.base.pos;
        if (key === "base-neg") return this.state.base.neg;
        return this.block(key)?.text ?? "";
    }

    setTextOf(key, text) {
        if (key === "base-pos") this.state.base.pos = text;
        else if (key === "base-neg") this.state.base.neg = text;
        else { const b = this.block(key); if (b) b.text = text; }
    }

    makeView(key) {
        const isBase = typeof key === "string";
        const v = { key };
        v.ta = h("textarea", { class: "xfp-ta", rows: 1, spellcheck: "false",
            placeholder: key === "base-neg" ? "negative" : key === "base-pos" ? "positive" : "" });
        v.ta.addEventListener("input", () => {
            this.setTextOf(key, v.ta.value);
            this.updateZero();
            this.grow(v.ta);
            this.fit();
            this.node.graph?.setDirtyCanvas?.(true, false);
        });
        v.ta.addEventListener("change", () => app.graph?.change?.());
        attachAutocomplete(v.ta);
        v.body = h("div", { class: "xfp-body" }, v.ta);
        v.dot = h("span", { class: "xfp-dot" });
        v.nameSpan = h("span", { class: "xfp-name" });
        v.prev = h("span", { class: "xfp-prev" });
        v.caret = h("span", { class: "xfp-ico", onclick: () => this.setOpen(key, !this.open.has(key), false) });

        if (isBase) {
            v.dot.classList.add("base");
            v.dot.title = "BASE is always on";
            v.nameSpan.textContent = "BASE";
            v.row = h("div", { class: "xfp-row" }, h("span", { class: "xfp-handle" }), v.dot, v.nameSpan, v.prev, v.caret);
        } else {
            v.dot.addEventListener("click", (e) => { const b = this.block(key); if (b) this.toggle(b, e.shiftKey); });
            v.nameIn = h("input", { class: "xfp-name-in", spellcheck: "false" });
            v.nameIn.addEventListener("input", () => {
                const b = this.block(key);
                if (b) b.name = v.nameIn.value;
                v.nameSpan.textContent = v.nameIn.value;
            });
            v.nameIn.addEventListener("change", () => this.changed());
            v.nameIn.addEventListener("keydown", (e) => { if (e.key === "Enter") v.nameIn.blur(); });
            v.linkMark = h("span", { class: "xfp-linkmark" }, "⛓");
            v.linkBtn = h("span", { class: "xfp-ico xfp-hover", title: "Link to other blocks",
                onclick: () => {
                    this.linkOpen = this.linkOpen === key ? null : key;
                    if (this.linkOpen != null) this.open.add(key);
                    this.render();
                } }, "⛓");
            const handle = h("span", { class: "xfp-handle xfp-hover", title: "Drag to reorder", draggable: "true" }, "≡");
            handle.addEventListener("dragstart", (e) => {
                this.dragId = key;
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", "");
            });
            handle.addEventListener("dragend", () => { this.dragId = null; this.setDropMark(null); });
            v.links = h("div", { class: "xfp-links" });
            v.body.append(v.links);
            v.row = h("div", { class: "xfp-row" },
                handle, v.dot, v.nameSpan, v.nameIn, v.linkMark, v.prev, v.linkBtn, v.caret,
                h("span", { class: "xfp-ico xfp-hover", title: "Delete block (Ctrl+Z restores it)",
                    onclick: () => { const b = this.block(key); if (b) this.deleteBlock(b); } }, "✕"));
        }
        // Click on the row (not on dot / icons / name field): open the block
        // with the cursor at the end of its text; on an open block: close it.
        // Press and release must both be on the row itself: a text selection
        // started in the name field and released on the row is no click.
        const ownTarget = (t) => !t.closest(".xfp-dot, .xfp-ico, .xfp-handle, input");
        let pressedOnRow = false;
        v.row.addEventListener("pointerdown", (e) => { pressedOnRow = ownTarget(e.target); });
        v.row.addEventListener("click", (e) => {
            const ok = pressedOnRow && ownTarget(e.target);
            pressedOnRow = false;
            if (ok) this.setOpen(key, !this.open.has(key), true);
        });
        v.box = h("div", { class: "xfp-block" }, v.row, v.body);
        if (!isBase) {
            // Reorder within the block's own section only. The drop line shows
            // where the block lands: upper half of a block = before it, lower
            // half = after it.
            const sameKind = () => this.block(this.dragId)?.kind === this.block(key)?.kind;
            const after = (e) => {
                const r = v.box.getBoundingClientRect();
                return e.clientY > r.top + r.height / 2;
            };
            v.box.addEventListener("dragover", (e) => {
                if (this.dragId == null || !sameKind()) return;
                e.preventDefault();
                // One position, one line: "after this block" is drawn as
                // "before the next block"; only after the last block of the
                // section at its own bottom edge.
                const next = v.box.nextElementSibling;
                if (!after(e)) this.setDropMark(v.box, "drop-before");
                else if (next) this.setDropMark(next, "drop-before");
                else this.setDropMark(v.box, "drop-after");
            });
            v.box.addEventListener("dragleave", (e) => {
                if (!e.relatedTarget || !this.content.contains(e.relatedTarget)) this.setDropMark(null);
            });
            v.box.addEventListener("drop", (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.setDropMark(null);
                const list = this.state.blocks;
                const moved = this.block(this.dragId);
                const target = this.block(key);
                this.dragId = null;
                if (!moved || !target || moved === target) return;
                list.splice(list.indexOf(moved), 1);
                list.splice(list.indexOf(target) + (after(e) ? 1 : 0), 0, moved);
                this.changed();
            });
        }
        return v;
    }

    // The drop line while dragging a block: one element at a time.
    setDropMark(el, cls) {
        if (this.dropMark && (this.dropMark.el !== el || this.dropMark.cls !== cls)) {
            this.dropMark.el.classList.remove(this.dropMark.cls);
        }
        this.dropMark = el ? { el, cls } : null;
        el?.classList.add(cls);
    }

    view(key) {
        let v = this.views.get(key);
        if (!v) { v = this.makeView(key); this.views.set(key, v); }
        return v;
    }

    grow(ta) {
        if (!ta.getClientRects().length) return; // hidden: would read 0 (refitted when shown)
        ta.style.height = "auto";
        ta.style.height = `${ta.scrollHeight + 2}px`;
    }

    // Is the BASE input of this key ("base-pos" / "base-neg") connected? Then
    // the input replaces the BASE text.
    baseLinked(key) {
        const name = key === "base-pos" ? "base_positive" : key === "base-neg" ? "base_negative" : null;
        return !!name && this.node.inputs?.find((i) => i.name === name)?.link != null;
    }

    updateView(v, index) {
        const key = v.key;
        const isBase = typeof key === "string";
        const linked = isBase && this.baseLinked(key);
        const open = this.open.has(key) && !linked;
        const text = this.textOf(key);
        if (v.ta.value !== text) v.ta.value = text;
        v.box.classList.toggle("open", open);
        v.box.classList.toggle("from-input", linked);
        v.body.style.display = open ? "" : "none";
        v.prev.textContent = linked ? "← from input" : open ? "" : text;
        v.caret.textContent = linked ? "" : open ? "▾" : "▸";
        v.caret.title = open ? "Collapse" : "Expand";
        if (!isBase) {
            const b = this.block(key);
            const on = this.isOn(b);
            const names = (b.links || []).map((id) => this.block(id)?.name).filter(Boolean);
            const waiting = b.on && !on; // on itself, but none of its links counts
            v.box.classList.toggle("off", !on);
            v.dot.className = `xfp-dot${on ? " on" : ""}${waiting ? " wait" : ""}`;
            v.dot.textContent = index < 10 ? String((index + 1) % 10) : "";
            v.dot.title = (waiting ? `Waiting: on, but none of ${names.join(", ")} is on. ` : "")
                + "Click: on/off. Shift+click: solo (only this block on in its section)."
                + (index < 10 ? ` Alt+${(index + 1) % 10} (Alt+Shift = solo).` : "");
            v.nameSpan.textContent = b.name;
            v.nameSpan.title = b.name;
            v.nameSpan.style.display = open ? "none" : "";
            v.nameIn.style.display = open ? "" : "none";
            if (document.activeElement !== v.nameIn) v.nameIn.value = b.name;
            v.linkMark.style.display = names.length ? "" : "none";
            v.linkMark.title = `linked to: ${names.join(", ")}`;
            v.ta.placeholder = b.kind === "neg" ? "negative" : "positive";
            v.linkBtn.classList.toggle("active", this.linkOpen === key);
            const showLinks = open && this.linkOpen === key;
            v.links.style.display = showLinks ? "" : "none";
            if (showLinks) this.fillLinks(v.links, b);
        }
        if (open) requestAnimationFrame(() => {
            this.grow(v.ta);
            if (this.focusKey === key) {
                this.focusKey = null;
                v.ta.focus();
                v.ta.setSelectionRange(v.ta.value.length, v.ta.value.length);
            }
            this.fit();
        });
    }

    // One row of chips: the other blocks; click = link / unlink. Blocks that
    // already depend on this one are greyed out (linking would be a circle).
    fillLinks(el, b) {
        const set = new Set(b.links || []);
        el.replaceChildren(
            h("span", { class: "xfp-linkmark", title: "Linked: this block only counts while at least one linked block is on" }, "⛓"),
            ...this.ordered().filter((x) => x !== b).map((x) => {
                const neg = x.kind === "neg" ? " neg" : "";
                if (this.dependsOn(x, b) && !set.has(x.id)) {
                    return h("span", { class: `xfp-chip blocked${neg}`,
                        title: `${x.name} already depends on ${b.name} - linking would make a circle` }, x.name);
                }
                return h("span", { class: `xfp-chip${set.has(x.id) ? " on" : ""}${neg}`,
                    onclick: () => {
                        set.has(x.id) ? set.delete(x.id) : set.add(x.id);
                        b.links = [...set];
                        this.changed();
                    } }, x.name);
            }),
        );
    }

    // Put the rows in order, moving only rows that are out of place (a moved
    // textarea may lose its undo history; others keep theirs).
    syncList(list, keys) {
        const want = keys.map((k) => this.view(k).box);
        want.forEach((box, i) => { if (list.children[i] !== box) list.insertBefore(box, list.children[i] ?? null); });
        while (list.children.length > want.length) list.lastElementChild.remove();
    }

    render() {
        const ids = new Set(this.state.blocks.map((b) => b.id));
        for (const key of [...this.views.keys()]) {
            if (typeof key !== "string" && !ids.has(key)) {
                this.views.get(key).box.remove();
                this.views.delete(key);
            }
        }
        const order = this.ordered();
        this.syncList(this.posList, ["base-pos", ...this.ofKind("pos").map((b) => b.id)]);
        this.syncList(this.negList, ["base-neg", ...this.ofKind("neg").map((b) => b.id)]);
        this.updateView(this.view("base-pos"), -1);
        this.updateView(this.view("base-neg"), -1);
        for (const b of order) this.updateView(this.view(b.id), order.indexOf(b));
        this.updateZero();
        this.fit();
    }

    // Does the negative that would be encoded have text (BASE + negative
    // blocks that count, comments removed)? Unknown while BASE comes from
    // its input: then Ø neg may apply.
    negHasText() {
        if (this.baseLinked("base-neg")) return false;
        const texts = [this.state.base.neg, ...this.ofKind("neg").filter((b) => this.isOn(b)).map((b) => b.text)];
        return texts.some((t) => stripComments(t).trim() !== "");
    }

    // Ø neg acts only on an empty negative: dimmed and not clickable while
    // the negative has text (its state is kept).
    updateZero() {
        this.zeroInactive = this.negHasText();
        this.btnZero.classList.toggle("on", !!this.state.zero_neg);
        this.btnZero.classList.toggle("inactive", this.zeroInactive);
        this.btnZero.title = this.zeroInactive
            ? "Inactive: the negative has text, which is encoded as usual. Ø neg only acts on an empty negative."
            : `Empty negative → zeroed-out conditioning (as ConditioningZeroOut) instead of encoding "". `
                + `Now: ${this.state.zero_neg ? "zero out" : "encode empty"}. For models that ignore the negative (e.g. Flux at CFG 1).`;
    }

    // The node follows the content height (no scrolling inside).
    fit() {
        cancelAnimationFrame(this.fitRaf);
        this.fitRaf = requestAnimationFrame(() => {
            if (!this.shown()) return; // out of view: keep the size (see resizeObs)
            const node = this.node;
            const want = node.computeSize()[1];
            if (Math.abs(node.size[1] - want) > 1) node.setSize([node.size[0], want]);
            node.setDirtyCanvas?.(true, true);
        });
    }
}

// (The widget-only sockets - prompt, separator, used_outputs - are removed
// for all of the pack's nodes in forge_inpaint_canvas.js, WIDGET_ONLY_INPUTS.)

// Hidden "separator" input: its prompt value is the Block separator setting
// at queue time ("\n" in the setting = line break).
function bindSeparatorWidget(node) {
    const w = node.widgets?.find((x) => x.name === "separator");
    if (!w) return;
    w.hidden = true;
    w.serializeValue = () => String(getSetting(SETTING_SEPARATOR, "\\n")).replace(/\\n/g, "\n");
}

// Hidden "used_outputs" input: which outputs are connected ("0,2"), so a
// changed connection runs the node again instead of reusing a cached result
// (e.g. one made while the conditioning outputs were not connected).
function bindUsedOutputsWidget(node) {
    const w = node.widgets?.find((x) => x.name === "used_outputs");
    if (!w) return;
    w.hidden = true;
    w.serializeValue = () => (node.outputs || [])
        .map((o, i) => (o?.links?.length ? i : null)).filter((i) => i !== null).join(",");
}

app.registerExtension({
    name: "XenoForgeInpaintCanvas.Prompt",

    settings: [
        {
            id: SETTING_SEPARATOR,
            category: ["XenoForge", "Prompt", "Block separator"],
            name: "Block separator (between BASE and the blocks)",
            tooltip: "Put between BASE and the blocks when the prompt is assembled. Default \\n = line break; e.g. \", \" for one line.",
            type: "text",
            defaultValue: "\\n",
        },
        {
            id: SETTING_CLOSE_ON_OFF,
            category: ["XenoForge", "Prompt", "Close on switch off"],
            name: "Switching a block off closes it",
            tooltip: "An open block closes when you switch it off (dot, Alt+number, or solo on another block). Switching it on again doesn't open it.",
            type: "boolean",
            defaultValue: true,
        },
        ...AUTOCOMPLETE_SETTINGS,
    ],

    setup() {
        document.head.appendChild(h("style", {}, CSS));
        refreshFileList();
        // Alt+1..9,0 toggles blocks 1-10 (positive first, then negative);
        // Alt+Shift+digit = solo. Global; Alt only (Ctrl+Alt = AltGr on
        // German keyboards is left alone). Goes to the last used prompt node
        // in the shown graph, else the first one there.
        window.addEventListener("keydown", (e) => {
            if (!e.altKey || e.ctrlKey || e.metaKey) return;
            const m = /^Digit(\d)$/.exec(e.code);
            if (!m) return;
            const graph = app.canvas?.graph ?? app.graph;
            const nodes = (graph?._nodes ?? graph?.nodes ?? []).filter((n) => n.constructor?.comfyClass === NODE_CLASS && n.xfpEditor);
            if (!nodes.length) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.repeat) return;
            const target = nodes.includes(lastUsed) ? lastUsed : nodes[0];
            const d = Number(m[1]);
            target.xfpEditor.toggleIndex(d === 0 ? 9 : d - 1, e.shiftKey);
        }, true);
    },

    getCustomWidgets() {
        return {
            [WIDGET_TYPE](node, inputName) {
                const editor = new PromptEditor(node);
                node.xfpEditor = editor;
                const widget = node.addDOMWidget(inputName, WIDGET_TYPE, editor.root, {
                    socketless: true, // the frontend adds an input socket unless the widget says so
                    getValue: () => editor.getValue(),
                    setValue: (v) => editor.setValue(v),
                    getMinHeight: () => editor.wantedHeight(),
                    getMaxHeight: () => editor.wantedHeight(),
                });
                // What is queued: every text with {a|b|c} resolved, as ComfyUI
                // does for its own prompt fields. The workflow keeps the raw
                // texts (widget value).
                widget.serializeValue = () => editor.queuedValue();
                return { widget };
            },
        };
    },

    nodeCreated(node) {
        if (node.constructor?.comfyClass !== NODE_CLASS) return;
        bindSeparatorWidget(node);
        bindUsedOutputsWidget(node);
        // A BASE input connected / disconnected: show "← from input" / the text.
        const onConnectionsChange = node.onConnectionsChange;
        node.onConnectionsChange = function (...args) {
            const r = onConnectionsChange?.apply(this, args);
            this.xfpEditor?.render();
            return r;
        };
        const onConfigure = node.onConfigure;
        node.onConfigure = function (...args) {
            const r = onConfigure?.apply(this, args);
            this.xfpEditor?.render();
            return r;
        };
        const onRemoved = node.onRemoved;
        node.onRemoved = function (...args) {
            this.xfpEditor?.resizeObs.disconnect();
            return onRemoved?.apply(this, args);
        };
        const [w] = node.size;
        node.setSize([Math.max(w, 400), node.size[1]]);
        node.xfpEditor?.fit();
        if (!node.xfpEditor) console.warn(TAG, "editor widget missing on node", node.id);
    },
});
