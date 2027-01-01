# XenoForge Lock View

Locks zoom and position of the workflow, so the mouse wheel can't zoom it **by
accident** while you work in an image area.

## Use

Place the node anywhere in the workflow; it has nothing to connect.

- **Lock** - the mouse wheel no longer zooms the workflow, and dragging the
  background or with the middle button no longer moves it.
- **Unlock** - back to normal.

The button that doesn't apply is greyed out, so you can see the current state.

Everything else works as usual while locked: you can move and edit nodes, run
the workflow, and zoom and pan the image inside XenoForge Inpaint Canvas,
Inpaint Result and XenoForge Upscale.

## Good to know

- The lock is temporary: it isn't saved, and a page reload starts unlocked.
- Switching to another workflow unlocks, and so does deleting the node. Opening
  a subgraph keeps the lock.
- Deliberate moves still work while locked: Space + drag, Ctrl + Shift + drag,
  *Fit view* and the minimap.
- The node does nothing in a run.
- ComfyUI's own lock (H, V to unlock) is the opposite: it blocks editing, but the
  wheel still zooms.
