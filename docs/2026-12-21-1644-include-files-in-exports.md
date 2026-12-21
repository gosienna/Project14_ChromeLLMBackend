# Include an app's files in exports, and lift the download cap

## Context

Someone who loaded `capybara-buddy` from a shared Drive folder saw no capybara. Its exported `.workflow.json` has the code but not the 25 `.webp` sprite sheets it is drawn from: exports leave out every binary file. `app`, `solor-system`, `help-me-pass` and `capybara-pet` have the same problem.

Goal: an exported or uploaded app is self-contained, and large ones can be loaded.

Decided with the user:
- **No size cap** on downloading or importing an app file. The existing limits on an app's contents stay: 25 MB per file, 200 files per scope, 250 MB of files per app, 20 MB of code and text.
- **Ask when there are files:** Export and Drive upload show a dialog with file names, total size and **Include files** (ticked). Apps without files export in one click, as now.

- **New exports must load in the extension as it is before this change** (1.1.4 and other releases that read version 2).

## File format (`src/ui/workflow/portable.ts`)

- Files go in the existing top-level `requires` object: `requires.files: [{ scope, name, mime, data }]`, with `scope` `"global"` or a block's id in the file, and `data` in base64. `.block.json` files get the same, plus the app's global files.
- **Why there:** the current importer refuses unknown fields at the top level, in `workflow` and in blocks, but accepts `requires` without looking inside. So an export with files stays `version: 2`, and nothing new appears in `workflow`.
- **In the older extension** the app loads with all its code but without the files, exactly as today: the capybara stays invisible until that person updates. The summary says "included; needs a newer version of the extension to load".
- **Older size limits still apply there:** 20 MB from Drive or a link, about 30 MB from a file. `capybara-pet` (33 MB) loads in an older extension only if exported without files; the export dialog says so when the result would be over 20 MB.
- Without files, the output is the same as now. Older app files keep loading in the new extension.
- `exportWorkflow(wf, files?)` and `exportBlock(wf, id, files?)` stay pure and synchronous; `files` maps file id to base64. `summarize` says "included" or "not included in this file" to match.
- New `importApp(text)` returns `{ workflow, blobs, leftOut }`:
  - strict checks on `requires.files`: known fields only, a scope that exists in the file, names, duplicates, types, base64 and the limits above; sizes come from the decoded bytes; ids are new; the app is `untrusted` as today;
  - `leftOut` lists files the summary says are not included, so files already on Drive get the warning too.
- `importWorkflow(text)` stays as a wrapper for callers that don't handle files (folder format, tests). `importBlock` also returns its blobs and left-out names.
- `parseJson` loses its size check. The 20 MB code and text limit is checked on the parsed app (`checkSize`, which doesn't count file bytes).

Move the pure helpers (`guessMime`, `base64Bytes`, `bytesToBase64`) from `data-files.ts` to a new `file-bytes.ts` and re-export them, so `portable.ts` and the CLI don't pull in IndexedDB. Check that `base64Bytes` handles a 25 MB file, since its regular expression may overflow on very long text; if so, validate in chunks.

## Saving and reading bytes (`data-files.ts`)

- `collectFiles(wf, metas)`: reads blobs from the store as base64. If a file's bytes are missing, the export fails and names it.
- `saveImported(app)`: writes the blobs, then the workflow; removes the blobs if the save fails.

## Export, upload and import

- **Dialog** (new `export-dialog.ts`): `askIncludeFiles(...)` returns include, leave out or cancel, and resolves at once when there are no files. It says files may include things you uploaded or that blocks saved.
- **Export:** `files.ts` `downloadWorkflow` / `downloadBlock` become async and use the dialog. Callers: `workflows.ts`, `page.ts`.
- **Drive upload:** `library.ts` `upload` takes the choice. `workflows.ts` and `drive.ts` ask once and reuse the answer after a conflict (Overwrite / Keep both).
- **Import:** `add-box.ts` and the Drive `pull` use `importApp` + `saveImported`. Block import in `page.ts` stores the blobs; `insertImportedBlocks` adds global files only where the name is free, and checks the app's file limits first.
- **Install review** (`review.ts`, `install-summary.ts`): shows "Files: 25 (3.7 MB)", or a warning that names left-out files and says the app may not work fully without them. `PullResult` carries `leftOut` to it.

## Drive (`src/ui/drive/library.ts`, `client.ts`, `src/shared/drive.ts`)

- Remove `MAX_DOWNLOAD` and its checks here and in `add-box.ts`.
- **Resumable upload** for bodies over 5 MB, Google's documented limit for the simple and multipart uploads used now. Start a session with the metadata, check that the returned address is on `www.googleapis.com`, then PUT the content. Covers create and update; smaller bodies keep today's path.
- **Update (`pull` replacing a linked app):** when the file carries files, they replace the local ones; old blobs are deleted only after the save succeeds. When it carries none, global files stay as today, and block files are kept for a block with the same unique title instead of being deleted.
- **Local edits:** `contentHash` also covers file metadata when an app has files, so an Update asks before replacing changed files. Existing Drive-linked apps with files will count as edited once.

## CLI (`scripts/app-folder.mjs`, `folder-format.ts`)

`pack` includes files, with their real types; `--no-files` leaves them out. `unpack` writes them to `files/`.

## Text and docs

- UI strings: `panel.ts` ("Exports leave files out") and `drive.ts` ("no binary files from the Data tab").
- `CLAUDE.md` (exports, Drive, CLI, new modules), `docs/STATUS.md`, comments in `portable.ts` and `library.ts`, and the agents guide in `block-api.ts` if it mentions exports.
- `docs/workflow-mode.svg` and `docs/architecture.svg` where they show export or Drive contents; re-render each one edited and check for overflow.
- First step on approval: copy this plan into `docs/` with the time prefix, as `CLAUDE.md` asks.

## Verification

- **Unit tests:** update the "leaves files out of exports" test. Add: round trip of global and block files byte for byte; version 2 with and without files, with `workflow` identical in both; an unknown scope, bad base64, duplicate names and over-limit files refused; an app file over 30 MB imports; `leftOut` from an old export; block import with a name clash; resumable create and update, and a session address on another host refused; pull replacing files; a file change counting as a local edit.
- **E2E:** export an app with an image, delete it, import it and check the block shows the image; the dialog's leave-out path and the review warning; the same through the fake Drive.
- `npm run typecheck`, `npm test`, `npm run test:e2e`.
- **Older extension:** run the importer from the current commit (`c2ae589`, extracted to the scratchpad) on new exports of `capybara-buddy` and of a block, with files included: both must load with all their code. Also import the packed app in a build of that commit.
- **Real apps:** pack and unpack `capybara-buddy` (about 5.2 MB) and `capybara-pet` (about 33 MB) into the scratchpad and compare every file's bytes. Import the packed `capybara-buddy` into the test build, turn on its page block and confirm by screenshot that the capybara appears.
- **Not covered by tests:** a real Google Drive upload over 5 MB, which needs the user's sign-in.

## After it ships

1. Release the new extension version. Older versions load the new exports, but only the new one restores the images. The version bump and release are not part of this change.
2. Export or upload `capybara-buddy` again with **Include files** ticked, replacing the file on Drive.
3. Each user still clicks **Turn on** for the capybara in My apps.

## Accepted risk

With no cap, a wrong or hostile link can download until the page runs out of memory. Chrome also can't hold a text of more than about 512 MB, so a larger file fails to load. An app at the 250 MB files limit comes to about 335 MB and stays under that.
