# Workflow variables: named values the workflow uses and the user can watch

## Context
A workflow's stored data today is datasets (JSON components), files (binary) and text. Nothing is meant for small named values such as a login URL, a record id, a counter, a status ("page 3 of 10") or a step's key input/output, and values inside scripts are invisible unless logged. The user wants a dedicated **variable** type that:
- the workflow (step scripts, apps) reads and writes;
- the user can see (and edit) while the workflow runs, for monitoring;
- the LLM can decide to create (e.g. "track `lastUrl` and `pagesDone`");
- is either **persistent** (kept across runs) or **dynamic** (reset to its initial value when its step or the workflow starts).

User decisions:
- **Reset by scope:** a step's dynamic variables reset when that step starts. Global dynamic variables reset when "Run workflow" starts; running one step alone leaves them as they are.
- **Exports:** definitions only. Persistent values stay behind and restart from their initial value after import.
- **Undefined names:** `api.vars.set` on an unknown name creates it (private, dynamic, initial `null`).
- **Run info:** each step's last input, output, status and current tab show as read-only variables.

## Design

### Model (`src/ui/workflow/model.ts`, pure, unit-tested)
- `Variable { id, name, kind: "persistent" | "dynamic", value: unknown, initial: unknown, description: string, updatedAt }`. Values are JSON (string, number, boolean, null, arrays, objects), which covers URLs, ids, counters, status and small records. They are shown as text, the LLM can read them, and they live in the workflow record (IndexedDB). Optional `vars?: Variable[]` on `Workflow` (global) and `Step` (private); `schema` stays 1.
- Helpers mirroring the files ones: `scopeVars`, `resolveVar` (private first, then global, via `scopeChain`), `visibleVars`, `defineVar(wf, scope, name, { kind, initial, description })` (create, or update the definition; a newly created one gets `value = initial`), `setVar` (validates JSON-ness and size), `deleteVar`, `moveVar`, `resetVars(wf, scope)` (dynamic ones back to `initial`).
- Limits: `varBytes: 64_000` (serialized value), `varsPerScope: 100`. Names use `validateName`.
- `RunRecord` gains `input?: unknown`, truncated like output, so the run-info view can show it. `runStep` already computes `inputFor`.

### Runtime (`src/ui/workflow/runtime.ts`)
- **Resets:** at the start of `runStep`, call `resetVars(wf, step.id)`; at the start of `runAll`, `resetVars(wf, GLOBAL)`; then commit.
- **API** (`STEP_METHODS` and the handler's shared section, so apps get it too; app.ts `APP_METHODS` and the SHIM add `vars`):
  - `api.vars.get(name)` → value (`undefined` → `null` when missing);
  - `api.vars.set(name, value)` → sets where the name resolves, else creates private dynamic;
  - `api.vars.define(name, { kind, initial, description, global })`;
  - `api.vars.list()` → `[{ name, kind, value, scope, description }]`;
  - `api.vars.delete(name)` (steps only).
  - Every set commits (the panel and canvas update live) and logs `var name = <short value>`. Sets that arrive in a burst rely on the existing capped save (1.5 s).
- Record `input` in `RunRecord` (and in `step_run`'s tool result).

### LLM tools (`src/ui/tools/workflow.ts`, group `workflow`, `defaultEnabled`)
- `var_define({ name, kind, initial?, description?, scope? })`: create or redefine. Its description tells the model to use variables for things worth watching (key URLs, ids, counters, status, key inputs/outputs), with dynamic for per-run state and persistent for state kept across runs.
- `var_set({ name, value, scope? })` and `var_list({ scope? })` (no confirmation), and `var_delete({ name, scope? })` (`confirm: true`, since deleting can drop persistent state).
- `describeWorkflow`'s `brief` gets `vars: [{ name, kind, value preview }]` for global and each step, so `workflow_get` and the system prompt show them.
- `SCRIPT_API` in `page.ts` documents `api.vars` and when to use variables vs datasets.

### Panel (`src/ui/workflow/panel.ts`) and canvas (`src/ui/workflow/canvas.ts`)
- **Data tab → "Variables" section at the top:** a table of name, value (short JSON preview; click to expand), kind badge (persistent/dynamic), scope (private/global, inherited globals listed below the step's own), and updated time.
  - **Actions:** Edit value (inline JSON input, Enter saves, Esc cancels), Reset (dynamic), Make global / Make private, and Delete (two clicks).
  - "Add variable" form: name, kind, initial (JSON, default `null`), description.
  - An `editingVarId` guard (like `renamingId`) keeps an open editor from being redrawn by live updates.
- **Run info (read-only, step scope):** rows `input`, `output`, `status`, `current tab` from the step's `lastRun` and the runtime context. In the global scope, each step's status is shown instead.
- **Canvas card:** up to 3 of the step's variables as `name = value` lines (truncated) under the instruction, plus "+N more". The Global card shows global ones. This makes a running workflow's progress visible on the canvas.

### Export / import (`src/ui/workflow/portable.ts`)
- Export `vars` as `{ name, kind, initial, description }` for globals and each step (no `value`, no `id`).
- Import accepts the new optional `vars` field (strict: only those keys, valid names, kind enum, JSON size), creates fresh ids with `value = initial`.
- Summary lists variables per scope (`name` (kind): description).

## Files to change
- `src/ui/workflow/model.ts`, `runtime.ts`, `panel.ts`, `canvas.ts`, `app.ts`, `page.ts`, `portable.ts`
- `src/ui/tools/workflow.ts`, `src/ui/style.css`
- Tests: `test/workflow-model.test.ts` (or new `test/workflow-vars.test.ts`), `test/workflow-tools.test.ts`, `e2e/workflow.spec.ts`
- Docs: `CLAUDE.md` (layout line), `docs/STATUS.md`. Per CLAUDE.md, first copy this plan into `docs/` with a timestamp prefix.

## Verification
- `npm run typecheck`, `npm test`. Unit tests cover:
  - define/set/resolve/move/delete and the limits;
  - `resetVars` per scope, leaving persistent ones alone;
  - export carrying definitions without values;
  - strict import, including rejecting unknown keys;
  - the var tools against the fake host;
  - `describeWorkflow` listing the variables.
- `npm run build:test` + Playwright (`e2e/workflow.spec.ts`, with `PW_CHROMIUM` pointing at the cached Chrome for Testing locally):
  1. The chat (echo engine `/tool var_define …`) defines a global persistent `runs` and a private dynamic `page`; both show in the Data tab and on the canvas cards.
  2. A step script increments both via `api.vars`; run the step twice: `page` restarts (dynamic reset at step start) while `runs` keeps counting.
  3. "Run workflow" resets a global dynamic variable; a single step run doesn't.
  4. `api.vars.set` on a new name creates a private dynamic variable.
  5. Run info shows the step's input/output/status.
  6. Edit a value in the Data tab, and a script reads the new value.
  7. An app reads a variable via `workflowApi.vars.get`.
  8. The export has definitions without values.
- Rebuild `dist/` for a manual check.
