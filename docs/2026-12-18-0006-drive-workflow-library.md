# Google Drive workflow library: host repos and a private folder

## Context
The user wants to share workflows through Google Drive without giving anyone a key or access to their own Drive.
- **Host repo:** the user (the "host") keeps workflows in a Drive folder and shares it, read-only, with chosen Google accounts. Those users import from it.
- **Private folder:** every user can link their own Drive folder to upload (push) workflows and pull them back, for backup and moving between computers.
- **Where:** a new **Drive** page in the Chrome side panel lists both, and imports from either.

Decisions:
- **Each user signs in with their own Google account** (OAuth through `chrome.identity`). No API key or client secret ships; the OAuth client ID is public and goes in the manifest.
- **Scopes:**
  - `drive.file` for the private folder, and for a host repo the host creates from the extension. It only covers files the extension created.
  - `drive.readonly` is asked for only when a user adds a host repo by pasting its link, because a host repo shared from someone else's Drive can't be read under `drive.file`.
  - `drive.readonly` is a **restricted scope**. While the Google consent screen is in "Testing" it works for up to 100 listed test users; a public release needs Google's verification and a yearly security assessment.
- **No Google Picker:** it loads remote script, which MV3 and the Web Store forbid. Host repos are added by pasted folder link instead.
- Users add host repos by link in the Drive page, and can add more than one.

## Setup the user does (outside the code)
1. In Google Cloud Console, create a project, turn on the **Drive API**, and configure the **OAuth consent screen**: add the scopes `drive.file` and `drive.readonly`; while in Testing, add the test users.
2. Fix the extension ID:
   - Store build: the Web Store item ID.
   - Unpacked dev build: a manifest `"key"` (the public key from the Developer Dashboard, or a generated one).
3. Create **OAuth client(s) of type "Chrome Extension"** for that ID, or one per ID (store and dev). Give me the client ID(s); they aren't secret. If a client shows a *secret*, it's the wrong type.

## Design

### Manifest and build
- `src/manifest.json`:
  - `optional_permissions` adds `"identity"`. It is optional, so updates keep working; it is requested from the click that connects Drive, the way `downloads` is.
  - `oauth2: { client_id, scopes: ["https://www.googleapis.com/auth/drive.file"] }`.
- No host permissions: the Drive API answers CORS requests from extension pages with a Bearer token, so `fetch` works under COEP.
- `scripts/build.mjs` `copyStatic()` writes `oauth2.client_id` (and the dev `"key"` for unpacked builds) from a committed `drive.config.json`: `{ "store": { "clientId" }, "dev": { "clientId", "key" } }`. Neither value is secret.
  - `pack.mjs` uses the store client and leaves out `"key"`.
  - `dist-test` gets a fake Drive (see Tests) and no `oauth2`.
- `pack.mjs` check: refuse to pack if `drive.config.json` has a field named like a secret (`client_secret`, `private_key`).

### Drive access (`src/shared/drive.ts` pure, `src/ui/drive/client.ts`)
- `shared/drive.ts`, unit-tested:
  - Folder-link parsing: `drive.google.com/drive/folders/<id>`, `…/u/0/folders/<id>`, `open?id=`, a bare id.
  - `files.list` query builders: `'<folder>' in parents and trashed = false`, with `supportsAllDrives` / `includeItemsFromAllDrives` so shared drives work.
  - Response validation (id, name, mimeType, modifiedTime, md5Checksum, owners/lastModifyingUser display name).
  - The `.workflow.json` filter, a recursion cap (subfolders 3 deep, 500 files) and the multipart upload body.
- `ui/drive/client.ts` (extension pages only):
  - `token(scopes, interactive)`: `chrome.permissions.request({ permissions: ["identity"] })` from a click, then `chrome.identity.getAuthToken({ interactive, scopes })`.
  - On a 401, `removeCachedAuthToken` and retry once. A `disconnect()` revokes the token (`https://oauth2.googleapis.com/revoke`) and clears the cache.
  - Operations: `listFolder`, `download(fileId)` (`alt=media`), `create(folderId, name, json)` (multipart), `update(fileId, json)`, `ensurePrivateFolder()`, `createHostFolder(name)`.
    - `ensurePrivateFolder()` finds or creates the folder "Local LLM Workflows", marked with `appProperties.localLlm = "private"`.
- Tokens are never stored by us, never logged, never sent to the router, offscreen host, sandboxes, blocks or websites. Drive calls happen only in extension pages.

### Settings (`src/shared/settings.ts`, `chrome.storage.local`)
- `drive?: { privateFolderId?: string; hosts: { folderId, name, addedAt }[] }`, at most 10 hosts. Not exported.

### Workflow link (`src/ui/workflow/model.ts`)
- `Workflow.drive?: { fileId: string; md5: string; where: "private" | "host" }` records where a local workflow was pushed or pulled from and the version it matched.
  - Local only: `portable.ts` leaves it out of exports, `mergeWorkflow` merges it like other settings.

