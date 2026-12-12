// Tag autocomplete for XenoForge Prompt's text fields, after the model of
// a1111-sd-webui-tagcomplete (MIT): tag lists in its CSV format
// (name,type,count,"aliases"), type colours, arrows / Tab / Enter / Esc.
//
// Lists come from the server (prompt_tags.py): the pack's tags/ folder and
// ComfyUI/user/xenoforge_tags/. Chosen in Settings > XenoForge >
// Autocomplete, with the extra list (e.g. model-specific quality tags) shown
// before the results. Arrow-down on the last entry or "▾ more" loads the
// next page. Accepted tags are counted in the browser (localStorage) and, if
// the setting is on, tags you use often come first.
//
// Text is inserted with execCommand("insertText") so the field's own undo
// (Ctrl+Z) takes it back.
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const API = "/xenoforge-prompt";
const S = {
    tagFile: "XenoForgePrompt.TagFile",
    extraFile: "XenoForgePrompt.ExtraTagFile",
    maxResults: "XenoForgePrompt.MaxResults",
    underscores: "XenoForgePrompt.ReplaceUnderscores",
    escape: "XenoForgePrompt.EscapeParentheses",
    tagSep: "XenoForgePrompt.TagSeparator",
    usageSort: "XenoForgePrompt.UsageSort",
};
const NONE = "none";
const DEFAULT_TAG_FILE = "pack/DBRE6_combi_tags_2024_12_01.csv";
const DEFAULT_EXTRA_FILE = "pack/extra-quality-tags-noob.csv";
const USAGE_KEY = "XenoForgePrompt.tagUsage";
const MAX_SHOWN = 100;
const TAG = "[XenoForge Prompt]";

// tagcomplete's type colours (danbooru: 0 general, 1 artist, 3 copyright,
// 4 character, 5 meta).
const TYPE_COLORS = { 0: "#4fa3ff", 1: "#e05050", 3: "#c070f0", 4: "#40c070", 5: "#f0a030" };

function getSetting(id, fallback) {
    const v = app.extensionManager?.setting?.get(id);
    return v === undefined || v === null ? fallback : v;
}

// --- tag lists -----------------------------------------------------------

let fileList = [DEFAULT_TAG_FILE, DEFAULT_EXTRA_FILE];
async function refreshFileList() {
    try {
        const r = await api.fetchApi(`${API}/tag-files`);
        if (r.ok) fileList = (await r.json()).files ?? fileList;
    } catch (e) {
        console.warn(TAG, "tag file list:", e);
    }
}

// One CSV line -> fields (quotes and "" inside quotes).
function csvFields(line) {
    const out = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quoted) {
            if (c === '"') {
                if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
            } else cur += c;
        } else if (c === '"') quoted = true;
        else if (c === ",") { out.push(cur); cur = ""; }
        else cur += c;
    }
    out.push(cur);
    return out;
}

function parseCsv(text) {
    const tags = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const [name, type, third, aliases] = csvFields(line);
        if (!name) continue;
        const count = /^\d+$/.test(third ?? "") ? Number(third) : null;
        tags.push({
            name,
            lname: name.toLowerCase(),
            type: Number(type) || 0,
            count,
            desc: count === null ? (third ?? "") : "",
            aliases: (aliases ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean),
        });
    }
    return tags;
}

const lists = new Map(); // file ref -> Promise<tags[]>
function loadList(ref) {
    if (!ref || ref === NONE) return Promise.resolve([]);
    if (!lists.has(ref)) {
        lists.set(ref, (async () => {
            const r = await api.fetchApi(`${API}/tag-file?file=${encodeURIComponent(ref)}`);
            if (!r.ok) throw new Error(`${r.status} ${ref}`);
            return parseCsv(await r.text());
        })().catch((e) => {
            console.warn(TAG, "tag list not loaded:", e);
            lists.delete(ref); // try again next time
            return [];
        }));
    }
    return lists.get(ref);
}

// --- usage counts ----------------------------------------------------------

let usage = null;
function usageMap() {
    if (!usage) {
        try { usage = JSON.parse(localStorage.getItem(USAGE_KEY) || "{}") || {}; } catch { usage = {}; }
    }
    return usage;
}
function countUse(name) {
    const u = usageMap();
    u[name] = (u[name] || 0) + 1;
    try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch { /* full / private mode */ }
}

// --- search ---------------------------------------------------------------

