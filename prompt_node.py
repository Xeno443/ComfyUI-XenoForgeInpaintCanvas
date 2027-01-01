"""XenoForge Prompt: positive + negative prompt built from switchable blocks.

The node's widget (js/prompt_node.js) holds the blocks as JSON:
    {"v": 1, "base": {"pos": "...", "neg": "..."},
     "blocks": [{"id": 1, "kind": "pos"|"neg", "name": "...", "text": "...",
                 "on": true, "links": [2, 3]}, ...],
     "zero_neg": false}
Each prompt is BASE + every block of its kind that counts, in order, joined
with the block separator (Settings, default a line break). A linked block counts only while it is on
itself and at least one block it links to counts.

Comments are stripped per BASE / block like ComfyUI does for its own prompt
fields (/* */, //), plus Forge Neo's # lines; the text outputs are the text
that is encoded. The full text with comments stays in the saved workflow.

`base_positive` / `base_negative` (optional STRING inputs) replace the BASE
texts when connected.

`clip` is optional: without it the node only builds the text (STRING
outputs). The CONDITIONING outputs need clip - if one is connected without
clip the run stops with a clear error; if none is connected nothing is
encoded.
"""

import json
import logging
import re

import nodes
from comfy_api.latest import io

WIDGET_TYPE = "XENOFORGE_PROMPT"
DISPLAY_NAME = "XenoForge Prompt"
NO_CLIP_ERROR = (
    f"{DISPLAY_NAME}: connect clip to use the positive / negative "
    "conditioning outputs (without clip the node only gives the text outputs)"
)


def parse_state(value):
    """Widget JSON -> dict; plain text is taken as the positive BASE."""
    if isinstance(value, dict):
        return value
    try:
        state = json.loads(value or "{}")
    except (TypeError, ValueError):
        return {"base": {"pos": str(value or ""), "neg": ""}, "blocks": []}
    return state if isinstance(state, dict) else {}


def counting_blocks(blocks):
    """Ids of the blocks that count. A circle (A links B links A) never
    blocks: the way back is ignored, as in the frontend."""
    by_id = {b.get("id"): b for b in blocks if isinstance(b, dict)}

    def counts(b, seen):
        if not b.get("on", True):
            return False
        links = [by_id[i] for i in (b.get("links") or []) if i in by_id]
        if not links:
            return True
        if b.get("id") in seen:
            return True
        seen = seen | {b.get("id")}
        return any(counts(x, seen) for x in links)

    return {bid for bid, b in by_id.items() if counts(b, frozenset())}


# ComfyUI's frontend strips these from its own prompt fields before queueing
# (processDynamicPrompt's stripComments): /* block */ and // to line end.
# Same pattern, so the node encodes what CLIP Text Encode would.
COMMENT_RE = re.compile(r"/\*[\s\S]*?\*/|//.*")
# Forge Neo compatibility: a line starting with # or ## is a comment there;
# it becomes // here.
NEO_HASH_RE = re.compile(r"^([^\S\n]*)#+", re.MULTILINE)
# A line that holds only comments goes with its line break (ComfyUI leaves
# an empty line; for the model that is the same, but the text output looks
# cleaner). Same pattern in js/prompt_node.js resolveChoices().
COMMENT_LINE_RE = re.compile(r"^[^\S\n]*(?:(?:/\*[\s\S]*?\*/|//.*)[^\S\n]*)+(?:\n|$)", re.MULTILINE)


def clean_text(text):
    """One BASE / block text as it is encoded: Neo # lines -> //, comments
    stripped. Done per block, so a // comment never swallows the blocks
    joined after it on the same line."""
    text = NEO_HASH_RE.sub(r"\1//", text or "")
    text = COMMENT_LINE_RE.sub("", text)
    return COMMENT_RE.sub("", text).strip()


def build_prompts(state, separator, off_as_comments=False):
    """(positive, negative) text from BASE and the blocks that count.
    `off_as_comments` (for Save Image's metadata, never for encoding) keeps
    the other blocks in their place as /* ... */. Only white space goes around
    them: with the comments removed, the separators are those of the encoded
    text."""
    base = state.get("base") or {}
    blocks = [b for b in (state.get("blocks") or []) if isinstance(b, dict)]
    on = counting_blocks(blocks)

    space = "\n" if "\n" in separator else " "

    def join(base_text, kind):
        parts = [(base_text, True)] + [(b.get("text"), b.get("id") in on) for b in blocks if b.get("kind", "pos") == kind]
        out, any_on = "", False
        comments = []  # since the last part that counts
        for text, counts in parts:
            text = clean_text(text)
            if not text:
                continue
            if counts:
                out += (separator if any_on else "") + "".join(c + space for c in comments) + text
                any_on, comments = True, []
            elif off_as_comments:
                # A stray */ in the text would end the comment early.
                comments.append(f"/* {text.replace('*/', '* /')} */")
        if comments:
            out += (space if out else "") + space.join(comments)
        return out

    return join(base.get("pos"), "pos"), join(base.get("neg"), "neg")


