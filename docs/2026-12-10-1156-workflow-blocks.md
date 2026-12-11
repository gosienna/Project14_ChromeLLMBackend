# Workflow blocks: unify step scripts and apps, add live blocks, Development / Work mode

## Context

Today a workflow step is either a **step script** (one-shot, shared tool sandbox, `api.*`, 10-min timeout) or an **app step** (an `index.html` in the app sandbox, `workflowApi.*`, ends with `step.done`). Nothing can keep running, so users can't build listeners (a clock that converts time zones, a grammar checker that reads what another component's UI has). The API is written twice (`STEP_METHODS` in `runtime.ts`, `APP_METHODS` + shim in `app.ts`), and app runs move between panel, full page and their own tab (`step-channel.ts`, `app-tab.ts`).

Goal: redesign the workflow component as one concept, the **block**: code with an optional UI, one `api` object, two lifecycles (`once` and `live`), each running block in its own app-sandbox frame. A block's interface to the user is its **input and output variables**. Add two page modes: **Development** (the current canvas + side panel, all details) and **Work** (canvas and panel hidden; a dashboard of block cards showing each block's inputs (editable) and outputs (live), or the block's own UI when it has one, plus Run / Stop).

Decisions made with the user:
- Work mode = a dashboard grid plus a slim toolbar. Each block shows a generated I/O card by default (input vars editable, output vars live). A block with its own `index.html` can show its custom UI instead.
- Old saved workflows and `.workflow.json` / `.step.json` files are **converted automatically** (schema 1 → 2).
- Every running block gets **its own app-sandbox frame** (hidden when it has no UI). The tool sandbox stays only for tools, module tools and test files.
- Existing apps' API compatibility (`workflowApi`) is not kept.

Work on a new branch: `git checkout -b workflow-blocks`. Per CLAUDE.md, first copy this plan to `docs/<date +%Y-%m-%d-%H%M>-workflow-blocks.md`.

## Design

### Block model (`src/ui/workflow/model.ts`, schema 2)

`Step` becomes `Block` (`Workflow.steps` → `blocks`, `schema: 2`):
- Kept: `id, title, instruction, position, backend, startUrl, closeTabsAfter, parentId, components, files, vars, lastRun`.
- New: `mode: "once" | "live"` (default `once`), `tile?: { cols: 1|2|3; height?: number }` (dashboard size), `hideInWork?: boolean`.
- Removed: `entry`, `appSize` (and `AppSize`, `isAppSize`, `isAppStep`).
- Entry by convention: `blockEntry(wf, block)` → `{ kind: "html", name }` if the block's scope chain resolves `index.html` privately (same rule as today's app steps), else `{ kind: "script", name: "main.js" }` if the block has a private `main.js`, else none.
- `migrate(raw): Workflow` (pure, unit-tested): schema 1 → 2. `steps` → `blocks` with `mode: "once"`. An entry script without a private `index.html` is renamed to `main.js` (references in other components are left alone). A step with **both** an entry script and an app is split into two blocks: a script block feeding (new edge) the app block, which matches today's "app gets the script's output" semantics. `appSize` is dropped. Used by `store.ts` on read and by `portable.ts` on import.
- `runOrder` keeps its topological order. Edges stay acyclic.
- **I/O variables.** A block talks to its environment through the API, so its interface is its variables. `Variable` gains `io?: "input" | "output"`, `type?: "text" | "longtext" | "number" | "boolean" | "select" | "json" | "image"` and `options?: string[]` (for select).
  - Inputs are values the user (or another block) sets.
  - Outputs are values the block writes.
  - Private I/O vars belong to the block. Global ones form the workflow's own I/O.
  - Validation in `model.ts`: `type` matches the value; image outputs hold a file name or `data:image/…` URL.
- `Block.ui: "card" | "custom"`. The default is `custom` when the block has a private `index.html`, else `card`.

### One `api` in every block (`src/ui/workflow/block-doc.ts`, replaces `app.ts`)

`composeBlock(wf, blockId, modules, run)` builds the frame document:
- HTML entry: today's `composeApp` (inline linked css/js components, active modules preloaded as globals, sources map for `shared/stack.ts`).
- Script entry: an empty document with modules, the shim, and `main.js` wrapped in `(async () => { … })()`. In `once` mode, its resolved value calls `api.done(value)` and a throw calls `api.fail(err)`. In `live` mode, its return value is ignored.

The shim defines a global `api` (no `workflowApi`):
- `api.input`, `api.block` (`{id, title, mode}`), `api.running` (false in a dev preview).
- `api.llm`, `api.read`, `api.log`, `api.data.get/set/watch`, `api.vars.get/set/list/define/delete/watch`, `api.files.list/get/dataUrl/save/delete`, `api.tool`, `api.tabs.open/list/close/use/current`. Mutating and step-only methods (`tool`, `tabs`, `vars.define/delete`, `files.delete`) need `api.running`, the same rule as today. `modules.code` is gone: modules are preloaded.
- Lifecycle: `api.done(output)` / `api.fail(msg)` end a `once` block. `api.onStop(cb)` is called just before the frame is torn down.
- I/O:
  - `api.vars.define(name, { io: "input", type: "select", options, initial })` declares a port. Blocks normally declare ports up front with `var_define` or the Data tab, so Work cards render before the block runs.
  - Sugar: `api.in(name)` = `vars.get`, `api.out(name, value)` = `vars.set` on an output var.
