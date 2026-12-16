# Import: ask the user to turn on the backends a workflow needs, else use defaults

## Context

Exports record the exact backend ids a workflow uses: the workflow default, block backends, and LLM roles such as `anthropic:claude-opus-5-5`, `local:<id>`, or a bare provider. Today an imported workflow whose backends aren't set up here loads silently. The pickers show `… (not set up)`, and the first `api.llm()` fails with `NotAllowedError` or a similar error; Run workflow stops at that block.

Wanted:
- After loading, prompt the user to turn on each required backend.
- If they refuse, use a default instead.

The user chose:
- **Rewrite the workflow** on refuse, so the pickers show what will run and a re-export writes the new choice.
- **Prompt on import, plus a banner** whenever an opened workflow uses backends that aren't available (for example, a key removed later).

## Pure logic: `src/shared/backend-status.ts` (new, unit-tested)

- `BackendFacts`: the settings, keystore status (`locked`, `unlocked`, which providers have keys), the providers with host permission, the fetched model lists, and the downloaded local ids.
- `backendStatus(id, facts)` returns one of `ok` · `unknown-provider` (including Ollama not connected) · `off` (provider disabled) · `no-permission` · `no-key` · `keystore-locked` · `unknown-model` · `local-missing`.
  - It reuses `splitBackendId` (`shared/settings.ts`), `findProvider` / `allProviders`, and `isKnownModel` (move it from `background/models.ts` into this file and re-export it, so the router and UI share it).
- `defaultFor(id, facts)`: what replaces a missing id when the user refuses.
  - `<provider>:<model>` whose provider is usable but whose model isn't offered becomes the bare `<provider>` (its model from Settings).
  - `local:<id>` becomes `local` (the configured local model).
  - Anything else becomes `undefined`, meaning the user's default.

## Model: `src/ui/workflow/model.ts` (pure)

- `backendUses(wf, filter?)` returns `[{ id, where }]` for every place an id is written: the workflow default, workflow roles, each block's backend, and its roles. `where` is a readable label such as `Block "Extract" · role extract`. An optional block-id set limits it to the blocks just imported.
- `replaceBackend(wf, from, to | undefined, fallback)` rewrites every use:
  - backend fields are set to `to`, or deleted when `to` is undefined (they inherit);
  - roles are set to `to ?? fallback`, so `api.llm({ use })` keeps working.
- `Workflow.backendsReviewed?: true`: set once the dialog is closed after an import. It is local only: never exported (`portable.ts` drops it), and kept by `mergeWorkflow`.

## Dialog: `src/ui/workflow/backend-check.ts` (new)

`gatherFacts(client)` collects the facts from `getSettings`, `keystoreStatus`, `chrome.permissions.contains` per provider, `getProviderModelLists`, and the local ids in `backendOptions`.

`backendCheckModal({ wf, ids, commit, fallback, client })` opens a modal in the `wf-modal` style, like `pageAccessModal` in `page-common.ts`. It has one row per missing id, showing the id, its label, where it's used, and its status in plain words, with an action:
- **off / no-permission → "Turn on"**: `chrome.permissions.request({ origins: [p.hostPattern] })` straight from the click, then `saveSettings` with `providers[id].enabled = true`. This is what options.ts does (`:608`).
- **no-key**: a password input and **Save key** (`setKey`). If the key store is locked, the row says "Unlock the key store in Settings" and links to it.
- **unknown-provider / local-missing / Ollama**: **Open Settings** (`chrome.runtime.openOptionsPage`), because adding a custom provider or downloading a model belongs there.
- **unknown-model**: no turn-on is possible; it says "Your Anthropic account doesn't offer this model".
- **Every row: "Use default"**, showing the replacement ("→ Anthropic · Claude Haiku 5.5 (settings)" or "→ your default (Local · Qwen…)"), applied with `replaceBackend`.

While the dialog is open it re-checks on `chrome.storage.onChanged` (settings, keys, model lists) and `chrome.permissions.onAdded`. A row that becomes `ok` shows ✓ Ready.

Footer:
- **Use defaults for the rest** (the refuse path) applies `defaultFor` to every row not ready, then commits.
- **Close** leaves the rest as they are; the banner stays.

Both buttons set `backendsReviewed` and commit. Nothing here runs workflow code, and the untrusted / Allow-scripts gate is unchanged.

## Where it appears

- **Workflow import** (`src/ui/workflows.ts`): after `saveWorkflow`, open the imported workflow (as `create()` does), so the user lands on its canvas.
- **On load** (`src/ui/workflow/page.ts`): after the workflow and `backends` are loaded, compute the missing ids with `backendUses` and `backendStatus`.
  - If some are missing and `!wf.backendsReviewed`, open the dialog.
  - Otherwise show a banner in the header (`wf-backend-banner`): "2 LLM backends this workflow uses aren't available · Review", which opens the dialog.
  - Recompute after `commit` and on the existing settings / model-list storage listener (`page.ts` ~`:774`).
- **Block import** (the `blockInput` handler, `page.ts` ~`:695`): after `insertImportedBlocks`, run the dialog for the ids used by the new blocks only.
- The block's own tab (`block-view.ts`) only shows the banner text, with a link to the workflow tab.

## Docs

- `CLAUDE.md`: in the Workflow layout, add `backend-check.ts` (the import dialog, `backendsReviewed` never exported) and `shared/backend-status.ts`.
- `docs/workflow-mode.svg`, which shows the list, store and canvas page: add "import → backend check (turn on or use defaults)". Re-render it and check the text fits.
- `docs/STATUS.md`, `docs/BUILD_PLAN.md`. On approval, copy this plan to `docs/<date>-import-backend-check.md`.

## Verification

- `npm run typecheck`, `npm test`. New `test/backend-status.test.ts`:
  - every status from the facts (disabled, no permission, no key, locked, unknown model, local missing, Ollama not connected, ok);
  - `defaultFor`;
  - `backendUses` and `replaceBackend`: backend fields cleared, roles set to the fallback, and only the filtered blocks touched;
  - `backendsReviewed` isn't exported.
- `npm run test:e2e`, new e2e test (echo engine). Import a workflow file whose block uses `anthropic:claude-opus-5-5`, with a role `extract` on it, and `local:not-downloaded`. Check that:
  - the import opens the canvas, and the dialog lists both ids with their uses;
  - **Use defaults for the rest** leaves the block backend at Inherit, sets role `extract` to the default id, and sets `local:not-downloaded` to `local`;
  - Allow scripts, then running the block: `api.llm({ use: "extract" })` replies;
  - reopening shows no dialog and no banner;
  - with Anthropic still off, the Turn on button and permission prompt can't be driven in Playwright, so only the row status ("Anthropic is off") is checked.
- Block import: importing a `.block.json` with a missing role opens the dialog for that block only.
- Manual: with a real key, Turn on → the permission prompt → Save key; the row turns ✓ Ready and the block calls Claude.
