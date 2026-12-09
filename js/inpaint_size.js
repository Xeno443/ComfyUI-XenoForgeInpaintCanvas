// Inpaint Size from Mask: shows the node's two info lines (what it received,
// what it outputs) in a read-only text box after each run. The Python node
// returns them as ui text ({"text": [...]}); onExecuted puts them in the box
// (the classic ui-text pattern, as core's Preview Any).

import { app } from "../../scripts/app.js";
import { ComfyWidgets } from "../../scripts/widgets.js";

const NODE_CLASS = "XenoForgeInpaintSizeFromMask";
const INFO = "info";

app.registerExtension({
    name: "XenoForgeInpaintCanvas.InpaintSize",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_CLASS) return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = onNodeCreated?.apply(this, arguments);
            const w = ComfyWidgets.STRING(this, INFO, ["STRING", { multiline: true }], app).widget;
            // UI only: not in the prompt, not in widgets_values.
            w.serialize = false;
            w.options.serialize = false;
            if (w.inputEl) {
                w.inputEl.readOnly = true;
                w.inputEl.placeholder = "Sizes appear here after a run";
            }
            w.value = "";
            return r;
        };

        const onExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            onExecuted?.apply(this, arguments);
            const w = this.widgets?.find((x) => x.name === INFO);
            if (w) w.value = (message?.text ?? []).join("\n");
        };
    },
});
