# Apps mode: easy install and loading workflows

Today the extension reads as a developer tool: you build it from source, the side panel opens on
Site / Playground / Workflows / Skills / Settings, and a shared `.workflow.json` is imported from
the Workflows list and reviewed on a canvas. This plan adds a path for people who only want to
**install, add a workflow, and run it**, without changing any trust rule.

## What the repository has (2026-12-18)

- Not on the Chrome Web Store yet (`docs/STORE.md` steps pending; `drive.config.json` `store.clientId` empty).
- No GitHub Releases; `.github/workflows/ci.yml` builds and tests only.
- `dev.key` empty: every Load-unpacked install gets its own extension id (Drive OAuth and any
  website handoff need a stable id).
- GitHub Pages is on and serves `/docs` (`privacy.html`).
- Drive host repos (`drive.config.json` `hosts`) already give an in-extension gallery, but need a
  Google sign-in, `drive.readonly` and a folder shared with the reader's account.
- Exports already carry `description`, `summary` and `requires: { backends, tools }`.
- `onInstalled` opens nothing; the default model (Qwen2.5 0.5B, ~470 MB) downloads silently on first use.
- Websites only get `window.localLLM` once the user enables them, so a landing page can't detect the extension.

## Phase 1 — install and first run (no new permissions, no trust changes)

1. **Release build.** `scripts/pack.mjs --unpacked` packs the dev build (with `dev.key` when set)
   as `release/chrome-llm-platform-<version>-unpacked.zip`; the store zip is unchanged.
   `.github/workflows/release.yml`: on a `v*` tag, `npm ci`, `fetch:webllm-libs`, both packs, and a
   GitHub Release with the two zips and Load-unpacked steps in its notes.
2. **Welcome page** `ui/welcome.html`, opened by the worker on `onInstalled` reason `install`
   (not in test builds). Three steps:
   - *Pick a model*: a recommendation from the device probe (`shared/onboarding.ts`
     `recommendModel`, pure, unit-tested: WebGPU and memory decide between Qwen3.5 4B, Qwen3.5 2B
     and Qwen2.5 0.5B; Chrome's built-in model offered when present). **Download** saves the choice
     and runs the host's `download` admin op with progress. **Use an API key instead** opens Settings.
   - *Open the side panel* (`chrome.sidePanel.open` from the click).
   - *Add a workflow*: pick a `.workflow.json` (same import as the Workflows list: `untrusted`,
     backend check on its canvas) or go to the Drive library.
   Also reachable from Settings ("Welcome / setup") so it isn't one-shot.
3. **README**: an "Install from a release" section before build-from-source.

## Phase 2 — adding and reviewing workflows

4. **One "Add a workflow" box** (welcome page, Workflows list): file drop, https link (fetched in
   the extension page without cookies; when the site blocks cross-site reads, a second button asks
   for host permission for that one origin from its click, then retries; http only for localhost),
   Drive link (file: pulled with `drive.readonly`; folder: added as a host repo).
5. **Install review screen** before the canvas: name, description, `requires` (backends through
   `backend-check.ts` with Turn on / Save key / Use default), page-block patterns, module references,
   and a plain "contains scripts from the file's author" line. **Install & open** is the Allow-scripts
   click (running stays the user's Run click); page blocks still switch on only through their own dialog.

## Phase 3 — Apps home and Developer mode

6. **My apps** home in the side panel: tiles per workflow, **Run** shows its main block's UI (or I/O
   card) full-panel through the existing App-tab location; **Edit** opens the canvas.
7. **Developer mode** setting (`Settings.developerMode`, true when absent so existing installs keep
   every view; the worker sets it false on a fresh install) shows Site, Playground, Workflows and
   Skills next to My apps and Settings.
8. Optional export metadata `app: { icon, mainBlock }` (strict parser; older files fall back to the
   first block).

## Phase 4 — public gallery

Decided 2026-12-18: direct handoff through `externally_connectable` limited to the Pages origin
and path; `dev.key` not set yet, so `docs/gallery/extension-ids.json` stays empty and unpacked
users paste their extension ID on the page once (kept in that browser's localStorage).

9. Landing page `docs/index.html`: install button (store link once listed, else the Release zip
   with steps), gallery cards from `docs/gallery/*.workflow.json` summaries.
10. **Open in extension** handoff through `externally_connectable` limited to the Pages origin: the
    page sends a URL only, the extension fetches the file and imports it `untrusted`; also answers a
    ping so the page can show "Installed". Decisions for the owner: this is the first path from a
    website into the extension, and it needs a stable extension id (store id, or `dev.key`, which
    resets existing unpacked installs — export workflows first).

## Figures and status

Phase 1 adds a UI page (welcome) and an install trigger: `architecture.svg` gets the welcome page in
the UI group. Phase 2–4 change workflow import and add a message path: update `workflow-mode.svg`
and `architecture.svg` then. Each phase adds a section to `docs/STATUS.md`.