- `api.vars.watch(name, cb)` / `api.data.watch(name, cb)` return an unsubscribe function and fire on any change (another block, a Work card input, the chat, the Data tab, another tab via `onWorkflowChange`). Live dataflow between blocks goes through I/O variables plus `watch`. There is no separate emit channel.
- Examples:
  - **Clock:** input `timezone` (select), output `time`. A live `main.js` runs `setInterval(() => api.out("time", fmt(api.in…)))`.
  - **Grammar checker:** input `text` (longtext), output `suggestions`. A live `main.js` runs `api.vars.watch("text", debounce(async t => api.out("suggestions", await api.llm(…))))`.
  - Neither needs custom HTML.
- `api.ui.resize({ cols, height })` sets the block's dashboard tile size.

### Block runner (`src/ui/workflow/blocks.ts`, new)

`BlockRunner` owns every running frame: `Map<blockId, { frame, mode, preview, sources, errors, watches, abort }>`.
- `start(blockId, { preview?, input })` creates an `app-sandbox.html` iframe, posts `render`, and routes messages **by `ev.source === frame.contentWindow`**, so a block can only act in its own scope. Each frame is served by `runtime.handler(blockId, log, { running: !preview, opened, blockId })`.
- `stop(blockId)` / `stopAll()` post `stop` (runs `onStop`), then remove the frame.
- Push events: after every commit (and `onWorkflowChange`), diff var values and dataset contents against the last snapshot, then post `{ type: "api-event", kind: "vars"|"data", name, value }` to frames watching them. The same diff refreshes Work cards' outputs.
- Live LLM rate limit per block: one call in flight, plus a cap of 30 calls/min. Beyond that the call rejects with a clear message, so a listener that fires on every keystroke can't flood the backend.
- `src/ui/app-sandbox.ts`: add `api-event`, `stop` to DOWN and `api-ui` to UP. Rename `step-done/fail` → `block-done/fail`.

`runtime.ts`:
- Keep `handler()` (rename the `app/appStep` options to `running`), `llm`, `RunContext`, tabs.
- Drop the `Sandbox` step path, `STEP_METHODS`, `runApp`.
- `runBlock(id)`: reset the block's dynamic vars, open `startUrl`, then for `once` await done/fail through the runner (10-min timeout only for blocks without UI; UI blocks wait for the user), record `lastRun`, tear down the frame. For `live`, start it and return immediately with state `live`.
- `runAll()`: reset global dynamic vars, start every `live` block, then run the `once` blocks in `runOrder`, each getting its predecessors' latest output (emitted or final).
- `stop()`: `runner.stopAll()` plus today's aborts.
- `StepState` becomes `"running" | "waiting" | "live" | "idle"`.

Removed: `step-channel.ts`, `app-tab.ts`, `ui/app.html`, `appTabUrl`. Work mode replaces own-tab apps. Also drop `ui/app.html` from `EXTENSION_UI_URLS` in `src/shared` and update the router's `llm-playground` allow-list rule in CLAUDE.md.

### Development / Work mode (`page.ts`, `panel.ts`, new `work-view.ts`)