def connected_outputs(prompt, unique_id):
    """Output indexes of this node that another node takes as input, or None
    when the workflow graph is not available."""
    if not isinstance(prompt, dict) or unique_id is None:
        return None
    uid = str(unique_id)
    used = set()
    for node in prompt.values():
        for value in (node.get("inputs") or {}).values() if isinstance(node, dict) else ():
            if isinstance(value, list) and len(value) == 2 and str(value[0]) == uid:
                used.add(value[1])
    return used


def encode(clip, text):
    tokens = clip.tokenize(text)
    return clip.encode_from_tokens_scheduled(tokens)


class XenoForgePrompt(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="XenoForgePrompt",
            display_name=DISPLAY_NAME,
            category="model/conditioning",
            description=(
                "Positive and negative prompt from blocks you switch on and off (click, Alt+1..0; "
                "Shift = solo), e.g. one block per character for inpainting one at a time. "
                "Replaces two CLIP Text Encode nodes; without clip it only builds the text."
            ),
            search_aliases=["prompt", "text", "positive prompt", "negative prompt", "prompt blocks", "toggle prompt"],
            inputs=[
                io.Clip.Input("clip", optional=True, tooltip="For the conditioning outputs. Without it the node only builds the text"),
                io.String.Input("base_positive", optional=True, force_input=True,
                                tooltip="Optional: replaces the positive BASE text (e.g. from a wildcard or prompt generator node)"),
                io.String.Input("base_negative", optional=True, force_input=True,
                                tooltip="Optional: replaces the negative BASE text"),
                # The block editor itself; its value is the blocks as JSON.
                io.String.Input("prompt", default="", socketless=True, extra_dict={"widgetType": WIDGET_TYPE}),
                # Hidden; the frontend sends the "Block separator" setting here.
                io.String.Input("separator", default="\n", optional=True, socketless=True, extra_dict={"hidden": True}),
                # Hidden; the frontend sends which outputs are connected
                # ("0,2"). Only so that connecting / disconnecting an output
                # runs the node again: Comfy's cache key is the inputs, and a
                # cached run without the conditioning would be reused.
                io.String.Input("used_outputs", default="", optional=True, socketless=True, extra_dict={"hidden": True}),
            ],
            outputs=[
                io.Conditioning.Output("positive", display_name="positive"),
                io.Conditioning.Output("negative", display_name="negative"),
                io.String.Output("positive_text", display_name="positive_text", tooltip="The assembled positive prompt"),
                io.String.Output("negative_text", display_name="negative_text", tooltip="The assembled negative prompt"),
            ],
            hidden=[io.Hidden.prompt, io.Hidden.unique_id],
        )

    @classmethod
    def execute(cls, prompt, clip=None, base_positive=None, base_negative=None, separator="\n", used_outputs="") -> io.NodeOutput:
        state = parse_state(prompt)
        # A connected BASE input replaces the BASE text.
        base = dict(state.get("base") or {})
        if base_positive is not None:
            base["pos"] = base_positive
        if base_negative is not None:
            base["neg"] = base_negative
        state = {**state, "base": base}
        pos_text, neg_text = build_prompts(state, separator if separator is not None else "\n")

        used = connected_outputs(cls.hidden.prompt, cls.hidden.unique_id)
        need_pos = used is None or 0 in used
        need_neg = used is None or 1 in used
        if clip is None:
            if used is not None and (need_pos or need_neg):
                raise ValueError(NO_CLIP_ERROR)
            return io.NodeOutput(None, None, pos_text, neg_text)

        positive = encode(clip, pos_text) if need_pos else None
        negative = None
        if need_neg:
            negative = encode(clip, neg_text)
            if state.get("zero_neg") and not neg_text:
                negative = nodes.ConditioningZeroOut().zero_out(negative)[0]
        logging.debug("[%s] positive: %s | negative: %s", DISPLAY_NAME, pos_text, neg_text)
        return io.NodeOutput(positive, negative, pos_text, neg_text)
