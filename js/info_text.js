// Info box for our helper nodes (Inpaint Size from Mask, Inpaint Steps):
// shows the lines the Python node returns as ui text ({"text": [...]}) in a
// read-only text box after each run (the classic ui-text pattern, as core's
// Preview Any).

import { app } from "../../scripts/app.js";
import { ComfyWidgets } from "../../scripts/widgets.js";
import { bindRequireMaskWidget } from "./forge_inpaint_canvas.js";

const NODE_CLASSES = new Set(["XenoForgeInpaintSizeFromMask", "XenoForgeInpaintSteps"]);
const STEPS_CLASS = "XenoForgeInpaintSteps";
const INFO = "info";
const SETTING_MAX_STEPS = "XenoForgeInpaintCanvas.MaxSteps";
const DEFAULT_MAX_STEPS = 50;

// Inpaint Steps: the steps field's upper limit (arrows, dragging, typing)
// from the "Max steps" setting. The Python limit stays wide; a saved value
// above the setting is kept as it is.
function maxSteps() {
    const v = Math.round(Number(app.extensionManager?.setting?.get(SETTING_MAX_STEPS)));
    return Number.isFinite(v) && v >= 1 ? v : DEFAULT_MAX_STEPS;
}

function applyMaxSteps(node) {
    const w = node.widgets?.find((x) => x.name === "steps");
    if (!w) return;
    w.options.max = maxSteps();
    node.setDirtyCanvas?.(true, true);
}

app.registerExtension({
    name: "XenoForgeInpaintCanvas.InfoText",

    settings: [
        {
            id: SETTING_MAX_STEPS,
            category: ["XenoForge Inpaint Canvas", "Inpaint Steps", "Max steps"],
            name: "Max steps",
            tooltip: "Upper limit of the steps field on Inpaint Steps nodes.",
            type: "number",
            attrs: { min: 1, max: 10000, step: 1 },
            defaultValue: DEFAULT_MAX_STEPS,
            onChange: () => {
                for (const node of app.graph?.nodes || []) {
                    if (node.comfyClass === STEPS_CLASS) applyMaxSteps(node);
                }
            },
        },
    ],

    beforeRegisterNodeDef(nodeType, nodeData) {
        if (!NODE_CLASSES.has(nodeData.name)) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            bindRequireMaskWidget(this); // Inpaint Size from Mask only (no-op elsewhere)
            if (nodeData.name === STEPS_CLASS) applyMaxSteps(this);
            const w = ComfyWidgets.STRING(this, INFO, ["STRING", { multiline: true }], app).widget;
            // UI only: not in the prompt, not in widgets_values.
            w.serialize = false;
            w.options.serialize = false;
            if (w.inputEl) {
                w.inputEl.readOnly = true;
                w.inputEl.placeholder = "Details appear here after a run";
            }
            w.value = "";
            // Outputs already known (tab switch): after configure has set the id.
            setTimeout(() => showInfo(this, app.nodeOutputs?.[String(this.id)]), 0);
            return r;
        };

        const onExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            onExecuted?.apply(this, arguments);
            showInfo(this, message);
        };
    },

    // Outputs restored without a run (tab switch). Not after a browser
    // reload: Comfy keeps outputs only in the open page (as Preview Image).
    onNodeOutputsUpdated(outputs) {
        for (const [id, output] of Object.entries(outputs || {})) {
            const node = app.graph?.getNodeById?.(Number(id)) ?? app.graph?.getNodeById?.(id);
            if (NODE_CLASSES.has(node?.comfyClass ?? node?.constructor?.comfyClass)) showInfo(node, output);
        }
    },
});

function showInfo(node, output) {
    const w = node.widgets?.find((x) => x.name === INFO);
    if (w && output?.text) w.value = output.text.join("\n");
}
