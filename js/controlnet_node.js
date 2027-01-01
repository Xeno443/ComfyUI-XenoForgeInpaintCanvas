// XenoForge ControlNet, frontend: an image area (see ImageInputArea) that shows
// the image or its map, and only the settings of the chosen type.
//
// "Preview map" asks the server route in controlnet_node.py (depth and pose: a
// small job in the queue, they need a model) and has
// no effect on a run: that makes its own map and sends it back to be shown here
// (onExecuted). Once a preview is there it follows the sliders. The map shown is
// kept as a file next to the image (saveMap), so it is back after a reload.
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { el, iconButton, addUiWidget, uploadBlob, viewUrl, loadImageElement } from "./forge_inpaint_canvas.js";
import { ImageInputArea, addRunButton } from "./image_input_area.js";
import { runJob, Cancelled } from "./side_job.js";

const NODE_CLASS = "XenoForgeControlNet";
const WIDGET_TYPE = "XENOFORGE_CONTROLNET";
const PREVIEW = "Preview map";
const PROP_FILES = "controlnet_files"; // node property: type -> control_model picked last
const SETTING_VIEW = "XenoForgeControlNet.OpenMapsAs"; // "overlay" or "map"
const views = new WeakMap(); // node -> ControlNetView

// type -> its preprocessors (first = default) -> their settings. Same names as
// TYPES in controlnet_node.py.
const NONE = "none (image is a map)";
const TYPES = {
    "Canny": { "canny": ["low_threshold", "high_threshold"], [NONE]: [] },
    "Depth": { "Depth Anything 3": ["brightness"], [NONE]: [] },
    "OpenPose": { "SDPose": ["hands", "face"], [NONE]: [] },
    "Scribble": { "XDoG": ["xdog_threshold"], "HED": [], [NONE]: [] },
    "Lineart": { "anime": [], "realistic": [], "standard (black on white)": [], [NONE]: [] },
};
const SETTINGS = [...new Set(Object.values(TYPES).flatMap((m) => Object.values(m).flat()))];
const WITH_MODEL = ["Depth Anything 3", "SDPose", "HED", "anime", "realistic"]; // WITH_MODEL in controlnet_node.py
const JOB_NODE = "xf-controlnet-map"; // not a number: can't be taken for a node of the open workflow
const DIM = 0.5; // overlay: brightness of the image under lines
const SOLID_OPACITY = 0.6; // overlay: a depth map over the image
const PROP_MAP = "controlnet_map"; // node property: { key, map, image, sized }, see saveMap()
const SAVE_MS = 1000; // a map that stays this long is saved: not every slider step
const FOLLOW_MS = 120; // pause after a slider move before the preview is redone

// What a file name says it is for; a union or mixed file fits everything.
const FILE_MIXED = /union|promax|any-?test/i;
const FILE_TYPES = { Canny: /canny/i, Depth: /depth|midas/i, OpenPose: /pose/i, Scribble: /scribble|hed|pidi|softedge/i, Lineart: /line-?art|manga_?line/i };
function fileFor(name, type) {
    if (!name || FILE_MIXED.test(name) || FILE_TYPES[type].test(name)) return null;
    return Object.keys(FILE_TYPES).find((t) => FILE_TYPES[t].test(name)) ?? null;
}

const findWidget = (node, name) => node.widgets?.find((w) => w.name === name);
const fileRef = (f) => `${f.subfolder ? `${f.subfolder}/` : ""}${f.filename} [${f.type}]`;
const fileUrl = (f) => viewUrl(fileRef(f));
const freeUrl = (url) => { if (url.startsWith("blob:")) URL.revokeObjectURL(url); };
const isConnected = (node, name) => node.inputs?.find((i) => i.name === name)?.link != null;

// ----- separator: a thin line with a label between groups of widgets -----

const SEPARATOR_HEIGHT = 20;