- The mode is a page state: a header toggle "Develop | Work", plus `?mode=work` in the URL so the list page can open a workflow straight in Work mode. The last mode is remembered per workflow in `localStorage`.
- **Frames never move in the DOM** (moving an iframe reloads it). All block frames live in one `#wf-blocks` layer, each inside a permanent tile wrapper:
  - **Work mode:** canvas and side panel are hidden. The page is a CSS grid of tiles, one per block (not `hideInWork`) plus a "Workflow" tile for global I/O vars.
    - Each tile has a title bar, a state dot, and Start/Stop for live blocks.
    - **`card` tiles** (the default) are generated in the page, with no frame: an editable field per input var, typed by `type` (text, textarea, number, checkbox, select, JSON editor, image picker from the block's files). Edits set the var, which fires `watch` in running blocks. Below the inputs, a read-only, live-updating view of each output var (text, number, JSON via `json-tree.ts`, image via a `blob:` URL from `ui/remote-image.ts`-style handling). The card is shown even when the block isn't running, so the user can fill inputs and then press Run.
    - **`custom` tiles** show the block's frame (its own `index.html`).
    - Headless frames stay 0×0 and hidden.
  - The Work toolbar has the workflow name, Run, Stop, Develop, and an "Allow scripts" banner when the workflow is untrusted. Tool confirmations show as a modal dialog, since the panel is hidden.
  - Card rendering lives in `work-card.ts` (pure DOM from vars; also reused in the Development panel's Data tab as an "I/O" section).
  - **Development mode:** the layer is `position: fixed` and shows only the selected block's tile, placed over the App tab's placeholder rect (tracked with `ResizeObserver` and scroll). The App tab's "Render" starts a **preview** (`api.running = false`), as today.
- `panel.ts`: block settings get `mode`, `ui` (card/custom), `hideInWork` and tile size; `appSize` is removed. In the Data tab, vars get `io`/`type`/`options` fields. The Run tab lists live blocks with streaming logs and Stop. The App tab hosts the placeholder. The app-message plumbing moves to `BlockRunner`.
- `canvas.ts`: node badge "live"/"once", states running/waiting/live, and a Start/Stop button on live nodes.
- `workflows.ts` (list page): an "Open in Work mode" link per workflow.

### Workflow LLM tools and prompt

- `src/ui/tools/workflow.ts`:
  - Rename `step_create/update/delete/open_tab/run` → `block_*` (with `mode`, `tile`, `hideInWork`; no `entry` or `appSize`).
  - `app_preview` → `block_preview`.
  - Add `block_stop`. `block_run` on a live block starts it and returns after its first render or error (a few seconds).
  - Remove `app_open_tab`.
  - `var_define` gains `io`, `type`, `options`; `block_create/update` gain `ui`.
  - Unchanged: other component, var, file, module and `run_tests` tools. The approval rules stay: `module_add`/`module_tool_write` ask; auto-run still covers `block_run`.
- The system prompt in `page.ts` (around the `workflowApi.step.resize` text) is rewritten for the block model and the `api` reference, with the clock and grammar-checker patterns as examples.

### Tests infrastructure (`testing.ts`, `test-api.ts`, `test-agent.ts`, `test-harness.ts`)

- Test files (`*.test.js`) still run in the tool sandbox with faked calls.
- `t.app()` → `t.block(name?)` starts the block through `BlockRunner` in an off-screen frame with the test handler (fakes unless `t.real`). It keeps the test agent for driving its DOM (custom UI) and adds `t.setInput(name, v)` / `t.output(name)` to exercise I/O vars and watchers.
- Step-script testing uses the same `t.block()` (headless frame) instead of `stepSandbox`.

### Portable files (`portable.ts`, `files.ts`)

- Export `VERSION 2` and `.block.json` (one block plus globals).
- Import accepts v1 workflow and step files through `migrate`.
- Imports still arrive `untrusted`. Exports still never carry keys, settings or `autoRun`.

### Security rules kept

- Block code runs only in `ui/app-sandbox.html` frames (opaque origin, no extension APIs). Tools, module tools and tests run in `ui/tool-sandbox.html`.
- A frame's API calls are scoped by the frame they come from.
- Untrusted workflows start no block in either mode.
- No new permissions.
- Update CLAUDE.md (Layout and Rules: "step scripts and apps" → "blocks", the `ui/app.html` exception removed) and `docs/STATUS.md`.

## Execution order

1. Branch, copy this plan to `docs/`.
2. Model: `Block`, `blockEntry`, `migrate`, plus unit tests (update `test/workflow-model.test.ts`, `workflow-vars.test.ts`, `workflow-files.test.ts`).
3. `block-doc.ts` (shim + compose), `blocks.ts` (runner, events, rate limit), `app-sandbox.ts`, and the `runtime.ts` rewrite. Delete `step-channel.ts`, `app-tab.ts`, `app.html` and update the build entries.
4. `page.ts` modes, `work-view.ts`, `panel.ts`, `canvas.ts`, `workflows.ts`, CSS in `ui/style.css`.
5. LLM tools and prompt (`tools/workflow.ts`, `test/workflow-tools.test.ts`).
6. Testing infrastructure (`testing.ts` and the others, `test/workflow-tests.test.ts`).
7. `portable.ts` v2 + v1 import tests.
8. e2e and docs.

## Verification

- `npm run typecheck`, `npm test`, `npm run build`.
- Unit:
  - `migrate` (plain script step, app step, script + app split, appSize dropped).
  - `blockEntry`.
  - Var/data change diffing → events.
  - Live LLM rate limit.
  - v1 import.
- `npm run test:e2e` (echo engine): rewrite `e2e/workflow.spec.ts` and `e2e/workflow-tests.spec.ts` for blocks, and add:
  - a live clock block (card UI: input `timezone` select, output `time`): changing the select in the Work card changes the output within a second;
  - a live grammar block (card UI: input `text`, output `suggestions` via `api.llm` on the echo engine): typing in the card updates the output, and the rate limit holds under fast typing;
  - a `custom` UI live block whose counter keeps going after switching Develop → Work → Develop (the frame doesn't reload);
  - a `once` headless block feeding a `once` UI block that ends with `api.done`; Run workflow records both outputs;
  - Stop tears down every frame;
  - an untrusted import starts nothing in Work mode;
  - an old v1 `.workflow.json` imports and runs.
- Manual check in Chrome (Claude in Chrome on the unpacked `dist/`): build the clock and grammar examples through the workflow chat and use them in Work mode.