### Trust (CLAUDE.md rule: imports stay untrusted)
- **Host pulls are always `untrusted`:** no block runs until Allow scripts.
- **Private pulls stay trusted only when the file is the exact version this browser last pushed** (`md5` matches `Workflow.drive.md5`). Anything changed elsewhere, your other computer included, comes in `untrusted`.
- `autoRun` is never carried, since exports don't carry it.

### Side panel: Drive page (`src/ui/drive.html` + `src/ui/drive.ts`)
- The nav in `sidepanel.ts` gets `{ id: "drive", label: "Drive", page: "drive.html" }` after Workflows; `build.mjs` copies the page.
- The page reuses `dom.ts` `h()`, `embed.ts` and the list styles of `workflows.ts`.
- **Account bar:** Connect Google Drive (asks for `identity`, then `drive.file`), the connected state, and Disconnect.
- **Host repos:**
  - Add host repo: paste a folder link → ask for `drive.readonly` → name from the folder.
  - Each repo lists its `.workflow.json` files: name, owner, modified, and the summary read from the file on expand.
  - **Import** (as a new untrusted workflow, opened via `openWorkflow`); **Open in Drive ↗**; Remove repo.
  - A 403/404 shows "You don't have access to this folder; ask its owner to share it with <your account>".
- **Host tools (for you):**
  - **Create host repo**: a folder made by the extension, so `drive.file` covers it.
  - **Publish** a local workflow into it, and **Update** it.
  - **Share in Drive ↗** opens the folder's sharing page; sharing itself stays in Drive's own UI.
- **My Drive (private):**
  - Link: create or find "Local LLM Workflows", or paste another folder that the extension made.
  - Lists the files, with **Pull** (import; or, when a local workflow links to the file, "Update local copy", which replaces its content and keeps its id, under the trust rule) and **Delete from Drive** (confirm).
  - **Upload** picks a local workflow (create, or update the linked file when it's the same file id). A conflict, where the remote md5 differs from the last one seen, offers Keep both, Overwrite or Cancel.
- The Workflows list (`ui/workflows.ts` card) gets **Upload to Drive**, which runs the same upload flow, and a small "in Drive" badge when `wf.drive` is set.
- Binary workflow files (`api.files`, Data tab) are left out, as in exports; the page says so.

### Docs
- `CLAUDE.md`:
  - Layout: `shared/drive.ts`, `ui/drive/`, `ui/drive.ts`.
  - Rules: `identity` optional permission; Drive tokens only in extension pages; Drive pulls follow the untrusted rule; `drive.readonly` only on a host-repo click; no client secrets.
- `PRIVACY.md`: Drive access, the scopes and what is read or written.
- `docs/BUILD_PLAN.md`, `docs/STATUS.md`.
- Figures:
  - `architecture.svg`: UI pages → Google Drive API via `chrome.identity` token, with no path from pages, sandboxes or the router.
  - `workflow-mode.svg`: list/store ↔ Drive library (host repos, private folder) and the trust rule.
  - Re-render both and check for overflow.

## Tests and verification
- `npm run typecheck`, `npm test`. Unit tests:
  - `shared/drive.ts`: link parsing, queries, multipart, validation, recursion cap.
  - The client against a stubbed `fetch` and `chrome.identity`: 401 retry, pagination, create vs update, conflict detection.
  - Trust decision on pull (md5 same, different, host).
  - Portable: `drive` is never exported.
- `npm run test:e2e`: `dist-test` swaps the client for an in-memory fake Drive (`__DRIVE_FAKE__` define), seeded through the worker's `__test` hook.
  - The side panel's Drive page: connect.
  - Add a host repo and import, which comes in untrusted.
  - Private upload → pull of an unchanged file stays trusted; after a fake remote edit it comes in untrusted.
  - Conflict prompt.
  - Disconnect.
- Manual, with your client ID:
  - Load unpacked with the dev key and connect your account.
  - Create a host repo, publish a workflow, and share the folder with a second (test-user) account.
  - In a second Chrome profile signed in as that account, add the host link, list and import.
  - A third account not shared with gets the access message.
  - Upload/pull between two profiles of the same account.

## Deferred: audio input (next task, planned earlier)
- **Scope:** native audio only (Gemini `inlineData`; OpenAI-compatible `input_audio` with per-provider formats; Chrome Nano; Gemma 4 through Transformers.js).
  - Everything else refuses with `NotSupportedError "<model> does not accept audio"`: Anthropic, xAI, DeepSeek, Ollama, WebLLM, wllama.
- **Who sends:** websites may send audio behind a per-site **Audio input** switch (off by default); extension pages always.
- **UI:** audio files plus microphone recording, with a `ui/mic.html` fallback for the side panel.
- **Blocks:** `api.llm({ audio })`.
- **Formats:** the host converts formats a backend can't take to 16 kHz WAV (`offscreen/audio.ts`).
- The full plan was written in this session; redo it in plan mode after Drive ships.
