# Run blocks on the canvas, in the side panel, or in their own tab (and drop Work mode)

## Context

A running block shows its UI in only one place today: the side panel's App tab in Development mode, or a tile in Work mode. The user wants three **run locations**:
- **Canvas:** the UI is attached under the block's node.
- **Side panel:** the App tab.
- **Tab:** the block in its own browser tab.

How the location is chosen:
- A workflow sets the default location, and each block can override it.
- The user can still run any block in any location.
- Different blocks may run in different locations at the same time.
- A running block exists in **exactly one** location, so two copies can't conflict (two live clocks, doubled `api.llm` calls, racing writes).

Decisions made with the user:
- **Work mode is dropped.** The three locations replace it, and the tab location is how a block is used on its own.
- **Canvas UI is attached under the node.** It is resizable and pans and zooms with the canvas.
- **The default location is a workflow setting**, "Run blocks in" (default: side panel). A block can override it, and a Run ▾ menu runs it once somewhere else. The workflow LLM can set both.

Work continues on the current branch `workflow-blocks`, where the block redesign isn't merged yet. As the first step, copy this plan to `docs/<date +%Y-%m-%d-%H%M>-block-locations.md` (CLAUDE.md rule).

## Design

### Model (`src/ui/workflow/model.ts`)
- `type BlockLocation = "canvas" | "panel" | "tab"`.
- New fields: `Workflow.blockLocation?` (unset = `"panel"`) and `Block.location?` (unset = the workflow's default). `blockLocation(wf, block)` resolves them.
- `Block.uiSize?: { width: number; height: number }` is the size of the UI area on the canvas. The tab and panel locations fill their space.
- Remove `hideInWork`, `tile` and `BlockTile`. `migrate` drops both fields and maps `tile.height` to `uiSize.height`.
- New `mergeOwned(stored, local, ownedBlockIds, changedGlobals)` (pure, unit-tested). It copies the owned blocks' private state into the stored record: vars, components, files and `lastRun`. It also copies the global var values and datasets this page changed. It is used by the store (below).

### One location per running block (new `src/ui/workflow/presence.ts`)
- **Lock.** Starting a block for real takes a Web Lock (`navigator.locks`, shared by every extension page of this origin) named `wf-block:<wfId>:<blockId>`, with `ifAvailable`. The lock is held until the block's frame is gone. If the lock is taken, the block is running in another page, which can be its tab or a second tab of the same workflow.
  - Inside one page, `BlockRunner.start` already replaces any frame of that block. Moving between canvas and panel is only a new frame placement, with no reload and no restart.
- **Messages.** A `BroadcastChannel("workflow-blocks")` carries messages between extension pages only; sandbox frames have an opaque origin and can't join it. Every message carries `{wf, block}`, and messages are validated:
  - `state` (from the owning page: `{tab, chromeTabId, location, state}`);
  - `hello` (a page that just opened asks who runs what, and owners answer with `state`);
  - `run {input, req}` → `result {req, record}` (a once block's record, or a live block's start report);
  - `stop`.
- **Registry.** `Presence` keeps a registry of who runs which block in other pages. The canvas and the panel read it to show "Running in its tab".
- **Moving a block.** Running a block in a location other than where it runs now moves it: send `stop`, wait for the lock, then start it in the new location with the same input. Moves between the workflow page and a tab restart the block, and the menu says "Restarts it". Moves between canvas and panel keep it running.

### Frames on the canvas (`blocks.ts` `FrameLayer`, `canvas.ts`)
- `FrameLayer.place(blockId, slot, { scale?, clip? })`. For the canvas, the box gets the slot's unscaled size, `transform: scale(zoom)` from its top-left corner, and a `clip-path` to the canvas viewport, so it never covers the side panel.
- `canvas.ts`: a block on the canvas that is running (or a preview of it) grows a `.wf-node-ui` area under its header:
  - The area shows the frame slot for a custom UI, or the I/O card for card blocks.
  - A resize handle saves `uiSize`.
  - Edge anchors use the node's real size (not `NODE_W` and a fixed height).
- Node actions:
  - **Run ▾** menu: "Run on canvas", "Run in side panel", "Run in tab". The plain button uses the block's location.
  - **Stop.**
  - A location badge.
  - A block running in a tab shows "In its tab", with **Focus tab** and **Bring here**.

### Side panel (`panel.ts`)
- **App tab:**
  - Unchanged for blocks in the panel location.
  - For a block running elsewhere, it says "Running on the canvas" or "Running in its tab", with **Show here** (a move) and **Focus tab**.
  - Run ▾ is the same menu as on the node.
- **Settings:**
  - Block settings get a "Run in" select: Default (workflow's), Canvas, Side panel, Tab. The `hideInWork` and tile fields are removed.
  - Global-scope settings get "Run blocks in" (the workflow default).
- `work-card.ts` is renamed `io-card.ts` (`IoCard`, unchanged). It is used by the panel's Data tab, canvas nodes and the block tab.

### The block's tab (`ui/workflow.html?id=<wf>&block=<id>`, new `src/ui/workflow/block-view.ts`)
- It is the same page and URL as the workflow, so `EXTENSION_UI_URLS` and the router's LLM-port rule don't change.
- `page.ts` branches at startup when `block` is in the URL. The block view has:
  - a header with the block title (also the document title), a state dot, Run/Start, Stop, "Open workflow", and "Move to canvas" / "Move to side panel";
  - a full-size body: the frame (FrameLayer slot) or the I/O card, then its logs and errors;
  - "Ask first" tool prompts as a modal, moved from Work mode's `confirmModal`.
- It has its own `Runtime` and `BlockRunner`, so the block keeps running when the workflow tab closes.
- With `&run=<req>` it starts at once and answers the `run` request.
- `pagehide` stops the block. That releases the lock and broadcasts `idle`.
- An untrusted workflow starts nothing here; Allow scripts is only on the workflow page.
- **Saving without clobbering:** the block tab saves through `store.saveOwned(wf, ownedIds, changedGlobals)`. This is one IndexedDB readwrite transaction: read the stored record, apply `mergeOwned`, then put. The workflow page's `commit` does the same in reverse: it keeps the stored subtree of blocks that another page owns (from `Presence`). So a clock writing its output every second in a tab doesn't overwrite edits made on the canvas.

### Runtime routing (`runtime.ts`)
- `runBlock(id, outputs?, { in?: BlockLocation })`. The location is `in ?? blockLocation(wf, block)`.
  - **Canvas or panel:** run locally, taking the lock, and tell the page where to place the block (`host.placeIn(blockId, location)`). `page.ts` keeps `placements` and `placeFrames` uses them.
  - **Tab:** `host.remote.run(blockId, input)`. If a page already owns the block, send it `run`. Otherwise open `workflow.html?id&block&run=<req>` with `chrome.tabs.create` (active for UI blocks, background for headless ones) and await `result`. The tab writes `lastRun`, and the workflow page gets it through store sync.
  - If the block runs elsewhere and the call isn't a move, `runBlock` sends `run` to its owner instead of starting a second copy.
- `runAll` routes each block the same way: live blocks start wherever they belong, and once blocks run in order with their predecessors' outputs.
- `stop()` (Stop all) also broadcasts `stop` for this workflow's blocks running in other pages.
- Focusing a tab uses `chrome.tabs.update(id, {active:true})` and `chrome.windows.update`. No new permission is needed.

### Drop Work mode
- Delete `work-view.ts`.
- In `page.ts`, remove the Develop/Work toggle, the `?mode=work` handling, the `MODE_KEY` pref, the Work toolbar, `workFlash` and the untrusted Work banner.
- On the list page (`workflows.ts`), remove "Open in Work mode".
- In `ui/style.css`, remove the `.wf-work*` rules and add `.wf-node-ui`, the resize handle and the block view.
- `api.ui.resize({ width?, height })` now sets `uiSize`, not tile columns (`block-doc.ts` shim, `blocks.ts`).

### LLM tools and prompt (`src/ui/tools/workflow.ts`, prompt in `page.ts`)
- `block_create` / `block_update`: add `location` (`canvas` | `panel` | `tab`, `""` = workflow default). Remove `hideInWork`, `tileCols` and `tileHeight`.
- New `workflow_update { name?, description?, blockLocation? }` (no confirm).
- `block_run` gets an optional `in` (location for this run; moves the block if it runs elsewhere).
- `workflow_get` reports each block's `location` and where it runs now.
- In the system prompt, replace the Work-mode text with the locations and the one-location rule.

### Portable files (`portable.ts`)
- Export `location`, `uiSize` and the workflow's `blockLocation`.
- Import accepts and ignores `hideInWork` and `tile` (from files made earlier on this branch).
- Imports stay untrusted. Exports still never carry `autoRun`, keys or settings.

### Docs
- **CLAUDE.md:** Layout (Work mode → run locations; `presence.ts`, `block-view.ts`, `io-card.ts`) and the one-location rule.
- **`docs/STATUS.md`:** a new section.
- **SVGs:** in `docs/workflow-mode.svg`, Work mode becomes the three locations, the lock and the channel. In `docs/workflow-components.svg`, tile becomes location. Also update `docs/architecture.svg` if it mentions Work mode. Re-render each edited figure with headless Chrome and check that no text overlaps.

## Verification
- `npm run typecheck`, `npm test`, `npm run build`.
- **Unit tests:**
  - `blockLocation` defaults;
  - `migrate` drops `tile` and `hideInWork`;
  - `mergeOwned` (owned block state and changed globals win; everything else stays stored);
  - presence message validation and the registry;
  - tool params `location`, `in` and `workflow_update`;
  - portable round-trip and lenient import.
- **e2e (`npm run test:e2e`, echo engine):** rewrite the Work-mode tests in `e2e/workflow.spec.ts`:
  1. A live custom-UI counter on the **canvas** shows under its node. "Show here" in the App tab moves it to the panel, and the counter keeps counting (no reload).
  2. **Run in tab** opens `workflow.html?id&block`. The node shows "In its tab". Exactly one frame for that block exists across both pages. "Bring here" stops it in the tab and starts it on the canvas.
  3. **Run workflow** with a once block in the tab location feeding a panel block: the output flows, and both `lastRun`s are recorded.
  4. Closing the block tab returns the node to idle (lock released).
  5. A card block in a tab: typing an input there updates the output, and the workflow page's Data tab shows the new value. Concurrent edits on the canvas aren't lost.
  6. An untrusted import opened at the block-tab URL starts nothing.
- Also run `e2e/workflow-tests.spec.ts` (it uses off-screen blocks; it should be unaffected).
