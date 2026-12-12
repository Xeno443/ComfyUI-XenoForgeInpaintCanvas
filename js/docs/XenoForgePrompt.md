# XenoForge Prompt

Positive and negative prompt built from **blocks you switch on and off** -
made for inpainting one character or area at a time. Replaces the two
**CLIP Text Encode** nodes (positive and negative).

## Wiring

- `clip` from the checkpoint / CLIP loader.
- `positive` and `negative` into the sampler, as with CLIP Text Encode.
- Optional: `positive_text` / `negative_text` (the text that was encoded),
  e.g. into a node that writes it into the image metadata.

Without `clip` the node only builds the text - for example to feed other
encode nodes. Connecting a conditioning output without `clip` stops the run
with a message.

## BASE and blocks

Each section (positive, and below the red line negative) has:

- **BASE** - always on: quality tags, the scene, anything every run needs.
- **Blocks** - one per character, background, outfit… switched on and off.

The prompt is BASE + every block that is on, in the order shown, joined
with the block separator (default a line break, see Settings).

| Action | How |
|---|---|
| Open / close a block | click its row (click again to close) |
| Open / close all | the two arrow buttons in the header |
| Add | *+ block* below a section |
| Delete | ✕ (on hover); Ctrl+Z in the workflow brings it back |
| Reorder | drag ≡ (on hover); the line shows where it lands |
| Rename | click the name while the block is open |

## On / off and solo

- **Click the dot** = on / off. The number in the dot is the shortcut.
- **Alt + number** (Alt+1 … Alt+9, Alt+0 = block 10) does the same from
  anywhere in the window, for the prompt node used last. Positive blocks
  are numbered first, then negative ones.
- **Shift + click** / **Alt + Shift + number** = **solo**: this block on, all
  others of its section off. Then click the ones you want back.

## Linked blocks

For tags between characters, such as *holding hands*: ⛓ (on hover) shows
the other blocks as chips; click to link. A linked block counts only while
**it is on and at least one of its linked blocks is on**:

- inpainting char 1 with char 2 off: *holding hands* (linked to both) still
  counts;
- both characters off: it drops out by itself.

A **dashed dot** = switched on, but waiting for its links. Blocks that would
form a circle (A → B → A) are greyed out in the chips.

## Tag autocomplete

Suggestions appear at the cursor while typing:

- ↑ ↓ choose, **Tab** / **Enter** insert, **Esc** closes.
- ↓ on the last one or **▾ more** shows the next ones.
- Colours by tag type (general, artist, copyright, character, meta), post
  count on the right; `alias → tag` when an alias matched.
- Inserted tags: underscores → spaces, parentheses escaped
  (`pokemon \(creature\)`), tag separator `, ` added - each a setting.

Lists: a danbooru / e621 list is included. Your own lists in tagcomplete's
CSV format (`name,type,count,"aliases"`) go in `ComfyUI/user/xenoforge_tags/`
(reload the page), then pick one in *Settings → XenoForge →
Prompt: Autocomplete*.

## Comments and random choice

As in ComfyUI's own prompt box:

- `/* … */` and `// …` are comments - removed before encoding.
- `{red|blue|green}` picks one option at random each run (`\{` = a literal
  brace).

As in Forge Neo, a line starting with `#` is a comment too. The saved
workflow keeps everything, comments and switched-off blocks included.

## Other inputs and buttons

- **base_positive / base_negative** (optional inputs) - text from another
  node replaces that BASE; the row then shows *← from input*.
- **Ø neg** - an empty negative becomes a zeroed-out conditioning (as
  ConditioningZeroOut) instead of an encoded empty text; for models that
  ignore the negative, e.g. Flux at CFG 1. Off = ComfyUI's normal behaviour.
  While the negative has text (BASE or a negative block that is on, comments
  don't count) the button is dimmed and can't be clicked: it only acts on an
  empty negative. Its on / off state is kept.