// No value, not saved. Returns { widget, setText }.
function addSeparator(node, name, text) {
    const line = (flex) => {
        const e = el("span");
        Object.assign(e.style, { flex, height: "1px", background: "var(--muted-foreground, #aaa)", opacity: "0.5" });
        return e;
    };
    const label = el("span", { text });
    const root = el("div", {}, [line("0 0 12px"), label, line("1 1 0")]);
    Object.assign(root.style, {
        display: "flex", alignItems: "center", gap: "8px", boxSizing: "border-box",
        height: `${SEPARATOR_HEIGHT}px`, maxHeight: `${SEPARATOR_HEIGHT}px`, padding: "0 6px", overflow: "hidden",
        font: "12px sans-serif", color: "var(--muted-foreground, #aaa)", whiteSpace: "nowrap",
        pointerEvents: "none", // clicks and the wheel go to the node
    });
    // + 4: the frontend makes the element 4 px smaller than its row (see save_node.js).
    const height = () => SEPARATOR_HEIGHT + 4;
    const widget = node.addDOMWidget(name, "XENOFORGE_SEPARATOR", root, { serialize: false, margin: 0, getMinHeight: height, getMaxHeight: height });
    widget.serialize = false; // not in widgets_values either
    return { widget, setText: (t, warn = false) => { label.textContent = t; label.style.color = warn ? "#facc15" : ""; } };
}

// A widget that was just added (= the last one) goes in front of another.
function moveBefore(node, widget, name) {
    const list = node.widgets;
    list.splice(list.indexOf(widget), 1);
    list.splice(list.findIndex((w) => w.name === name), 0, widget);
}

class ControlNetView extends ImageInputArea {
    buildDom() {
        this.src = null; // URL of the image in the node
        this.fed = null; // { ref, url, w, h }: the connected image, as the last run used it
        this.map = null; // { url, w, h }
        this.peek = null; // view button pressed: only until the next map or another image
        this.mapToken = 0; // a newer map or image replaces what is still on its way
        this.again = null; // asked for while a preview was made: "follow" or "button"
        this.timer = null;
        this.saveTimer = null;
        this.loading = false; // node is being configured (workflow loaded, undo)
        this.runSize = null; // final size of the last run with width / height connected
        this.fileInput = el("input", { type: "file", accept: "image/*", class: "fic-file" });
        this.image = el("img", { class: "fic-image", draggable: "false" });
        this.mapImage = el("img", { class: "fic-image", draggable: "false" }); // above the image
        this.hint = el("div", { class: "fic-hint" });
        // Focus sink as on the canvas (FOCUS_SINK there).
        this.keySink = el("textarea", { class: "fic-keys", readonly: "", tabindex: "-1", "aria-hidden": "true", autocomplete: "off", spellcheck: "false" });
        this.stage = el("div", { class: "fic-stage", "data-capture-wheel": "true" }, [this.image, this.mapImage, this.hint, this.keySink]);
        this.focusEl = this.keySink;
        this.sizes = el("span", { class: "fic-box", title: "Size of what is shown" });
        this.what = el("span", { class: "fic-target" }); // yellow = no map yet, green = there is one
        const bottomBar = this.buildBottomBar([this.sizes, this.what]);
        this.modeButtons = {
            image: iconButton("image", "Image", "Show the image"),
            map: iconButton("map", "Map", "Show the map"),
            overlay: iconButton("layers", "Overlay", "Show the map over the image"),
        };
        for (const [mode, button] of Object.entries(this.modeButtons)) {
            button.querySelector(".fic-label")?.remove(); // icon only at any width: six labels are too many
            button.addEventListener("click", () => { this.peek = mode; this.show(); });
            this.btnCopy.before(button);
        }
        this.btnCopy.before(el("div", { class: "fic-sep" }));
        this.root = this.buildRoot([this.stage, bottomBar, this.fileInput]);
        this.bars = [bottomBar];
        this.show();
        this.bindEvents();
        this.bindViewEvents();
    }

    // ----- ImageArea hooks -----

