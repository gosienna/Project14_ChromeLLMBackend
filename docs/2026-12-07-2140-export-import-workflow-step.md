# Export and import a single workflow step

## Context
Right now you can only export or import a whole workflow (`.workflow.json`, in [portable.ts](src/ui/workflow/portable.ts)). This change lets you export one step to a `.step.json` file and load it into any open workflow, so a step can be reused or shared. Decisions:
- A step file also carries the source workflow's **global components and global variables**, because step scripts can depend on them through the scope chain. On import, a global is added only if the target workflow has no global with that name. Existing globals are never overwritten. Skipped names are reported.
- Importing a step **locks the whole workflow again** (`wf.untrusted = true`). Run and auto-run stay off until the user reviews the scripts and clicks Allow scripts. This reuses the existing check in `runtime.ts:365`, the Run tab and `autoRuns()`.

## File format (portable.ts)
- `STEP_FORMAT = "agent-browser-toolkit/workflow-step"`, version 1.
- `StepFile { format, version, exportedAt, summary, requires: { backends, tools }, step: PortableStep, globals: PortableComponent[], vars?: PortableVar[] }`. As with workflow files: no keys, settings, files (only listed in the summary), variable values, `lastRun`, `autoRun` or `untrusted`.
- Refactor so both formats share code:
  - Pull the step mapping in `exportWorkflow` out into `portableStep(step)`.
  - Pull the per-step parser in `importWorkflow` out into `parseStep(s, at, fallbackIndex)`. It returns `{ oldId, step }` and keeps the current strict checks: `only()`, `entry` must be a component, `httpUrl`, `backendId`.
  - `importWorkflow` keeps the same behaviour, using these helpers.
- `exportStep(wf, stepId): StepFile`. `requires` and `summary` are computed on a workflow containing only that step plus the globals. Reuse `toolsUsed`, `backendsUsed` and `summarize`, and add a "Import with … → Import step" note.
- `stepFileName(step)` gives `<slug>.step.json`, using the same slug rule as `fileName`.
- `importStep(text): { step, globals, vars }`. Same size, JSON, format, version and extra-field checks as `importWorkflow`. The step gets a fresh id and no position (the caller places it).
- `importWorkflow` gets a clearer error when given a step file ("This is a step file: open a workflow and use Import step"), and `importStep` likewise when given a workflow file.

## Merging into a workflow (model.ts, pure)
New function `insertImportedStep(wf, imported, position?)`. It:
- enforces `LIMITS.steps`;
- places the step after the last one, the same way `addStep` does (reuse that position logic), with no automatic edge;
- adds the globals and global variables whose names aren't taken, respecting `LIMITS.componentsPerScope` and `LIMITS.varsPerScope`;
- sets `wf.untrusted = true`;
- returns `{ step, addedGlobals, skippedGlobals, addedVars, skippedVars }`.

## UI
- [files.ts](src/ui/workflow/files.ts): `downloadStep(wf, stepId)` and `readStepFile(file)`. Factor the blob/anchor code into a shared `download(name, json)`.
- [panel.ts](src/ui/workflow/panel.ts) step settings (next to "Delete step", around line 235): an **Export step** button that calls `api.exportStep(step.id)`.
- [page.ts](src/ui/workflow/page.ts) header (line 348):
  - An **Import step…** button and a hidden `<input type=file accept=".json">`.
  - On load: `readStepFile`, then `insertImportedStep`, `commit()`, select the new step, and `panel.flash` a summary such as "Imported step "X". Added globals: a, b. Kept existing: c. Review its scripts and click Allow scripts."
  - Show errors with `flash(…, true)`.
- The panel API gets `exportStep(stepId)` (it calls `downloadStep`).
- No change to the list page, apart from the clearer error that `importWorkflow` now gives for step files.

## Docs
- Update `CLAUDE.md` layout: portable.ts handles `.workflow.json` and `.step.json`.
- Add a `docs/STATUS.md` workflow bullet: step export/import, globals merged by name, and re-lock on import.
- Copy this plan into `docs/` with a timestamp prefix (CLAUDE.md rule).

## Tests
- Unit tests (add to `test/workflow-model.test.ts`):
  - step round trip keeps components, private vars, entry, startUrl and backend;
  - ids are fresh;
  - files and variable values are left out;
  - globals are merged by name without overwriting;
  - `untrusted` is set and `autoRuns()` returns false afterwards;
  - extra fields are refused;
  - each format is refused by the other's importer;
  - the step limit is enforced.
- E2E (add to `e2e/workflow.spec.ts`):
  - on the canvas, select a step, click Export step, and catch the download;
  - in a second workflow, use Import step with that file;
  - the step appears on the canvas, the "scripts not allowed" warning shows, and Run step is disabled until Allow scripts.

## Verification
`npm run typecheck`, `npm test`, `npm run test:e2e`.