// Matches for query q (lowercase, spaces as underscores), best first: extra
// list, then names starting with q, aliases starting with q, names with a
// later word starting with q (after "_"). With usage sort, tags you used before come first.
function search(q, main, extra, limit) {
    const seen = new Set();
    const out = [];
    const push = (tag, alias) => {
        if (out.length >= limit || seen.has(tag.name)) return;
        seen.add(tag.name);
        out.push({ tag, alias });
    };
    const starts = [];
    const aliased = [];
    const contains = [];
    const wordStart = `_${q}`; // inside a name only at a word start: "hair" finds long_hair, not chair
    for (const t of extra) if (t.lname.startsWith(q) || t.lname.includes(q)) push(t, null);
    if (getSetting(S.usageSort, true)) {
        const u = usageMap();
        const used = main.filter((t) => u[t.name] && t.lname.startsWith(q)).sort((a, b) => u[b.name] - u[a.name]);
        for (const t of used) push(t, null);
    }
    for (const t of main) {
        if (starts.length >= limit) break;
        if (t.lname.startsWith(q)) starts.push(t);
        else if (aliased.length < limit && t.aliases.some((a) => a.startsWith(q))) aliased.push(t);
        else if (contains.length < limit && q.length > 1 && t.lname.includes(wordStart)) contains.push(t);
    }
    for (const t of starts) push(t, null);
    for (const t of aliased) push(t, t.aliases.find((a) => a.startsWith(q)));
    for (const t of contains) push(t, null);
    return out;
}

// --- caret position -----------------------------------------------------------

// Screen position of the textarea's caret (bottom left), via a mirror div
// with the same text styles. Scaled like the textarea (workflow zoom).
const MIRROR_PROPS = ["boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "fontFamily", "fontSize",
    "fontWeight", "fontStyle", "letterSpacing", "lineHeight", "textTransform", "wordSpacing", "textIndent",
    "whiteSpace", "wordWrap", "overflowWrap", "tabSize"];
function caretPoint(ta) {
    const style = getComputedStyle(ta);
    const mirror = document.createElement("div");
    for (const p of MIRROR_PROPS) mirror.style[p] = style[p];
    Object.assign(mirror.style, { position: "absolute", visibility: "hidden", top: "0", left: "-9999px",
        whiteSpace: "pre-wrap", wordWrap: "break-word", width: `${ta.offsetWidth}px` });
    mirror.textContent = ta.value.slice(0, ta.selectionEnd);
    const mark = document.createElement("span");
    mark.textContent = "​";
    mirror.append(mark);
    document.body.append(mirror);
    const x = mark.offsetLeft;
    const y = mark.offsetTop + mark.offsetHeight;
    mirror.remove();
    const rect = ta.getBoundingClientRect();
    const scale = ta.offsetWidth ? rect.width / ta.offsetWidth : 1;
    return { x: rect.left + (x - ta.scrollLeft) * scale, y: rect.top + (y - ta.scrollTop) * scale };
}

// --- the popup ----------------------------------------------------------------

const CSS = `
.xfp-ac { position: fixed; z-index: 10000; min-width: 220px; max-width: 420px; font: 13px/1.3 sans-serif;
    background: var(--comfy-menu-bg, #202020); color: var(--input-text, #ddd); border: 1px solid var(--border-color, #555);
    border-radius: 5px; box-shadow: 0 4px 14px rgba(0,0,0,.5); padding: 2px 0; }
.xfp-ac-item { display: flex; gap: 10px; padding: 2px 8px; cursor: pointer; white-space: nowrap; }
.xfp-ac-item.sel { background: rgba(100, 170, 255, .25); }
.xfp-ac-name { flex: 1; overflow: hidden; text-overflow: ellipsis; }
.xfp-ac-alias { color: var(--descrip-text, #999); }
.xfp-ac-meta { color: var(--descrip-text, #888); font-size: 11px; }
.xfp-ac-more { color: var(--descrip-text, #888); font-size: 11px; padding: 2px 8px; cursor: pointer; }
.xfp-ac-more:hover { color: var(--input-text, #fff); }
`;
let cssAdded = false;

const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

