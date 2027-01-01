// A small job of our own in ComfyUI's queue, independent of the open workflow:
// for button work that needs ComfyUI's model management (upscale models,
// ControlNet preprocessors).
import { api } from "../../scripts/api.js";

export class Cancelled extends Error {}

function jobError(err) {
    const r = err?.response; // the server refused the job, e.g. the model file is gone
    const node = Object.values(r?.node_errors ?? {})[0]?.errors?.[0];
    return new Error(node ? [node.message, node.details].filter(Boolean).join(": ") : r?.error?.message || err?.message || String(err));
}

// Queues a job next in line. It has its own workflow id, so its events don't
// touch the open workflow. Resolves with the preview file; rejects on an
// error, or Cancelled. `out` is the node that gives the file, `key` its ui key.
// onState gets short texts for the bar: `running`, or progress(percent).
export function runJob(output, { out, key = "images", running, progress }, onState) {
    return new Promise((resolve, reject) => {
        let id = null;
        let images = null;
        let checking = false;
        const early = []; // events that come before the job's id is known
        const end = (fn, value) => {
            for (const name of EVENTS) api.removeEventListener(name, onEvent);
            fn(value);
        };
        const finish = () => (images?.length ? end(resolve, images[0]) : end(reject, new Error("no image came back")));
        const handle = (type, d) => {
            if (type === "status" || type === "reconnected") return check();
            if (d?.prompt_id !== id) return;
            if (type === "execution_start") onState(running);
            else if (type === "progress_state") {
                // Only a step that counts beyond 1 (tiles, a download).
                const s = Object.values(d.nodes ?? {}).find((n) => n.state === "running" && n.max > 1);
                if (s) onState(progress(Math.round((100 * s.value) / s.max)));
            } else if (type === "executed" && d.node === out) images = d.output?.[key];
            else if (type === "execution_success") finish();
            else if (type === "execution_error") end(reject, new Error(d.exception_message?.trim() || "the job failed"));
            else if (type === "execution_interrupted") end(reject, new Cancelled());
        };
        // No event comes when a waiting job is removed from the queue, or for
        // what happened while the connection was lost: look it up.
        const check = async () => {
            if (checking) return;
            checking = true;
            try {
                const q = await (await api.fetchApi("/queue")).json();
                if ([...(q.queue_running ?? []), ...(q.queue_pending ?? [])].some((job) => job[1] === id)) return;
                const h = (await (await api.fetchApi(`/history/${id}`)).json())[id];
                if (!h) return end(reject, new Cancelled());
                images = h.outputs?.[out]?.[key] ?? images;
                if (images?.length) return finish();
                const messages = h.status?.messages ?? [];
                if (messages.some(([type]) => type === "execution_interrupted")) return end(reject, new Cancelled());
                const error = messages.find(([type]) => type === "execution_error")?.[1]?.exception_message;
                end(reject, new Error(error?.trim() || "the job failed"));
            } catch {
                // server not reachable: the next status / reconnected event checks again
            } finally {
                checking = false;
            }
        };
        function onEvent(e) {
            if (id === null) early.push([e.type, e.detail]);
            else handle(e.type, e.detail);
        }
        const EVENTS = ["execution_start", "progress_state", "executed", "execution_success", "execution_error",
            "execution_interrupted", "status", "reconnected"];
        for (const name of EVENTS) api.addEventListener(name, onEvent);
        const workflow = {
            id: crypto.randomUUID?.() ?? "b7c5f0f2-3c1e-4d52-9d0a-5a8f6f1c2e77", // randomUUID: localhost / https only
            revision: 0, last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, extra: {}, version: 0.4,
        };
        onState("waiting in the queue...");
        api.queuePrompt(-1, { output, workflow }).then((r) => {
            id = r.prompt_id;
            for (const [type, d] of early) handle(type, d);
        }).catch((err) => end(reject, jobError(err)));
    });
}