    // { ref, url, w, h } of the image in use, or null. With an image connected the
    // one in the node is not used: not shown either.
    picture() {
        if (this.imageConnected()) return this.fed;
        return this.source && { ref: this.ref, url: this.src, w: this.source.w, h: this.source.h };
    }
    hasImage() { return !!this.picture(); }
    // "image", "map" or "overlay"; without a map or image what there is.
    shownMode() {
        if (!this.map) return "image";
        if (!this.hasImage()) return "map";
        return this.peek ?? (app.extensionManager?.setting?.get(SETTING_VIEW) === "map" ? "map" : "overlay");
    }
    contentSize() { return this.shownMode() !== "image" ? this.map : this.picture(); }
    layers() { return [this.image, this.mapImage]; }
    copySource() {
        if (!this.contentSize()) return null;
        const mode = this.shownMode();
        return mode === "overlay" ? this.overlayCanvas() : mode === "map" ? this.mapImage : this.image;
    }
    copyTitle() { return "Copy what is shown (image, map or overlay) to the clipboard (PNG, Ctrl+C)"; }

    // ----- showing -----

    imageConnected() { return isConnected(this.node, "image"); }
    isMapAlready() { return this.widgetValue("preprocessor") === NONE; }

    show() {
        const mode = this.shownMode();
        const size = this.contentSize();
        const put = (img, url) => {
            if (!url) img.removeAttribute("src");
            else if (img.src !== url) img.src = url;
            img.style.display = url ? "" : "none";
        };
        put(this.image, size && mode !== "map" ? this.picture().url : null);
        put(this.mapImage, mode !== "image" ? this.map.url : null);
        const overlay = mode === "overlay";
        // cover: the same crop as the map (fit in controlnet_node.py).
        this.image.style.objectFit = overlay ? "cover" : "";
        this.image.style.filter = overlay && !this.isSolid() ? `brightness(${DIM})` : "";
        this.mapImage.style.mixBlendMode = overlay && !this.isSolid() ? "screen" : "";
        this.mapImage.style.opacity = overlay && this.isSolid() ? String(SOLID_OPACITY) : "";
        this.hint.style.display = size ? "none" : "";
        this.hint.textContent = this.imageConnected() ? "Image input connected" : "Drop, paste (Ctrl+V) or load an image";
        this.sizes.textContent = size ? `${size.w}×${size.h}` : "";
        this.what.textContent = !size ? "" : this.map ? mode : this.isMapAlready() ? "used as map" : "no map yet";
        this.what.title = this.map || this.isMapAlready() ? "" : "Preview map shows it; a run makes it in any case";
        if (size && this.imageConnected()) {
            this.what.textContent += " (last run)";
            this.what.title = "The connected image as the last run used it. A new one is shown with the next run";
        }
        this.what.classList.toggle("fic-done", !!this.map || this.isMapAlready());
        for (const [name, button] of Object.entries(this.modeButtons)) {
            button.classList.toggle("fic-active", !!size && name === mode);
            button.disabled = name === "map" ? !this.map : !this.hasImage() || (name === "overlay" && !this.map);
        }
        this.layout();
    }

    // A depth map covers everything; the other maps are lines on empty black.
    isSolid() { return this.widgetValue("type") === "Depth"; }

    // The overlay as one picture, drawn as show() lays it out.
    overlayCanvas() {
        const { w, h } = this.map;
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        const pic = this.picture();
        const f = Math.max(w / pic.w, h / pic.h);
        const iw = pic.w * f, ih = pic.h * f;
        if (!this.isSolid()) ctx.filter = `brightness(${DIM})`;
        ctx.drawImage(this.image, (w - iw) / 2, (h - ih) / 2, iw, ih);
        ctx.filter = "none";
        if (this.isSolid()) ctx.globalAlpha = SOLID_OPACITY;
        else ctx.globalCompositeOperation = "screen";
        ctx.drawImage(this.mapImage, 0, 0, w, h);
        return Object.assign(c, { complete: true, naturalWidth: w, naturalHeight: h }); // as copyImage() asks an <img>
    }

