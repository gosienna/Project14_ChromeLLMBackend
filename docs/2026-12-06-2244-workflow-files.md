# Workflow files: store images, audio, PDFs and other binary data; view images in a new Data tab

## Context
Workflow data today is text only: components (`script | html | css | dataset | text`), stored inside the workflow's IndexedDB record, 1 MB each, 20 MB per workflow. A step that captures an image, audio clip or PDF can only store it as a base64 string inside a JSON dataset, and the panel shows it as text. The user wants (1) binary files of any type, global or private to a step, and (2) a panel to view them, starting with images; audio, PDF and other types show metadata and a Download button for now.

Decisions from the user: a new **Data** tab; exports **leave files out**; files arrive by **user upload**, **step scripts (`api.files`)**, **apps (`workflowApi.files`)**, and the chat gets **LLM tools** that see metadata only.

## Design

### Data model (`src/ui/workflow/model.ts`, pure, unit-tested)
- New `FileMeta { id, name, mime, size, updatedAt }`. Optional `files?: FileMeta[]` on `Workflow` (global) and on `Step` (private). Optional, so existing records stay valid; `schema` stays 1.
- Files are their own namespace, separate from components, so `composeApp`, component tools, `validateContent` and the summary are untouched.
- Helpers mirroring the component ones: `scopeFiles`, `resolveFile` (private first, then global, reusing `scopeChain`), `visibleFiles`, `upsertFileMeta`, `removeFileMeta`, `moveFile`, `renameFile`; names use `validateName`/`COMPONENT_NAME` (extensions allowed: `photo.png`).
- `LIMITS.fileBytes = 25 MB`, `LIMITS.filesPerScope = 200`, `LIMITS.workflowFileBytes = 250 MB` (sum of `size`). Metadata only counts toward the existing 20 MB `workflowBytes`.
- `removeStep` needs no blob work (the page deletes blobs of removed steps' files; see below).

### Byte storage (`src/ui/workflow/store.ts`)
- Bump the DB to version 2 and add an object store `files` (key `${wfId}:${fileId}`, value `Blob`).
- `putFileBlob(wfId, fileId, blob)`, `getFileBlob(wfId, fileId)`, `deleteFileBlobs(wfId, fileIds?)` (a key range `${wfId}:` … for all).
- `deleteWorkflow` also deletes its blobs; `duplicateWorkflow` copies them under the new workflow id (file ids can stay the same, since the key includes the workflow id).

### Shared file helpers (new `src/ui/workflow/data-files.ts`)
- `toBlob(data, mime?)`: accepts `Blob`, `ArrayBuffer`, typed arrays, a `data:` URL or a base64 string (needs `mime`); pure parts unit-tested.
- `guessMime(name, blob)`: the Blob's type, else by extension (png, jpg, gif, webp, svg, mp3, wav, ogg, pdf, json, csv, txt…), else `application/octet-stream`.
- `blobToDataUrl(blob)`.
- `saveFile(wf, scope, name, blob, deps)`: checks limits, reuses the id on overwrite, writes the blob first, then the metadata, then `commit()`. Saves into the scope where the name already exists (like `data.set`), else the caller's scope.
- `deleteFile`, `readFile` (meta + blob).

### Step scripts and apps (`src/ui/workflow/runtime.ts`, `src/ui/tool-sandbox.ts`, `src/ui/workflow/app.ts`)
- New api methods: `files.list()`, `files.get(name)` → `Blob`, `files.dataUrl(name)` → string, `files.save(name, data, mime?)` → `{ ok, name, mime, size, scope }`, `files.delete(name)`. Added to `STEP_METHODS`. `APP_METHODS` gets list/get/dataUrl/save (no delete).
- `Runtime.handler` serves them via `data-files.ts`, scoped like `data.get/set`. The runtime host gets the workflow id (from `get()`).
- Binary must cross `postMessage` without JSON. In `tool-sandbox.ts` `call()`, clone arguments with a helper that keeps `Blob`/`ArrayBuffer`/typed arrays and JSON-clones the rest. Results already pass as structured clones. The app SHIM in `app.ts` drops its `JSON.parse(JSON.stringify(args))` the same way. `app-sandbox.ts` already relays messages unchanged.
- Update `SCRIPT_API` in `page.ts` (system prompt) and the `KIND_HINT`/run text where it lists `api`.

### Data tab (`src/ui/workflow/panel.ts`, `src/ui/style.css`)
- Add `"data"` to `TABS` (between Components and Run).
- **Sections:** "Files" (this scope's own, then "Also visible here: global" for a step), and "Datasets" (dataset components shown read-only as formatted JSON in a collapsible `<pre>`, linking to Components to edit).
- **Files grid:** images get a thumbnail (`<img src=blob:…>`, which works under COEP because blob URLs are same-origin). Click opens a large preview inside the tab with name, type, size and updated time. Other types get a type badge, size and "Preview for this type is coming later".
- **Actions:** "Upload files" (`<input type=file multiple>`, any type), Download (`<a download>` on a blob URL), Rename, Make global / Make private (reusing the `tryMove`/`makePrivateSelect` pattern), and Delete (the existing two-click "Sure?" pattern).
- Object URLs are tracked and revoked on each re-render and on scope change. The tab re-renders on `commit` like the others.

### LLM tools (`src/ui/tools/workflow.ts`, group `workflow`, `defaultEnabled`)
- `file_list({ scope? })` → name, mime, size, scope (global/private).
- `file_info({ name, scope? })` → metadata, and for images their pixel width/height (decoded via `createImageBitmap`).
- `file_delete({ name, scope? })`, with `confirm: true`. The page deletes the blob.
- `describeWorkflow`'s `brief` lists files too, so `workflow_get` and the system prompt show them. The bytes never go to the model.
- `WorkflowHost` gains `files` operations (list/info/delete) that the page implements with `data-files.ts`.

### Export / import (`src/ui/workflow/portable.ts`)
- Exports leave out `files` (both scopes), so `PortableStep`/`PortableWorkflow` don't include it and strict import is unchanged.
- `summarize()` adds "Files (not included in this file): name (mime, size)" per scope, so the recipient knows what to re-add.

### Page wiring (`src/ui/workflow/page.ts`)
- `commit()`/`removeStep` path: after removing a step, delete its files' blobs.
- Pass the workflow id and file helpers to `Runtime`, `SidePanel` and `workflowHost`.

## Files to change
- `src/ui/workflow/model.ts`, `store.ts`, new `data-files.ts`, `runtime.ts`, `panel.ts`, `page.ts`, `app.ts`, `portable.ts`
- `src/ui/tool-sandbox.ts`, `src/ui/tools/workflow.ts`, `src/ui/style.css`
- Tests: `test/workflow-model.test.ts`, `test/workflow-tools.test.ts`, new `test/workflow-files.test.ts`, `e2e/workflow.spec.ts`
- Docs: `CLAUDE.md` (layout line for `data-files.ts` and the Data tab), `docs/STATUS.md`. Per CLAUDE.md, copy this plan into `docs/` with a timestamp prefix first.

## Verification
- `npm run typecheck`; `npm test`. Unit tests cover the model helpers and limits, `toBlob`/`guessMime`, the summary listing files, and the file tools against the fake host.
- `npm run build:test` + Playwright (`e2e/workflow.spec.ts`; locally `PW_CHROMIUM` pointing at the cached Chrome for Testing):
  1. Upload a PNG in the Data tab: a thumbnail renders (`naturalWidth > 0`), and a large preview opens on click.
  2. Upload a PDF: no preview, the type and size show, and Download produces a file of the same size.
  3. A step script `api.files.save("dot.png", dataUrl)` then `api.files.get` returns a Blob of the right size; the file appears in the step's Data tab, and Make global moves it.
  4. An app shows `workflowApi.files.dataUrl("dot.png")` in an `<img>`.
  5. The chat calls `file_list` and `file_delete` (echo engine `/tool …`).
  6. Duplicating a workflow copies its files; deleting a workflow removes its blobs; an export has no files, and its summary names them.
- Rebuild `dist/` for a manual check in Chrome after reloading the extension.