class Autocomplete {
    constructor(ta) {
        this.ta = ta;
        this.el = null;
        this.items = [];
        this.sel = 0;
        this.limit = 0;
        this.word = null; // { start, end, q }
        this.seq = 0;
        this.skipInput = false;
        ta.addEventListener("input", () => {
            if (this.skipInput) { this.skipInput = false; return; }
            this.update(false);
        });
        ta.addEventListener("keydown", (e) => this.onKey(e));
        ta.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== ta) this.close(); }, 150));
        ta.addEventListener("click", () => this.close());
    }

    // The word being typed: from the last comma / line break before the
    // caret, without leading spaces and opening brackets. None while a
    // weight is typed ("tag:1.2") or text is selected.
    currentWord() {
        const ta = this.ta;
        if (ta.selectionStart !== ta.selectionEnd) return null;
        const end = ta.selectionEnd;
        const before = ta.value.slice(0, end);
        let start = Math.max(before.lastIndexOf(","), before.lastIndexOf("\n")) + 1;
        while (start < end && /[\s([{]/.test(before[start])) start++;
        const text = before.slice(start);
        if (!text || /[:)\]}]/.test(text)) return null;
        return { start, end, q: text.toLowerCase().replace(/\\(.)/g, "$1").replace(/ /g, "_") };
    }

    async update(more) {
        const word = this.currentWord();
        const tagFile = getSetting(S.tagFile, DEFAULT_TAG_FILE);
        const extraFile = getSetting(S.extraFile, DEFAULT_EXTRA_FILE);
        if (!word || (tagFile === NONE && extraFile === NONE)) return this.close();
        const page = Math.min(Math.max(Math.round(Number(getSetting(S.maxResults, 5)) || 5), 1), 15);
        this.limit = more ? Math.min(this.limit + page, MAX_SHOWN) : page;
        const seq = ++this.seq;
        const [main, extra] = await Promise.all([loadList(tagFile), loadList(extraFile)]);
        if (seq !== this.seq || document.activeElement !== this.ta) return;
        const items = search(word.q, main, extra, this.limit);
        if (!items.length) return this.close();
        this.word = word;
        this.items = items;
        this.hasMore = items.length >= this.limit && this.limit < MAX_SHOWN;
        if (!more) this.sel = 0;
        this.sel = Math.min(this.sel, items.length - 1);
        this.draw();
    }

    draw() {
        if (!cssAdded) {
            document.head.append(Object.assign(document.createElement("style"), { textContent: CSS }));
            cssAdded = true;
        }
        if (!this.el) {
            this.el = document.createElement("div");
            this.el.className = "xfp-ac";
            // Keep the focus in the textarea while clicking the list.
            this.el.addEventListener("mousedown", (e) => e.preventDefault());
            document.body.append(this.el);
        }
        const rows = this.items.map(({ tag, alias }, i) => {
            const row = document.createElement("div");
            row.className = `xfp-ac-item${i === this.sel ? " sel" : ""}`;
            const name = document.createElement("span");
            name.className = "xfp-ac-name";
            name.style.color = TYPE_COLORS[tag.type] ?? "";
            if (alias) {
                const a = document.createElement("span");
                a.className = "xfp-ac-alias";
                a.textContent = `${alias} → `;
                name.append(a);
            }
            name.append(tag.name);
            const meta = document.createElement("span");
            meta.className = "xfp-ac-meta";
            meta.textContent = tag.count !== null ? fmtCount(tag.count) : tag.desc;
            row.append(name, meta);
            row.addEventListener("click", () => this.accept(i));
            return row;
        });
        if (this.hasMore) {
            const more = document.createElement("div");
            more.className = "xfp-ac-more";
            more.textContent = "▾ more";
            more.addEventListener("click", () => this.update(true));
            rows.push(more);
        }
        this.el.replaceChildren(...rows);
        const p = caretPoint(this.ta);
        const h = this.el.offsetHeight;
        const top = p.y + 2 + h > window.innerHeight ? Math.max(0, p.y - h - 20) : p.y + 2;
        Object.assign(this.el.style, { left: `${Math.min(p.x, window.innerWidth - this.el.offsetWidth - 4)}px`, top: `${top}px` });
        this.el.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
    }

    close() {
        this.seq++;
        this.el?.remove();
        this.el = null;
        this.items = [];
        this.word = null;
    }

    onKey(e) {
        if (!this.el || !this.items.length) return;
        const stop = () => { e.preventDefault(); e.stopPropagation(); };
        if (e.key === "ArrowDown") {
            stop();
            if (this.sel < this.items.length - 1) { this.sel++; this.draw(); }
            else if (this.hasMore) { this.sel++; this.update(true); }
        } else if (e.key === "ArrowUp") {
            stop();
            if (this.sel > 0) { this.sel--; this.draw(); }
        } else if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && !e.ctrlKey && !e.altKey) {
            stop();
            this.accept(this.sel);
        } else if (e.key === "Escape") {
            stop();
            this.close();
        } else if (["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
            this.close();
        }
    }

    // Replace the typed word with the tag (formatted by the settings).
    accept(i) {
        const item = this.items[i];
        const word = this.word;
        if (!item || !word) return;
        const ta = this.ta;
        let text = item.tag.name;
        // Underscores -> spaces, except in emoticons like ^_^ or o_o.
        if (getSetting(S.underscores, true) && /[a-z0-9]{2}/i.test(text)) text = text.replace(/_/g, " ");
        if (getSetting(S.escape, true)) text = text.replace(/([()])/g, "\\$1");
        const sep = String(getSetting(S.tagSep, ", ")).replace(/\\n/g, "\n");
        if (sep && !ta.value.slice(word.end).startsWith(sep.trim() || sep)) text += sep;
        countUse(item.tag.name);
        this.close();
        ta.focus();
        ta.setSelectionRange(word.start, word.end);
        this.skipInput = true;
        if (!document.execCommand("insertText", false, text)) {
            // Fallback (no undo step): set the value directly.
            ta.setRangeText(text, word.start, word.end, "end");
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        }
    }
}