    // showIt: a new map, opens as set in the settings; else the view stays as it is.
    setMap(url, w, h, showIt) {
        this.freeMap();
        this.map = { url, w, h };
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => this.saveMap(), SAVE_MS);
        if (showIt) this.peek = null;
        this.show();
    }

    freeMap() {
        if (this.map) freeUrl(this.map.url);
        this.map = null;
    }

    // ----- the map as a file, for after a reload -----

    // What the map belongs to; a saved one is only used if all of it is unchanged.
    mapKey() {
        const values = ["type", "preprocessor", ...SETTINGS].map((name) => this.widgetValue(name));
        return JSON.stringify([this.imageConnected() ? "connected" : this.ref, ...values]);
    }

    async saveMap() {
        const { map, fed } = this;
        if (!map) return;
        const key = this.mapKey();
        const upload = async (url) => uploadBlob(await (await fetch(url)).blob(), `image-${Date.now()}.png`);
        try {
            const ref = await upload(map.url);
            if (fed && !fed.ref.endsWith("[input]")) fed.ref = await upload(fed.url);
            const image = this.imageConnected() && fed ? fed.ref : null;
            if (this.map !== map || this.mapKey() !== key) return; // a newer one follows
            (this.node.properties ??= {})[PROP_MAP] = { key, map: ref, image, sized: !!this.runSize };
            app.graph?.change?.();
        } catch (err) {
            console.warn("[XenoForge ControlNet] map not saved:", err); // only missing after a reload
        }
    }

    async restoreMap() {
        const saved = this.node.properties?.[PROP_MAP];
        if (!saved || this.map || saved.key !== this.mapKey()) return;
        const token = ++this.mapToken;
        try {
            const [img, pic] = await Promise.all([saved.map, saved.image].map((ref) => ref && loadImageElement(viewUrl(ref))));
            if (token !== this.mapToken || this.map || saved.key !== this.mapKey()) return;
            if (this.imageConnected() && pic) this.fed = { ref: saved.image, url: pic.src, w: pic.naturalWidth, h: pic.naturalHeight };
            this.runSize = saved.sized ? { w: img.naturalWidth, h: img.naturalHeight } : null;
            this.setMap(img.src, img.naturalWidth, img.naturalHeight, false);
            clearTimeout(this.saveTimer); // it is a file already
            this.resetView();
        } catch { /* file cleaned up: no map, as before */ }
    }

    dropMap() {
        this.mapToken++;
        this.again = null;
        clearTimeout(this.timer);
        clearTimeout(this.saveTimer);
        this.freeMap();
        this.peek = null;
        this.show();
    }

    showSource(src, w, h) {
        this.src = src;
        this.source = { w, h };
        this.setStatus("");
        this.dropMap();
        this.resetView();
    }

    async restore(token) {
        if (!this.ref) return this.empty();
        try {
            const img = await loadImageElement(viewUrl(this.ref));
            if (token !== this.token) return;
            this.dropObjectUrl();
            this.showSource(img.src, img.naturalWidth, img.naturalHeight);
            this.restoreMap();
        } catch (err) {
            if (token === this.token) this.setStatus(`Restore failed: ${err.message}`, true);
        }
    }

    empty() {
        this.dropObjectUrl();
        this.src = null;
        this.source = null;
        this.setStatus("");
        this.dropMap();
        this.resetView();
    }

    dispose() {
        this.token++;
        this.mapToken++;
        clearTimeout(this.timer);
        clearTimeout(this.saveTimer);
        this.dropObjectUrl();
        this.freeMap();
    }

    // ----- map -----

    // A setting of the map was changed: a map that is there follows.
    settingChanged() {
        if (!this.map) return;
        if (!this.hasImage() || this.isMapAlready()) return this.dropMap();
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.preview(false), FOLLOW_MS);
    }

    // button: pressed by the user, so switch to the map.
    async preview(button = true) {
        if (this.imageConnected() && !this.fed) return this.flashStatus("The image comes from the workflow: run it once first", true);
        if (!this.hasImage()) return this.flashStatus("No image yet", true);
        if (this.busy) {
            if (button || !this.again) this.again = button ? "button" : "follow";
            return;
        }
        this.busy = true;
        const token = ++this.mapToken;
        const withModel = WITH_MODEL.includes(this.widgetValue("preprocessor"));
        if (button || withModel) this.setStatus("making the map...", false, true);
        let failed = null;
        try {
            if (this.upload) await this.upload;
            if (token !== this.mapToken) return;
            const { ref } = this.picture();
            if (!ref) throw new Error("the image was not uploaded - load it again");
            const size = isConnected(this.node, "width") && isConnected(this.node, "height") ? this.runSize : null;
            const url = await (withModel ? this.mapByJob(ref, size) : this.mapByRoute(ref, size));
            const img = await loadImageElement(url);
            if (token !== this.mapToken) return freeUrl(url);
            this.setMap(img.src, img.naturalWidth, img.naturalHeight, button);
        } catch (err) {
            failed = err;
        } finally {
            this.busy = false;
            if (button || withModel) this.setStatus("");
        }
        if (failed instanceof Cancelled) this.flashStatus("cancelled");
        else if (failed && token === this.mapToken) this.flashStatus(`Preview failed: ${failed.message}`, true);
        if (this.again) {
            const byButton = this.again === "button";
            this.again = null;
            this.preview(byButton);
        }
    }

    async mapByRoute(ref, size) {
        const body = { image: ref, preprocessor: this.widgetValue("preprocessor"), width: size?.w ?? 0, height: size?.h ?? 0 };
        for (const name of ["low_threshold", "high_threshold", "xdog_threshold"]) body[name] = Math.round(Number(this.widgetValue(name)));
        const res = await api.fetchApi("/xenoforge-controlnet/map", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `${res.status} ${res.statusText}`);
        return URL.createObjectURL(await res.blob());
    }

    async mapByJob(ref, size) {
        const inputs = {
            source: ref, preprocessor: this.widgetValue("preprocessor"), brightness: Number(this.widgetValue("brightness")), hands: !!this.widgetValue("hands"), face: !!this.widgetValue("face"),
            width: size?.w ?? 0, height: size?.h ?? 0,
        };
        const job = { [JOB_NODE]: { class_type: "XenoForgeControlNetMap", inputs } };
        // The only thing that counts in there is the download on first use.
        const texts = { out: JOB_NODE, key: "map_images", running: "making the map...", progress: (percent) => (percent < 100 ? `downloading the model ${percent} %` : "making the map...") };
        return fileUrl(await runJob(job, texts, (text) => this.setStatus(text, false, true)));
    }

    // The map a run has used, and the image if it was connected.
    async mapFromRun(file, source) {
        if (!file) return;
        const token = ++this.mapToken;
        try {
            const [img, pic] = await Promise.all([loadImageElement(fileUrl(file)), source ? loadImageElement(fileUrl(source)) : null]);
            if (token !== this.mapToken) return;
            this.fed = pic && { ref: fileRef(source), url: pic.src, w: pic.naturalWidth, h: pic.naturalHeight };
            const sized = isConnected(this.node, "width") && isConnected(this.node, "height");
            this.runSize = sized ? { w: img.naturalWidth, h: img.naturalHeight } : null;
            if (this.isMapAlready() && !this.imageConnected() && !sized) return; // the image itself
            this.setMap(img.src, img.naturalWidth, img.naturalHeight, true);
        } catch { /* temp file gone: nothing to show */ }
    }
}

