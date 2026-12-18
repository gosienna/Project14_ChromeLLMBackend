# Chat attachments: audio, PDF, text files, SVG

## Context
The shared chat UI (`src/ui/chat/attachments.ts`, used by the playground and the workflow chat) accepts images only. Users want to give the model more context: audio (files and mic recordings), PDFs, plain-text files and SVG. The cloud catalog already records each model's inputs (`CloudInput`: text/image/audio/video/pdf in `shared/cloud-models.ts`, `provider-models.ts`), but nothing past `images` reaches the protocol or the adapters.

Decisions made with the user:
- **Audio**: upload plus a Record button (mic). Sent natively to models that take audio. On other backends the tray shows a warning, as it does for images today. No transcription.
- **PDF**: sent natively where the model lists `pdf`. Otherwise the text is pulled out with a bundled **pdf.js** and sent as text.
- **SVG**: sent as its source text, like any text file.
- **Text files** (txt, md, csv, json, code, html, xml, svg…): put into the message text in the UI. This works on every backend and needs no protocol change.

## Design

### Protocol (`src/shared/protocol.ts`)
- Add `FILE_MIME_TYPES = ["application/pdf", "audio/wav"]` and `interface FileInput { mimeType; data; name }`; `ChatMessage.files?: FileInput[]` (user turns only).
- `isMessages(v, ui)`: allow `files` only when `ui` is true (same gate as `images`, so pages can't send them). Check strictly: allowed keys, mime type, base64 shape, a name of at most 255 characters, `MAX_FILES_PER_MESSAGE = 8`, `MAX_FILE_BASE64 = 14_000_000` (~10 MB: about 5 min of 16 kHz mono WAV, or a large PDF).
- `estimateMessageTokens`: estimate from file size (WAV: bytes/1000 ≈ 32 tokens/s; PDF: a flat per-100 KB figure).
- Add the type `Modality = "text" | "image" | "audio" | "pdf"`.

### Capabilities
- `Backend` (`offscreen/backend.ts`): replace `acceptsImages()` with `inputs(): Modality[]`, and keep `acceptsImages()` as a helper built on it in the callers (`with-tools.ts` passes it through).
  - `cloud-backend.ts`: `info.input` filtered to `Modality` (unknown model: `["text","image"]`, as today).
  - `local-runtime.ts`: text, plus image when `takesImages`, plus audio for the `nano` engine; `dummy` takes all of them.
- `host.ts`: generalize the check at :133. A file whose modality the backend lacks fails with `NotSupportedError`. `info` returns `inputs` next to the existing `images` boolean, which stays for compatibility.

### Adapters / engines (native file parts)
- `adapters/anthropic.ts`: PDF → `{type:"document", source:{type:"base64", media_type:"application/pdf", data}}` before the text. Claude takes no audio, and the capability check stops it first.
- `adapters/gemini.ts`: each file → `inlineData { mimeType, data }`, as images are sent now.
- `adapters/openai-compat.ts`: PDF → `{type:"file", file:{filename, file_data:"data:application/pdf;base64,…"}}`; WAV → `{type:"input_audio", input_audio:{data, format:"wav"}}`.
- `engines/nano.ts`: audio → `{type:"audio", value: Blob}` parts, with `{type:"audio"}` in `expectedInputs`.
- `engines/dummy.ts`: echo the file mime types next to the image types, for e2e.
- `offscreen/trace.ts`: check that its base64 shrinking also covers `files` (it already handles long base64 strings in general).

### UI (`src/ui/chat/attachments.ts`, rename the class concept to "attachments", keeping its API)
- One **Attach** button (replacing "Add image") whose `accept` covers images, audio, PDF and text extensions, plus a **🎙 Record** button. Paste and drop take any of these types.
- Each item is one of these kinds:
  - `image`: as today.
  - `audio`: decoded with `AudioContext.decodeAudioData`, resampled to 16 kHz mono and written out as WAV (new pure `shared/wav.ts`: `encodeWav(Float32Array, rate)`, unit-tested). That gives one format every provider accepts.
  - `pdf`: keeps the bytes, and pulls out the text when attached (lazy-loaded pdf.js; pages counted).
  - `text`: decoded as UTF-8 and capped (e.g. 200k chars, with a warning when cut). Binary-looking files (NUL bytes) are refused.
- **Record**: `getUserMedia({audio:true})` → `MediaRecorder` → stop → the same WAV path. The button shows elapsed time and stops at 5 min. Chrome shows no permission prompt in the side panel. When that fails with `NotAllowedError` inside the panel, open a small `ui/mic.html` tab that asks once, after which the extension origin keeps the grant. No manifest permission is needed.
- `setAccepts(inputs: Modality[])` replaces `setAccepts(boolean)`. Each chip warns on its own: audio or images on a backend without them get "this backend can't read …; sending will fail". A PDF chip shows "native" or "as text (N pages)".
- `take()` returns the items. New helpers replace `imageInputs`/`imageStrip`:
  - `composeInput(text, items, inputs)` → `{content, images?, files?}`. Text files, and PDFs when `pdf ∉ inputs`, go ahead of the user's text as `<file name="…">…</file>` blocks.
  - `attachmentStrip(items)`: the user bubble shows thumbnails for images and chips (icon, name, size) for the rest, instead of the raw inlined text.
- Tray chip styles go in `src/ui/style.css`.
- Callers: `ui/playground.ts` (`describeBackend` passes `info.inputs`; the send path; rebuilding bubbles from an edited request must show `files` as chips) and `ui/workflow/chat.ts` (`checkImages` → `checkInputs`, cached per backend; the send path).

### pdf.js bundling
- Add `pdfjs-dist` to `dependencies`. In `build.mjs`, bundle its worker as its own file (e.g. `ui/pdf.worker.js`) and point `GlobalWorkerOptions.workerSrc` at `chrome.runtime.getURL`. Put the extraction in `src/ui/chat/pdf-text.ts` and load it with a dynamic import, so the chat pages don't pay for it until a PDF is attached. Keep the output unminified. Check that it runs under the pages' CSP/COEP. If the worker can't load, fall back to `disableWorker`.

### Docs and figures
- `CLAUDE.md`: the `ui/chat/` line ("Attachments (image input…)" → images, audio, PDF and text files) and the `llm-playground` trust rule ("attach images" → "attach images, audio and PDFs"; pages still never send them).
- `docs/architecture.svg`: the labels at ~:198 and ~:220 ("chat + images", "attach images"). Check `workflow-mode.svg` for chat image labels too. Re-render with headless Chrome `--screenshot` and check for text overflow.
- `docs/STATUS.md`: add the item.

## Critical files
`src/shared/protocol.ts`, `src/shared/wav.ts` (new), `src/offscreen/{backend,cloud-backend,local-runtime,host,trace}.ts`, `src/offscreen/tools/with-tools.ts`, `src/offscreen/adapters/{anthropic,gemini,openai-compat}.ts`, `src/offscreen/engines/{nano,dummy}.ts`, `src/ui/chat/attachments.ts`, `src/ui/chat/pdf-text.ts` (new), `src/ui/mic.html`+`mic.ts` (new), `src/ui/playground.ts`, `src/ui/workflow/chat.ts`, `src/ui/style.css`, `build.mjs`, `package.json`.

## Verification
- `npm run typecheck`, `npm test`. New unit tests cover:
  - the protocol: `files` accepted only with `ui`; bad mime type, extra keys, oversize and page requests are rejected;
  - each adapter's file parts (anthropic document, gemini inlineData, openai file/input_audio);
  - `encodeWav`;
  - `composeInput` (text inlining, PDF as native vs as text);
  - the host's `NotSupportedError` for audio on a backend without audio.
- `npm run test:e2e`: in the playground and the workflow chat, attach a `.txt`, a `.svg` and a small PDF via `setInputFiles`. The echo reply should contain the file text and `[application/pdf]`. The tray warning should appear for audio when the backend lacks it (stub a text-only info if one is needed).
- Manual (`npm run build`, load unpacked): a PDF to Claude/Gemini (native) and to a local model (text); a recording to Gemini and to Chrome built-in; recording from inside the side panel (the permission tab flow).

## Later (suggested, not in this change)
Attach the current tab (its readable text, the selection, or a screenshot through `captureVisibleTab`); screen or webcam capture as an image; video for Gemini, or frames for vision models; Office files (docx/xlsx/pptx → text); a code folder as a tree plus file contents; a URL → page text; workflow data files (`api.files`) and skills as chat context; OCR (tesseract.js) for text-only models; local Whisper transcription for audio on text-only backends.