export function attachAutocomplete(ta) {
    if (!ta.xfpAutocomplete) ta.xfpAutocomplete = new Autocomplete(ta);
}

// The tag list setting options: the files the server lists, plus "none".
const fileOptions = (value) => {
    const opts = [NONE, ...fileList];
    if (value && !opts.includes(value)) opts.push(value);
    return opts;
};

export const AUTOCOMPLETE_SETTINGS = [
    {
        id: S.tagFile,
        category: ["XenoForge", "Prompt: Autocomplete", "Tag list"],
        name: "Tag list",
        tooltip: "CSV in tagcomplete format (name,type,count,\"aliases\"). pack/ = shipped with the node, "
            + "user/ = your own files in ComfyUI/user/xenoforge_tags/ (reload the page after adding one). none = no autocomplete.",
        type: "combo",
        options: fileOptions,
        defaultValue: DEFAULT_TAG_FILE,
    },
    {
        id: S.extraFile,
        category: ["XenoForge", "Prompt: Autocomplete", "Extra list"],
        name: "Extra tag list (shown first)",
        tooltip: "A small list shown before the results, e.g. model-specific quality / aesthetic / date tags that are not on the booru sites. none = off.",
        type: "combo",
        options: fileOptions,
        defaultValue: DEFAULT_EXTRA_FILE,
    },
    {
        id: S.maxResults,
        category: ["XenoForge", "Prompt: Autocomplete", "Max results"],
        name: "Suggestions shown",
        tooltip: "How many suggestions at once (1-15). Arrow-down on the last one or \"▾ more\" shows the next ones.",
        type: "slider",
        attrs: { min: 1, max: 15, step: 1 },
        defaultValue: 5,
    },
    {
        id: S.underscores,
        category: ["XenoForge", "Prompt: Autocomplete", "Underscores"],
        name: "Replace underscores with spaces",
        tooltip: "long_hair -> long hair (emoticons like ^_^ stay as they are)",
        type: "boolean",
        defaultValue: true,
    },
    {
        id: S.escape,
        category: ["XenoForge", "Prompt: Autocomplete", "Parentheses"],
        name: "Escape parentheses",
        tooltip: "pokemon (creature) -> pokemon \\(creature\\), so they are not read as weight brackets",
        type: "boolean",
        defaultValue: true,
    },
    {
        id: S.tagSep,
        category: ["XenoForge", "Prompt: Autocomplete", "Tag separator"],
        name: "Tag separator (after an inserted tag)",
        tooltip: "Added after a tag inserted by the autocomplete. Default \", \". \\n = line break; empty = nothing.",
        type: "text",
        defaultValue: ", ",
    },
    {
        id: S.usageSort,
        category: ["XenoForge", "Prompt: Autocomplete", "Usage"],
        name: "Tags you use often come first",
        tooltip: "Counts the tags you accept (stored in this browser) and shows those first",
        type: "boolean",
        defaultValue: true,
    },
];

export { refreshFileList };