// Type or preprocessor changed (or loaded): the type's list, only the settings
// that belong to it, and its name on the separator.
function updateSettings(node) {
    const type = findWidget(node, "type"), method = findWidget(node, "preprocessor");
    const methods = TYPES[type?.value];
    if (!methods || !method) return;
    method.options.values = Object.keys(methods);
    if (!(method.value in methods)) method.value = node.ficMethods?.[type.value] ?? Object.keys(methods)[0];
    for (const name of SETTINGS) {
        const w = findWidget(node, name);
        if (w) w.hidden = !methods[method.value].includes(name);
    }
    const button = findWidget(node, PREVIEW);
    if (button) button.hidden = method.value === NONE;
    node.ficSeparator?.setText(`${type.value} settings`);
    const other = fileFor(findWidget(node, "control_model")?.value, type.value);
    node.ficFileSeparator?.setText(other ? `ControlNet - this file looks made for ${other}` : "ControlNet", !!other);
    node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
    name: "XenoForgeInpaintCanvas.ControlNet",

    settings: [
        {
            id: SETTING_VIEW,
            category: ["XenoForge", "ControlNet", "Open maps as"],
            name: "Open maps as",
            tooltip: "How XenoForge ControlNet shows a new map (Preview map, a run, a reload). "
                + "The buttons in the node switch the view until the next map.",
            type: "combo",
            options: [{ value: "overlay", text: "Overlay (over the image)" }, { value: "map", text: "Map" }],
            defaultValue: "overlay",
            onChange: () => { for (const node of app.graph?.nodes ?? []) views.get(node)?.show(); },
        },
    ],

    getCustomWidgets() {
        return {
            [WIDGET_TYPE](node, inputName) {
                const view = new ControlNetView(node);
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
        node.ficMethods = {}; // type -> preprocessor picked last
        node.ficImageRef = () => null; // no "send" in the right-click menu: a control image
        const button = addRunButton(node, PREVIEW, () => view.preview());
        moveBefore(node, button, "control_model");
        node.ficSeparator = addSeparator(node, "separator_settings", "");
        moveBefore(node, node.ficSeparator.widget, "preprocessor");
        node.ficFileSeparator = addSeparator(node, "separator_controlnet", "ControlNet");
        moveBefore(node, node.ficFileSeparator.widget, "control_model");

        const onChange = (name, fn) => {
            const w = findWidget(node, name);
            if (!w) return;
            const callback = w.callback;
            w.callback = function (...args) {
                const r = callback?.apply(this, args);
                fn(w);
                return r;
            };
        };
        onChange("type", () => {
            const method = findWidget(node, "preprocessor");
            const type = findWidget(node, "type").value;
            method.value = node.ficMethods[type] ?? "";
            // Anima has one file per type: the one picked last for this type.
            const file = findWidget(node, "control_model"), known = node.properties?.[PROP_FILES]?.[type];
            if (file && known && (file.options?.values ?? []).includes(known)) file.value = known;
            updateSettings(node);
            view.dropMap();
        });
        onChange("preprocessor", (w) => {
            node.ficMethods[findWidget(node, "type").value] = w.value;
            updateSettings(node);
            view.dropMap();
        });
        onChange("control_model", (w) => {
            const type = findWidget(node, "type").value;
            (node.properties ??= {})[PROP_FILES] = { ...node.properties[PROP_FILES], [type]: w.value };
            updateSettings(node);
        });
        for (const name of SETTINGS) onChange(name, () => view.settingChanged());

        const configure = node.configure;
        node.configure = function (...args) {
            view.loading = true; // the wires are reported one by one: no reason to drop the map
            try { return configure.apply(this, args); } finally { view.loading = false; }
        };
        const onConfigure = node.onConfigure;
        node.onConfigure = function (...args) {
            const r = onConfigure?.apply(this, args);
            updateSettings(node); // type from the workflow
            view.show();
            setTimeout(() => view.restoreMap(), 0); // (a loaded image does it again when it is there)
            return r;
        };
        const onConnectionsChange = node.onConnectionsChange;
        node.onConnectionsChange = function (...args) {
            const r = onConnectionsChange?.apply(this, args);
            // (type, slot index, ...); type 1 = input side
            if (!view.loading && args[0] === 1 && this.inputs?.[args[1]]?.name === "image") {
                view.fed = null;
                view.dropMap();
            }
            return r;
        };
        const onExecuted = node.onExecuted;
        node.onExecuted = function (message, ...rest) {
            const r = onExecuted?.call(this, message, ...rest);
            view.mapFromRun(message?.map_images?.[0], message?.source_images?.[0]);
            return r;
        };
        const onRemoved = node.onRemoved;
        node.onRemoved = function (...args) {
            view.dispose();
            return onRemoved?.apply(this, args);
        };
        updateSettings(node);
        const [w, h] = node.size;
        node.setSize([Math.max(w, 460), Math.max(h, 870)]);
    },

    // "R" (refresh) puts all preprocessors back into the list.
    refreshComboInNodes() {
        for (const node of app.graph?.nodes ?? []) {
            if (node.constructor?.comfyClass === NODE_CLASS) updateSettings(node);
        }
    },

    getNodeMenuItems(node) {
        const view = views.get(node);
        return view ? [{ content: "Clear image", disabled: !view.source, callback: () => view.clear() }] : [];
    },
});
