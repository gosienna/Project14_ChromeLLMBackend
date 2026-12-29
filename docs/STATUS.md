# Build status

Tracks `docs/BUILD_PLAN.md`. Legend: **done** = implemented and covered by unit or e2e tests; **built, untested** = implemented but not exercised against a real model or provider yet.

## Phase 1 — relay chain with a dummy engine — done

- Main-world stub `window.LanguageModel` (`availability`, `params`, `create`, `clone`, `destroy`, `prompt`, `promptStreaming`, `append`, `measureInputUsage`, `inputUsage`/`inputQuota` plus `contextUsage`/`contextWindow` aliases, `AbortSignal`, `downloadprogress` monitor) and `window.localLLM.info()`
- Content-script relay: MessageChannel handshake with per-page nonce, `event.source === window`, schema validation, visibility observed in the isolated world
- Service worker router, offscreen host, echo engine
- E2E: round trip, streaming, clone, destroy, abort, usage log has no prompt text

## Phase 2 — local engines — built, untested against real weights

- `TransformersEngine` (WebGPU, WASM fallback; ORT wasm bundled under `vendor/ort/`), `WebLLMEngine` (model libraries bundled from `vendor/webllm-libs/`), `WllamaEngine` (GGUF on WebGPU or CPU; streams weights into GPU memory with JSPI + Memory64, so models beyond the 4 GB wasm heap load; COOP/COEP set for multi-threading), optional `NanoEngine` (Chrome built-in)
- Auto-selection (WebGPU → first of WebLLM, Transformers.js, wllama that can run the model; no WebGPU → wllama), per-model engine pin; GGUFs over 3.5 GB need WebGPU + JSPI + Memory64, probed in the host
- Catalog: 86 local models from 0.26B to 122B: every chat model in Project05 (its WebLLM, wllama and Transformers.js lists) merged with ours into one entry per model with a build per engine, plus Gemini Nano and the echo engine. Every file, shard and image projector checked against the Hugging Face API (none gated); twenty WebLLM libraries bundled (~132 MB). Project05's non-chat models (captioning, OCR, classification, speech, embeddings) are left out: the Prompt API is chat only
- Vision: 25 GGUFs load with their image projector on wllama (images re-encoded to JPEG for llama.cpp), Phi-3.5 vision on WebLLM, Gemma 4 E2B/E4B and Ministral 3 on Transformers.js through AutoProcessor. `takesImages()` decides per model and engine
- Capabilities per model and engine: input → output (`ioLabel`) and native tool calling (`takesTools`, wllama only). The `tools` flag comes from each GGUF's chat template on Hugging Face (50 models), not from family assumptions. Options shows them in the model list and a per-engine table. Pages cannot pass tools yet
- Reasoning models (Qwen3, gpt-oss): llama.cpp separates thinking (`reasoning_format: "deepseek"`, plus a `<think>` splitter fallback); pages get the answer only, the playground shows thinking; options toggle turns thinking off or down
- Weights stored in IndexedDB: Transformers.js and wllama share `model-store.ts` (64 MB Blob chunks, file record written last so interrupted downloads read as absent); WebLLM uses its `cacheBackend: "indexeddb"`. Older Cache Storage / OPFS copies are removed once on first start
- Capability probe, lazy load, one model at a time, FIFO queue, idle unload (default 10 min), download/delete from options, `downloadprogress` to pages
- Forced abort (`offscreen/abortable.ts`): abort releases the FIFO turn even if the engine ignores its signal; an engine still busy 5 s after abort is unloaded and reloads on the next request; queued requests leave the line when aborted. Popup shows requests running or queued, with **Force stop all** and a per-site stop (`stop` admin op). Unit-tested with a hanging generator; a stuck model *load* is not covered yet
- Not yet verified: real downloads and generation in Chrome on the device matrix, including large-model loads and out-of-memory handling. Benchmarks (tokens/sec, TTFT, memory over 20 sessions) not started.

## Phase 3 — consent and permissions — done

- Browser gate: `chrome.permissions.request` from popup/options, content scripts registered only for permitted, enabled origins (top frame only), synced in place on change
- Model gate: Allow once (per tab, session storage) / Always / Deny dialog, cloud wording, third-party-script warning; revocable; revocation destroys sessions and closes ports immediately
- Hidden tabs need prior "Always"; per-origin concurrent sessions, tokens/minute, max context; daily per-site and monthly per-provider token caps
- E2E: unapproved origin sees nothing, consent dialog flow, deny, session limit, revocation, iframes excluded, hijack attempt ignored

## Phase 4 — cloud providers — built, adapters unit-tested

- `AnthropicAdapter`, `GeminiAdapter`, `OpenAICompatAdapter` (OpenAI, xAI, DeepSeek, OpenRouter, custom base URLs) with SSE parsing, error mapping to `DOMException` names, token usage
- Keys in `chrome.storage.local`, optional passphrase lock (PBKDF2 → AES-GCM, unlocked key in `chrome.storage.session`)
- Provider host permissions requested when enabled; per-site allowed backends; fallback only when allowed for the site
- Curated model list per provider (`shared/cloud-models.ts`, prices as of 2026-10-20): options model picker and per-provider Models tables (input → output, context, reasoning, tools, list price); `CloudBackend` takes context window, image input and tool mode from it (unlisted ids keep 128K / images / native); usage log records the cloud model and prices it; retired default ids (`grok-3-mini`, `deepseek-chat`, `deepseek-reasoner`) migrate on load. Reasoning is informational: adapters don't send thinking/effort parameters yet
- Not yet verified against live provider APIs.

## Playground — done (echo engine); image input unit-tested per adapter

- `ui/playground.html`, opened from the popup (**Open playground**) or the options nav: a chat with the local model or any enabled provider, with streaming, Stop, New chat, an optional system prompt and temperature
- Image input: attach, paste or drop images (PNG/JPEG/WebP/GIF). Images over 1568 px on the long edge are downscaled, and each is capped at about 5 MB and 8 per message. They go to Anthropic, OpenAI-compatible and Gemini adapters, Chrome's built-in model (`expectedInputs`) and the echo engine. Text-only local engines get `NotSupportedError`, and `localLLM.info()` reports `images`
- Router: separate `llm-playground` port accepted only from the playground's URL. The backend is chosen by the page, there's no site consent, and provider monthly caps apply. Web pages still can't send images (`parsePageRequest` rejects them unless the playground flag is set)
- The message box of every chat (Chat and an app's chat, Model and Agent; the shared `Composer`) grows by dragging the grip in its top right corner up: from a line to half the window, double-click resets, arrow keys work on the focused grip
- E2E: chat, image round trip, Stop, New chat, other extension pages refused on the playground port. Not yet verified against live vision APIs or Gemini Nano's multimodal input.

## Chat attachments: audio, PDF, text files, SVG — done (echo engine); file parts unit-tested per adapter

Plan: `docs/2026-12-18-1004-chat-attachments.md`.

- Shared by the playground and the workflow chat (`ui/chat/attachments.ts`, pure parts in `ui/chat/compose.ts`). **Attach** takes images, audio, PDF and text files (txt, md, csv, json, code, html, xml…), by picker, paste or drop, up to 8 per message; **🎙 Record** records from the microphone (5 min cap). In the side panel, where Chrome shows no permission prompt, a `NotAllowedError` opens `ui/mic.html` in a tab to ask once
- Text files and SVG (as source) are put into the message as `<file name="…">…</file>` blocks ahead of the user's words (200k chars per file, NUL-byte files refused), so they work on every backend; the bubble shows chips, not the text
- Audio is decoded and re-encoded to 16 kHz mono WAV (`shared/wav.ts`), so it goes as one format: Gemini `inlineData`, OpenAI-compatible `input_audio`, Chrome's built-in model (`{type:"audio"}` parts, `expectedInputs`)
- PDFs are read with a bundled pdf.js (legacy build for Chrome 116; `ui/pdf.worker.js`, loaded only once a PDF is attached). Models that list `pdf` get the file (Anthropic `document`, Gemini `inlineData`, OpenAI-compatible `file`); others get the text pdf.js found, with the page count
- Protocol: `ChatMessage.files` (`application/pdf`, `audio/wav`, base64 ≤ ~10 MB, a name, ≤ 8), accepted only on the extension's own chat ports, like images; pages and `initialPrompts` still reject them. `Backend.inputs()` (text/image/audio/pdf: the cloud catalog's `input`, local `takesImages` plus audio on Gemini Nano, everything on the echo engine); the host refuses files a backend can't read with `NotSupportedError` (`offscreen/inputs.ts`); `info` reports `inputs`. Chips warn about audio or images on a backend without them; later sessions carry the words and inlined files, not images, audio or native PDFs
- Tests: protocol validation, adapter file parts, `encodeWav`, `composeInput`, `checkInputs`; E2E: text + SVG + PDF + WAV round trip in the playground, PDF as text when the backend can't read PDFs, the audio warning, unsupported files; a Markdown file in the canvas chat. Not yet verified against live providers, Gemini Nano audio, or recording in a real profile

## Tool calling — done

- Standard Prompt API shape: `LanguageModel.create({ tools: [{ name, description, inputSchema, execute }] })`. `execute` runs in the page; the extension sees declarations only (validated strictly: ≤ 32 tools, name pattern, description ≤ 4 KB, schema ≤ 64 KB)
- Host loop: generate → `tool-call` to the page → `tool-result` back (router scopes the target to the page's connection, like abort) → generate again; calls of one round run in parallel; up to `limits.maxToolRounds` rounds (Settings → Limits, default 8), with a countdown note to the model during the last three, then a final round without callable tools (Anthropic keeps the tool list with `tool_choice: none`). At the limit the extension's chats ask the user (`tool-limit` → Continue for N / Answer now → `tool-limit-reply`). Tool turns stay in the session history; quota trimming drops a call together with its results
- Native: Anthropic (`tool_use` / `tool_result`), OpenAI-compatible (`tool_calls`), Gemini (`functionCall` with thought signatures, `parametersJsonSchema`), wllama on GGUFs whose template handles tools, echo engine (tests). Prompted for every other engine: tool list in the system prompt, `<tool_call>` / bare-JSON replies parsed in `tools/prompted.ts`
- `localLLM.info()` reports `tools: "native" | "prompted"`; options shows the mode per model and engine
- Tests: protocol validation, parser and prompt rewriting, adapters with streamed tool calls, wrapper; E2E round trip, streaming, clone, thrown errors, abort during a tool, malformed tools. Not yet verified against live providers or real local models

## Playground: raw I/O and extension tools — done

- Raw view per reply (Project05 Dialogue pattern): every generation round's exact request (provider JSON body without headers, or engine call args), rendered prompt (Transformers.js), and response (text, reasoning, tool calls, usage, raw SSE events for cloud). Host emits `trace` responses only for the playground (`HostRequest.trace`, `deliversTo`); images/binary shrunk to placeholders (`offscreen/trace.ts`)
- Pending request preview (tree) and **Edit JSON** → Apply: the next Send starts a fresh session from the edited messages and tools (`ui/playground/payload.ts` validates)
- Tool registry in IndexedDB (`local-llm-tools`): Project05's browser tools (snapshot/click with refs, read_page, links, HTML, tabs, navigate, click, type (inputs and rich editors such as Quill, e.g. the Gemini prompt box: typed-text insertion, HTML through the editor's paste handling, replace/end/start), press_key (Enter, arrows, Space, Tab, combos; carries out typing, form submit, scrolling and focus moves itself since script-made key events have no default action), scroll, modify_element, execute_script, wait, fetch_url, download_file, console messages) and Tavily `web_search`, seeded disabled; user/custom tools with sandboxed code (`ui/tool-sandbox.html`, `api.callTool`); registry tools `list_tools`/`get_tool`/`create_tool`/`update_tool`/`delete_tool`. Tools panel: enable per tool or group (requests optional permissions), "Ask first" (on for acting/writing tools and all custom code), form or JSON Schema editor, code editor, reset/delete
- Replies rendered as Markdown and LaTeX (`ui/markdown.ts`, port of Project05's escape-first renderer + KaTeX 0.19 bundled with its CSS and woff2 fonts under `ui/katex/`); links http(s)/mailto only, images shown as links, `$5 and $10` stays text; plain-text toggle in Session options. Transcript pinning ignores scroll events caused by layout changes
- Tool results capped (3 000 chars local, 8 000 cloud); changing tools mid-chat continues in a new session with the transcript
- Tests: trace sanitizer/adapter tracing/error trace, registry seeding/validation/reset, registry tools, schema form round trip, payload validation; E2E raw view, edited request, custom tool in sandbox with Run/Deny, registry tool, browser tools on a test page. Not yet verified: web_search against Tavily, download/console tools, real models choosing these tools

## Model list and choice for pages — done (echo engine)

- `window.localLLM.models()` lists the models a site can run now: downloaded local builds this device can run (Nano also needs Chrome's model; the echo engine only when configured), and for each cloud provider in the site's allowed backends that is enabled, keyed and permitted, its curated models plus the configured id. Each entry has id, name, provider, engine, default flag, input/output types, context window, session quota, max output, reasoning, tool mode, price (USD/1M, `asOf`; local 0; null when unknown) and size. Built in the router (`background/models.ts`, pure), from the host's status (`nano` added) and the router's key/permission checks
- `LanguageModel.create({ model })`: the router accepts only ids from that site's list, builds a single backend (no fallback) and names the model in the consent dialog. `parsePageRequest` allows `options.model` (string ≤ 256, printable); the router strips it before the host
- Local runtime: `prepare` and `countTokens` load through the generation FIFO (`ensureQueued`), so a site loading another local model waits instead of unloading one mid-generation
- `@local-llm/web` `Found.models()`; the demo page shows the list
- Tests: list building (downloads, caps, pins, Nano, echo, cloud scope, unlisted ids, limits, ordering), id parsing, protocol, gate; E2E list + choice + unknown id + denied site. Not yet verified with real downloaded models or live providers

## Opt-in reasoning for pages — done (echo engine)

- `create({ reasoning: true })` (non-standard) makes the router deliver `reasoning` responses to that page session and its clones; `prompt()`/`promptStreaming()` take `onReasoning(text)`. The router strips the flag before the host and tracks session ids (`reasoningSessions`); `trace` stays playground-only. `parsePageResponse` now passes `reasoning` through the bridge
- First user: LearnWithLLM's Debug mode
- Tests: protocol field, `deliversTo`; E2E plain vs opted-in vs clone with the echo engine's `/think`. Not yet verified with real reasoning models

## Idle close of page connections — done (echo engine)

- Chrome stops the worker after 30s idle and the page's port then goes dead silently. The router now closes a page port after 25s with no message either way and nothing in flight (`IDLE_CLOSE_MS`, `idleCloseIn` in `limits.ts`), sending a `closed` notice first; the port's sessions are released. Every new page port gets a `connected` notice (`PortNotice`, `parsePortNotice`)
- The bridge fails the closed port's requests, posts `closed` to the page and reconnects on the next request; a new port without `connected` in 5s is given up as `unresponsive`. The stub fires `localllm:closed` with `detail.reason`
- First user: LearnWithLLM's status line
- Tests: `idleCloseIn`, `parsePortNotice`; E2E idle close + reconnect with a shortened period (`__test.setIdleCloseMs`)

## Web search for pages, Google fallback — done (stubbed provider)

- `background/search.ts` `runSearch`: Tavily when a key and permission exist, else (or on 401/403/429/432/433/5xx/network) the Google fallback; 400/422 are reported. The host's `webSearch` op now resolves to `TavilyOutcome` with the status instead of throwing
- `background/google-search.ts`: results page in a minimized, unfocused window, one search at a time, 15s load timeout, read with `collectGoogleResults` and cleaned by `normalizeGoogleResults` (`shared/search.ts`); verification/consent pages give `NetworkError`. Optional host permission `https://www.google.com/*`, granted in options → Tools
- Page API: `search` request kind; `localLLM.search()`, `localLLM.webSearchTool()`, `localLLM.capabilities`. Gate: model consent plus `SiteConfig.webSearch` (options → Sites, off by default); 10 searches/min per origin. The playground's `web_search` uses the same search. `@local-llm/web`: `found.search`, `webSearchTool(found)`
- First user: LearnWithLLM's web search toggle
- Tests: protocol, gate, `runSearch` provider choice, `tavilyFallback`, `normalizeGoogleResults`, web package; E2E with `__test.setSearchStub`. Not yet verified: real Google results page markup, real Tavily quota responses

## Image results for web search — done (stubbed provider)

- `includeImages` on `localLLM.search()` / `include_images` on every `web_search` tool (playground, `webSearchTool()`, `@local-llm/web`, LearnWithLLM). Response gets `images: [{ url, description?, sourceUrl?, thumbnail?, width?, height? }]`, capped at `maxResults`; absent unless asked
- Tavily: `include_images` + `include_image_descriptions` on the same request. Google fallback: after the web results, the same minimized tab loads the Images tab (`udm=2`); `collectGoogleImages` gathers `["url",h,w]` triples from inline script data, `/imgres` links and thumbnails; `normalizeGoogleImages` decodes, drops gstatic/google hosts as originals, pairs thumbnails, dedupes. If the Images tab fails, web results still return with `images: []` and a note
- `capabilities.imageSearch`; the `search` page request now requires `includeImages: boolean`
- Tests: `runSearch` image flag and Images-tab failure, `normalizeGoogleImages`, protocol, web package; E2E with images in the stub. Not yet verified: real Google Images markup, real Tavily image responses

## Chrome Web Store package

- `debugger` is not declared. Chrome drops it from `optional_permissions`, and a required debugger permission is outside the extension's purpose. Playground console tools install a page hook with `chrome.scripting` instead.
- `npm run pack` writes `release/local-llm-<version>.zip` (manifest at the archive root, WebLLM libraries required). Listing copy and the privacy-tab answers are in `docs/STORE.md`. The privacy policy is `docs/privacy.html`, copied into the extension as `ui/privacy.html` and linked from options.
- Still manual: a Chrome Web Store developer account, a public URL for the privacy policy (GitHub Pages from `/docs`), and submitting the zip in the dashboard.

## Ollama server URL — done

- Options → Cloud providers → Ollama: a server URL (`http://host:11434`, a bare host, or a pasted `/v1/chat/completions` URL) is stored as an OpenAI-compatible base (`…/v1`). Connect asks for that host and lists models from `/api/tags`. No API key. Sites stay local-only until Ollama is allowed for that site
- Inference reuses the OpenAI-compatible adapter (`POST {baseUrl}/chat/completions`)
- Tests: `normalizeOllamaBaseUrl`, `allProviders` includes `ollama` only when a URL is set. Not yet verified: a live Tailscale Ollama server

## Not started / v2

- Structured output (`responseConstraint`), embeddings
- `quotaoverflow` event dispatch (overflow currently evicts oldest turns silently)
- Ollama mDNS discovery (not started)
- Conformance suite run against native Chrome Prompt API in CI; lifecycle tests (worker killed mid-stream, extension update)

## Open questions from the plan

Still open: richer `window.localLLM` in v1, default model and ~1 GB first download, which providers ship enabled, new extension vs. mode of the existing agent extension. Current defaults: standard namespace plus `localLLM.info()`, Qwen2.5 0.5B default, all providers off until the user enables them, standalone extension.

## Images in the playground, and localLLM.fetchImage — done

- Playground: Markdown `![alt](url)` renders as `<img data-src>`; `ui/remote-image.ts` fetches the image (extension pages run with COEP `require-corp`, so plain remote `<img>` fails) and shows a `blob:` URL, cached per url and revoked on New chat. Failures become a link with an "Allow images" button (`<all_urls>`). Tool results with an `images` list (web_search with `include_images`) show a thumbnail grid (`runToolWithValue` keeps the value)
- Page API: `fetch-image` request / `localLLM.fetchImage(url)` → `{ url, type, blob }`. Same gate as search; only urls that origin's searches returned (`SearchedImages`, 300 per origin, cleared on revoke and lost on worker restart); raster types, 8 MB; 30/min per origin. Options → Tools "Images for sites" grants `<all_urls>`. `@local-llm/web`: `found.fetchImage`
- First user: LearnWithLLM stores fetched images on the topic (`whiteboard_add_image`)
- Tests: Markdown image markup, `checkImageResponse`, `SearchedImages`, protocol, gate; E2E Markdown image via blob URL and failed-image link, tool-card grid, `fetchImage` allowlist. Not yet verified: real image hosts with and without `<all_urls>`

## Workflow mode — done (echo engine)

- **Pages.** `ui/workflows.html` lists workflows: New, Open (each in its own tab), Duplicate, Export, Delete, Import. `ui/workflow.html?id=` is the canvas. Playground | Workflows mode tabs sit in both headers; the popup has an "Open workflows" button and options has a "Workflows →" link. The router accepts the `llm-playground` port from `ui/workflow.html` as well (`EXTENSION_UI_URLS`). The port client is now shared (`ui/llm-client.ts`).
- **Model.** `ui/workflow/model.ts` defines workflow → steps (flat, with `parentId` reserved for sub-steps) and edges. Components (`script | html | css | dataset | text`) are global or private to a step. Lookups walk the scope chain (private first, then global), and backends inherit (step → workflow default → the playground's choice). Limits: 1 MB per component, 200 per scope, 100 steps, 20 MB per workflow. Data is stored in IndexedDB `local-llm-workflows`, and a BroadcastChannel keeps open tabs in sync.
- **Canvas.** Pan by dragging or with the wheel; zoom with a pinch or Ctrl/⌘ + wheel. Steps can be dragged, and dragging a step's ● onto another sets run order (no loops). Double-click or "+ Step" adds a step. Each node has Run, Tab and App buttons.
- **Side panel.** Five tabs:
  - Chat: per scope, on that scope's backend.
  - Components: scope settings (name, default backend; or title, instruction, backend, entry script, start URL, close tabs), plus an editor with Make global and Make private.
  - Run: run step, run workflow, stop, live logs, output, and "Ask first" prompts.
  - App: sandboxed preview, with a full-size view.
  - Tools: the playground's Tools panel plus the Workflow group.
- **Workflow tools.** A new "workflow" group in the registry, enabled by default and offered only on the canvas (`declarations(…, { workflow: true })`, sorted first so the 32-tool cap never drops them): `workflow_get`, `step_create`, `step_update`, `step_open_tab`, `step_delete`, `component_list`, `component_read`, `component_write`, `component_delete`, `dataset_append`, `step_run`, `app_preview`.
- **Step runtime.** `ui/workflow/runtime.ts` opens the start URL in a new tab, then runs the entry script in the sandbox page. The tool sandbox protocol now carries generic `api` methods; `Sandbox.reset()` stops a run. Errors name the script and line: each script runs under a `//# sourceURL`, and the sandbox maps stack frames to `at <component> line L:C: <source line>` (libraries via `api.lib` and failed `api.*` calls included; syntax errors say `(in <component>)`). `step_run` returns that error, so a step's chat can run the step, read where it failed, fix it and run it again.
  - API: `api.input`, `api.step`, `api.llm`, `api.tool`, `api.tabs.open/use/current/list/close`, `api.data.get/set`, `api.read`, `api.lib`, `api.log`.
  - Browser tools default to the run's current tab (`RunOptions.defaultTabId`).
  - Scripts can't call workflow tools.
  - Limits: 10 min per step; one-shot sessions for `api.llm`.
- **Apps.** `ui/app-sandbox.html` is a new manifest sandbox page that shows the composed `index.html` in a srcdoc frame. `<link>` and `<script src>` that name components are inlined, private first. `window.workflowApi` offers `llm`, `data`, `read` and `log`.
- **Portable file.** `ui/workflow/portable.ts` writes `{ format: "agent-browser-toolkit/workflow", version: 1, summary (Markdown), requires: { backends, tools }, workflow }` with no ids, runs or keys. Import is strict: unknown fields, bad kinds, names and URLs, dangling edges and loops are refused. An imported workflow gets new ids and is `untrusted`, so its scripts don't run until the user clicks "Allow scripts".
- **Files.** Steps and the global scope hold binary files (images, audio, PDFs, anything) as well as components. The workflow record keeps only metadata (`FileMeta`: name, type, size); the bytes are Blobs in the `files` store of `local-llm-workflows` (DB version 2), keyed `<workflow id>:<file id>`. Limits are 25 MB a file, 200 a scope and 250 MB a workflow. Step scripts use `api.files.save/get/dataUrl/list/delete`; apps use `workflowApi.files.list/get/dataUrl/save`; the sandbox lets Blobs and bytes cross `postMessage`. The new **Data** tab uploads, previews images (thumbnails and a large view; other types show "preview coming later"), downloads, renames, moves between scopes and deletes, and shows datasets read-only. Chat tools: `file_list`, `file_info` (with image size) and `file_delete` (asks first); the model sees metadata, never bytes. Duplicating a workflow copies its files; deleting a workflow or a step deletes their bytes. Exports leave files out, and the summary names them. Audio, PDF and other previews come later.
- **Images to the LLM.** `api.llm({ prompt, images })` (and `workflowApi.llm` in apps) attaches up to 8 PNG/JPEG/WebP/GIF images to the prompt, or to user entries of `messages`. Each image is a file name (from the step's scope, then global), a `data:` URL, a Blob, bytes, or `{ mimeType, data }`; types are checked (by the Blob's type, else the first bytes) and sent as base64 over the extension-page connection, which already allows images. Backends that read text only refuse with `NotSupportedError`. The sandbox and app bridge now keep Blobs and bytes nested inside arguments.
- **Variables.** Small named JSON values (URLs, ids, counters, status, key inputs/outputs) kept in the workflow record, global or private to a step: `Variable { name, kind: persistent | dynamic, value, initial, description }`. Dynamic ones go back to `initial` when their step starts (step scope) or when Run workflow starts (global scope); persistent ones keep their value across runs. Limits: 64 KB a value, 100 a scope. Scripts use `api.vars.get/set/define/list/delete` (`set` on an unknown name creates a private dynamic variable) and apps `workflowApi.vars.get/set/list`; every set saves and logs `var name = value`. Chat tools `var_define`, `var_set`, `var_list`, `var_delete` (asks first) let the model create variables to monitor; `workflow_get` and the system prompt list them. The Data tab shows them first (edit, reset, make global/private, delete, add) with read-only run info (the step's last input, output, status and current tab; per-step status in the global scope), and canvas cards show up to three `name = value` lines. Run records now keep the step's input. Exports carry definitions (name, kind, initial, description) without values.
- **Saving.** The canvas saves after a 300 ms pause in edits but at most 1.5 s after the first unsaved one, and when the tab is hidden or closed. Before, a steady stream of edits (a busy step, the model's tool calls) could postpone saving indefinitely.
- **Auto-run mode.** A per-workflow switch on the Run tab ("Auto-run: don't ask before tools in this workflow", `Workflow.autoRun`, `autoRuns()` in `model.ts`). When it's on, tools the workflow's step scripts call through `api.tool` and the chat's `step_run` go ahead without the "Ask first" prompt. Other chat tools (`step_delete`, `file_delete`, …) still ask, and so does every other workflow and the playground. It has no effect while the workflow is `untrusted`, the switch is disabled until Allow scripts, and it's never exported (import refuses an `autoRun` field), so an imported workflow can't turn it on itself.
- **Step export and import.** The step's Components settings have **Export step**, which downloads `<title>.step.json` (`STEP_FORMAT = "agent-browser-toolkit/workflow-step"`, `exportStep` in `portable.ts`): the step's components, private variable definitions and settings, plus the source workflow's global components and variables (its scripts may use them), a summary and `requires`. Like workflow files, it never carries keys, settings, file bytes, variable values, run records or `autoRun`. The canvas header's **Import step…** (`importStep` + `insertImportedStep` in `model.ts`) adds the step after the last one, with a fresh id and no edge. Globals and global variables are added only where the name is free; existing ones are kept and listed in the message. The whole workflow becomes `untrusted` again, so Run and auto-run stay off until Allow scripts. Each importer refuses the other format with a pointer to the right button.
- **Tests.** Unit tests cover the model, the file round trip and strictness, the workflow tools against a fake host, `composeApp` and `llmInput`. E2E (`e2e/workflow.spec.ts`) covers: create from the list into a new tab; chat writes a global CSS component; a hand-written step script calls `api.llm` and `api.data.set`; Run workflow passes `api.input`; the app renders with global CSS and `workflowApi.llm`; export, import and Allow scripts; `startUrl` plus `read_page` on the step's tab; the list page can't open the LLM port; the chat keeps answering across tool calls, a tools change and scope switches; `step_run` errors carry the script line; files; images to `api.llm`; and variables (chat definitions, dynamic resets per scope, live Data tab and cards, editing, an app reading one). `PW_CHROMIUM` can point the e2e fixture at a local Chromium build.
- **Not yet verified.** A real cloud backend driving a long build (at the tool-round limit, default 8 per turn, the chat asks whether to continue); remote images inside apps (COEP `require-corp` applies to the sandbox frame); manual drag and zoom feel in a live browser.

## Provider model lists — done (unit-tested; not run against the live provider APIs)

- `shared/provider-models.ts` requests and parses each built-in provider's model list: Anthropic `GET /v1/models` (paged by `after_id`), Gemini `GET /v1beta/models` (paged by `pageToken`; only `generateContent` models), and the OpenAI format for OpenAI, xAI, DeepSeek and OpenRouter. Embedding, speech, image, moderation and realtime ids are dropped. OpenRouter's listing also supplies names, context, modalities, prices and tool/reasoning support; Anthropic and Gemini supply token limits where they report them
- The offscreen host makes the call (`listModels` admin op) and the router adds the key. `background/model-refresh.ts` stores the result in `chrome.storage.local` `providerModels`; a failed fetch keeps the last good list and records its error. It runs on `onInstalled` and `onStartup` for built-in providers that have a key, when the key store is unlocked, so a local-only setup never opens the host for this
- The curated list stays authoritative. Fetched models are appended (`mergedCloudModels`); a curated model missing from the provider's list is marked "not in provider's list" but kept. `localLLM.models()` and `create({ model })` include fetched models, and the router passes a fetched model's limits to `CloudBackend` (`BackendSpec.info`)
- Options → Backends → Cloud: "Refresh model lists" button with a per-provider result; the model picker has a "More from the provider's list" group; each provider's model table shows when its list was fetched or why it failed. Saving a key, or enabling a provider that has one, refreshes that provider
- Not yet: usage-log cost for fetched models (it uses curated prices only); a real check of each provider's response against the parsers

## Shared chat UI and live streaming — done (unit + e2e tested; not yet tried against a live cloud provider)

Plan: `docs/2026-12-07-0252-shared-chat-streaming.md`.

- **One chat component.** `src/ui/chat/` holds what the playground and the workflow canvas chat used to build separately:
  - `log.ts` (`ChatLog`): bubbles, notices, and keeping the view pinned to the newest reply;
  - `composer.ts` (`Composer`): Enter sends, Send turns into Stop;
  - `tool-card.ts`: tool cards with an "Ask first" prompt and a thumbnail grid for image results;
  - `reply.ts` (`streamReply`): one streamed assistant turn.
  
  The workflow chat now also gets a thinking box, the per-reply Raw view, tool-result images and "Context N / quota" tokens. The playground gets the dead-connection watchdog that only the workflow chat had.
- **Streaming UI.** A reply shows its output in the order the model produces it:
  - reasoning, in a box that stays open while it streams and collapses to "Thought" once the answer starts;
  - answer text, with a caret at the end, also inside rendered Markdown;
  - tool calls while they are being written, then their results.
  
  A status row with animated dots says what is happening: loading model %, waiting (with seconds after 10 s), thinking, writing, writing a call to X, running X.
- **`tool-input` event.** `GenerateOptions.onToolInput(index, name, delta)` reports a tool call's arguments as the model writes them:
  - prompted backends: `ToolCallParser`;
  - OpenAI-compatible and wllama: `ToolCallAccumulator`;
  - Anthropic: `input_json_delta`;
  - Gemini: whole calls, so one report per call;
  - echo engine: `/tool` streams its arguments in pieces.
  
  The host sends these as `{ kind: "tool-input", round, index, name, text }` and counts them as output for the stall timer, so a long native tool call no longer looks like a silent model. Like `trace`, `deliversTo` sends this event only to extension UI ports, never to web pages. In the UI, a draft card fills in from these events and becomes the call's card when the `tool-call` event arrives; drafts that never became calls are removed.
- **Tests.**
  - Unit: parser deltas (tag and bare JSON), OpenAI and Anthropic adapter callbacks, `deliversTo("tool-input")`.
  - E2E: the playground status row through Stop; the canvas chat's thinking box, Raw toggle, context usage, and a draft card that streams and turns into the finished card.

## Workflow chat Context panel — done (unit + e2e tested)

Plan: `docs/2026-12-07-0855-workflow-chat-context-view.md`.

- **What the model sees.** A **Context** button in the canvas chat's composer opens a read-only panel (`ui/workflow/context.ts`) for the selected scope:
  - the system prompt the open session was created with (or, before the first message, the one the next message sends), with its size in characters and approximate tokens;
  - the tool declarations sent, one line each (opened: description and input schema). The workflow chat and the playground offer every enabled tool: the 32-tool cap (`MAX_TOOLS`) applies only to web pages' `create({ tools })`; `parsePageRequest(…, { ui: true })` lifts it for the extension's own pages;
  - the last generation round's exact request from the engine trace, including the rendered prompt where a local engine writes the tool instructions into it.
- **Outdated prompt.** The system prompt holds a snapshot of the workflow, taken when the session starts. When the workflow has changed since, the panel says so, shows the current prompt beside it, and offers **Refresh context**, which closes the session so the next message starts one with the current prompt and replays the conversation. A backend or tools change already starts a new session on the next message, and the panel says that instead.
- The panel starts at 45% of the window height and resizes by dragging its bottom edge (up to 90%).
- `streamReply` takes an optional `onTrace`; the workflow chat records each session's system prompt, tools, backend and replayed history (`ChatState.sent`). No protocol or router changes.
- **Tests.** E2E: before the first message, after a reply (status and last request), a `step_create` from the chat marking the prompt outdated, Refresh context, and the next session replaying 4 earlier messages.

## Workflow side panel width — done (e2e tested)

- Drag the panel's left edge to resize it (320 px minimum, 160 px of canvas kept); double-click the edge to reset to the default (about a third of the window). The width is remembered in this browser (`localStorage` `workflow.panelWidth`).
- **Full width** in the panel header hides the canvas and gives the panel the whole window; **Show canvas** brings it back at the previous width. Remembered as `workflow.panelWide`. Dragging the edge leaves full width. The App tab's own "Full size" overlay is unchanged.
- Below 900 px the panel stacks under the canvas as before, without the drag handle.
- E2E: drag, full width and back, the width kept across a reload, double-click reset.

## Module bank — done (unit + e2e tested)

Plan: `docs/2026-12-08-0853-module-bank-backend.md`.

- **Bank.** JavaScript libraries kept in IndexedDB `local-llm-modules` (`shared/module-store.ts`: a `modules` store with metadata and tools, and a `code` store with the files' code, so listing stays cheap for the router). They come from https URLs (CORS, no cookies), uploaded `.js` files, or presets (`shared/module-presets.ts`: three.js r159, PDF.js 3.11.174, pdf-lib 1.17.1, Chart.js 4.4.1, pinned jsDelivr builds). Only classic/UMD scripts are accepted: `looksLikeEsm` refuses ES modules, and HTML responses are refused too. Limits: 10 MB a module, 100 MB in all.
- **Three ways to use a module** (`shared/modules.ts`):
  - as a library: a workflow's apps get it preloaded as a global (`composeApp(wf, scope, modules)`), and step scripts load it with `api.module(name)`;
  - task tools: curated tools per module (`pdf_extract_text`, `pdf_info`, `pdf_merge`, `pdf_add_text`, `chart_render_png`), editable and testable in Settings → Tools → Modules;
  - the code tool `<name>_run { code, input }`: model-written code against the library. It is off unless turned on per module, and websites need a separate grant for it.
  
  All of them run in `ui/tool-sandbox.html`. Libraries are evaluated once per frame with indirect eval, so UMD builds set their globals. PDF.js loads its worker file first, which makes it use its main-thread fake worker, since the sandbox can't start blob workers. A returned canvas, ImageBitmap or Blob comes back as a data: URL. `Sandbox` moved to `shared/sandbox.ts` and sends each library's code to a frame only once.
- **Websites.**
  - `localLLM.moduleTools()` returns `ToolOption[]` for `create({ tools })`, and `localLLM.callModuleTool(name, args)` calls one directly. Both are mirrored in `@local-llm/web`, and `capabilities.moduleTools` is set.
  - The protocol has two new kinds: `module-tools`, and `module-call { tool, args }` (strict fields, args ≤ 8 MB).
  - The router looks the tool up in the bank itself; a page never sends code. `gate()` denies a call unless `site.modules` grants the tool's module, and the code tool also needs `code: true`. Model consent still applies, calls are limited to 30 a minute per origin, and results to 1 MB.
  - The offscreen host runs each origin's tools in its own sandbox iframe (`offscreen/module-tools.ts`). A sandbox is dropped after 2 idle minutes, on a timeout and on revoke, and the host sends keepalives while tools run.
  - Grants are set in Settings → Tools → Modules (per module and site: Off, Tools, or Tools + code tool) and in Settings → Sites.
- **Workflows.**
  - `Workflow.modules` holds references (`{ name, version, urls }`). Exports carry these references but never code; imports validate them (https only); the summary lists them.
  - The canvas has a **Modules** tab with active checkboxes, preset downloads, and Download for modules an imported workflow needs.
  - Active modules' tools go to the canvas chat (after the workflow tools, within the 32-tool cap) and to `api.tool()` in step scripts, run in a sandbox on the canvas page.
  - New workflow tools: `module_list`, `module_activate`, `module_deactivate`, plus `module_add` and `module_tool_write`, which ask first.
  - The system prompt lists active modules with their usage notes, and tells apps to use the preloaded globals instead of `<script src="https://…">`.
- **Settings → Tools** has two tabs: **Built-in tools** (web search key, Google fallback, image access) and **Modules** (`ui/module-bank-view.ts`; `options.html#modules` opens it, and the canvas Modules tab links there): add (presets, URLs, upload), details, files with sha256, a tool editor with a sandbox **Test** run, the code tool switch, site access, and Remove (two clicks; it names the workflows and sites that use the module, and removes their site grants).
- **Tests.**
  - Unit (`test/modules.test.ts`): ESM and HTML detection; validation (names, sizes, tool names unique across the bank, the reserved `<name>_run`); presets are valid; tool declarations and code-tool gating; the generated sandbox script actually runs; library keys; site grants; `gate()` for `module-call`; strict `module-*` requests; the split store; the workflow ref export/import round trip; `composeApp` injection order and escaping; the workflow module tools.
  - E2E (`e2e/modules.spec.ts`, local UMD fixture, no network): ESM upload refused; upload, then add a tool and test it in Settings → Tools → Modules; a site denied until granted, then direct call, tool loop, code tool with a PNG result, no extension APIs, and another origin refused; a workflow that activates the module through the chat, calls its tool, runs a step with `api.module` and `api.tool`, previews an app with the global, and exports a code-free reference.
- **Not done.** Step files (`.step.json`) don't carry module references. ES-module libraries would need a bundling step.

## Workflow apps in their own tab — done (e2e tested)

- `ui/app.html?id=<workflow>&scope=<global | step id>` (`ui/app-tab.ts`) shows the app visible from that scope full-window, with active modules preloaded, in the same sandbox page as the canvas preview. The page serves the app's `workflowApi` itself through a `Runtime`: LLM, datasets, variables, files, read and log. It saves what the app changes, and its reads follow edits made on the canvas. **Reload** re-renders after the app's components change.
- It won't run an imported workflow whose scripts aren't allowed yet.
- Opened from the App tab's **Open in new tab** button, or by the model with the new workflow tool `app_open_tab { scope }`. Both save pending canvas edits first. Each step with its own `index.html` gets its own app tab.
- The router accepts the `llm-playground` port from `ui/app.html` too (`EXTENSION_UI_URLS`).
- E2E: a step app opened from the button calls the LLM and saves a dataset the canvas shows; the global app opened by `app_open_tab`.

## Request diagnostics, live-backend tests, dead-port fix — done (e2e tested)

Workflow chat replies sometimes hang with Ollama and Claude alike, so the fault is likely in the shared path (chat page → router → offscreen host), not in an adapter.

- **Request log** (`shared/diag.ts`): page (`ui/llm-client.ts`), service worker (`background/diag-log.ts`, router, host-link) and offscreen host each keep an in-memory, bounded log of request ids, message kinds, backends, timings and error names. It holds no prompt, reply or tool text and no keys, and is never persisted. Stream messages are counted; only the first of each kind is logged. It flags the hops where a reply can be lost: the host posting with no worker port, the router getting a host reply nobody waits for, an unmatched tool result, a UI port closing with requests in flight.
- **Workflow chat → Diagnostics** copies the merged timeline, plus each context's state (in-flight requests and their age, tool waiters, sessions), to the clipboard. `__llmDiagnostics()` returns the same from the canvas console. The router serves it with the `diagnostics` UI message and the host with the `diagnostics` admin op (3 s timeout; it never creates the host).
- **`npm run test:live`** (`e2e/live.spec.ts`, `playwright.live.config.ts`, build `--live` → `dist-live/`: test hooks, the real stall timeouts, `api.anthropic.com`). It drives the workflow chat on real backends: Ollama when it is reachable, and Claude when `ANTHROPIC_API_KEY` is set. Turns cycle through a plain answer, a read tool, a write tool and a follow-up, with one idle pause past Chrome's 30 s worker timeout. Tool prompts are approved automatically. Errors and hangs save the diagnostics to `test-results/live/`. Ollama must accept extension origins (`OLLAMA_ORIGINS='*'`); `LIVE_OLLAMA_URL` points at another server. The normal `test:e2e` run skips it.
- **Cause found and fixed.** A user's diagnostics showed Chrome stopping the idle worker 30 s after the canvas's last message without disconnecting the canvas's port. The next `create` went down the dead port, no worker got it, and the chat waited forever (its watchdog covers only the prompt, after 6 min). This hit every backend.
  - The router answers `{ type: "ping" }` on `llm-playground` ports with `{ kind: "pong" }`.
  - `LlmClient` sends every request through an ordered queue that pings a port quiet for 20 s first. With no pong within 3 s, it closes the port, fails the requests already sent on it, forgets sessions and sends on a new port. `streamReply` runs that check before it gets the session.
  - A heartbeat ping every 20 s keeps the worker up while a request runs and for 10 min after the last one. It also catches a port that dies mid-request. After 10 idle minutes it closes the port, so the router releases the sessions and the chat recreates them from its transcript.
  - E2E: `the chat recovers from a dead port that never reported a disconnect` (test hook `deafenUiPorts`).
- **Provider stalls.** The next report showed the plumbing intact, and a Gemini round with 10.6k tokens and 32 tools that sent nothing for 180 s. `CloudBackend` now fetches through `watchedFetch`:
  - `onWire` logs each stage with its timing: request sent, response status, first bytes, stream ended with chunk and byte counts.
  - `onActivity` resets the stall timer on any bytes, including thinking parts the Gemini adapter drops, so a long silent think isn't cut off.
  - A stalled cloud round now names the stage it stopped at (no response, response but no body, stream stopped) instead of "the conversation may be too long". Unit: `test/watched-fetch.test.ts`.
- **Chat sessions evicted.** The third report showed `Unknown or destroyed session` right after a step's `api.llm`, or another one-off session, was created. Two causes: the per-site cap (default 2) also applied to the extension's own pages, which all share one origin; and the cap evicted the *oldest* session, which was the chat's own (at 08:35 one was evicted mid-reply). Fixes:
  - The router gives extension UI requests a cap of at least 64 (`UI_MAX_SESSIONS`).
  - The host's `makeRoom` evicts the least recently used idle session (`Session.lastUsed`). It never evicts one that is answering; it refuses with `QuotaExceededError` instead. Each eviction is logged.
  - `streamReply` takes `resetSession`. When a prompt fails with `Unknown or destroyed session` before anything ran, it recreates the session from the transcript and sends once more; the playground and workflow chat pass it.
  - E2E: `the chat starts its session again when the host no longer has it`.
- **Known unrelated e2e failures** (already present before this work): `per-origin concurrent session limit` expects `QuotaExceededError`, but the host now evicts the oldest session; the canvas test still expects `Context … tokens`, but the meter now reads `Context … used · … left`.


## App steps: a step's web app is how it talks with the user — done (unit + e2e tested)

Plan: `docs/2026-12-09-0031-app-steps.md`. A step script runs to the end in a hidden sandbox and can't ask the user anything. Now a step with its **own** (private) `index.html` is an **app step**. Running it opens the start URL and runs the entry script (both optional), then shows the app and waits. The app does the step's work with the user and ends the step. There is no built-in form: the canvas chat LLM writes whatever UI the step needs, and talks with the user through `workflowApi.llm` from the app.

- **`workflowApi.step`** (`workflow/app.ts` shim):
  - `current()` → `{ id, title, input }` while it runs as its step (input: the entry script's return value, else the step's input), null in a preview.
  - `done(output)` → ok, with that output feeding the next steps; `fail(message)` → error.
  - `resize("panel" | "full" | "tab")`.
- **Step methods during a run.** While it runs as its step, the app also gets `tool`, `tabs.*`, `vars.define/delete` and `files.delete` (`Runtime.handler({ appStep })`). Tools still go through the "Ask first" prompt, and workflow tools stay denied. A preview refuses these methods.
- **No timeout.** App steps wait for the user. **Cancel step** (panel or tab) → `stopped`; Stop → `stopped`. The canvas node shows "waiting for you…" and an `app` badge.
- **Where it shows.** `Step.appSize` sets where the app opens: side panel (default), the whole workflow page (`wf-app-full`: the panel's header, tabs and status are hidden, and only the run bar and the app cover the page), or its own tab (`ui/app.html?…&run=<token>`). It can be set in the step settings, by `step_update appSize`, and in exports. The app can move itself with `resize`.
- **Own tab.** The canvas still owns the run: the tab forwards workflowApi calls and done/fail/resize over the `workflow-run:<id>` BroadcastChannel (`workflow/step-channel.ts`: `runAppStep`, `TabSurface`). The canvas closes the tab when the step ends. Closing the tab mid-run brings the app back to the panel, where it starts over.
- **Logs.** They record "app started" and "app finished", never what the user typed. The system prompt tells the model to keep passwords inside the app (e.g. `workflowApi.tool("type_text", …)`) rather than in `done()`, since the output is saved as the step's last result.
- **Entry scripts.** A script that the step's own html loads with `<script src>` no longer becomes the step's entry (`syncEntry`).
- **Layout fix.** The panel body is pinned to the panel's stretching grid row (`grid-row: 4`). When the status note was empty and hidden, the body fell into an `auto` row, and the app frame stayed at its 320 px minimum.
- **App tab no longer reloads.** The side panel keeps the App section attached (hidden on other tabs): detaching it reloaded the iframe and lost the app's state. It also re-sends the app when the sandbox page reports it is ready.
- **Behaviour change.** Existing steps with a private `index.html` now wait for their app when run, and the app must call `workflowApi.step.done()`.
- Unit: `isAppStep`, `syncEntry`, `appSize` export/import, `runAppStep` surface moves, cancel, Stop and the tab fallback. E2E: a form app step feeding the next step (no password in the log, step methods refused in a preview); fail, cancel, Stop, moving to a tab, `appSize: "tab"` and closing the tab.

## Workflow tests: `run_tests` lets the workflow LLM test apps, step scripts and modules — done (unit + e2e tested)

Plan: `docs/2026-12-10-0022-workflow-tests.md`. Before this, the canvas LLM could only `step_run` a step for real (spending tokens and writing data), and `app_preview` said `ok` or gave the first error message with no location. Now it writes tests next to its code and runs them. Each failure comes back with the component, line and source line, so the LLM can fix the right line.

- **Test files.** Tests are script components named `*.test.js` (`isTestName`), in a step or in global. `syncEntry` never makes one the step's entry, and `composeApp` never inlines one. They are exported like any component. A file calls `test(name, async (t) => …)` and `describe`, and checks with `expect(v).toBe/toEqual/toContain/toMatch/…/toThrow`, each with `.not`.
- **`t` helper** (`workflow/test-harness.ts`, a sandbox library in `ui/tool-sandbox.html`):
  - Apps: `t.app()` renders an app off-screen; `click`, `type`, `select`, `check`, `press`, `waitFor`, `text`, `value`, `attr`, `count`, `exists`, `visible`, `outline`, `html` and `evaluate` drive and read it, served by the test agent (`workflow/test-agent.ts`) inside the app. `t.done()` returns an app step's `step.done` output.
  - Step scripts: `t.step({ input })` runs a step script.
  - Modules: `t.module` and `t.tool`.
- **Fake calls by default** (`workflow/test-api.ts` `TestSession`):
  - Reads see the real workflow. Writes (datasets, variables, files) go to an overlay that is thrown away after each test; `t.writes.*` shows it.
  - `api.llm` answers from `t.mock.llm([...] | { match: reply })`; with no mock left it fails and says how to add one.
  - Tools answer from `t.mock.tool`. Module tools run for real, since they have no side effects. Tabs are blocked.
  - `t.real("llm" | "tool" | "tabs" | "writes")` asks the user once per run in the Run tab; auto-run skips the prompt.
- **Runner** (`workflow/testing.ts`): one test file per sandbox run, a 30 s timeout per test (`t.timeout`) and 5 min per run. An uncaught app error fails the test unless `t.allowErrors()` is called. Tests are refused while the workflow is untrusted. The report is shortened to fit the model's context.
- **Tool and UI.** The `run_tests` tool (group `workflow`, no prompt) takes `scope`, `file`, `name` (a filter) and `code` (one-off inline tests). The Run tab gains a Tests card with a **Run tests** button and the last report. The system prompt documents the whole API.
- **Error locations everywhere** (`shared/stack.ts`, shared with `tool-sandbox.ts`):
  - `composeApp` tags every inlined script, and inline `<script>`s written in `index.html`, with `//# sourceURL=component/<name>`. It returns `sources`. Chrome numbers lines from the script's own start.
  - The shim reports errors with their stack, file and line; failed `workflowApi` calls carry the app's call site; `console.error/warn` reach the test log.
  - `locateAppError` maps all of these. `app_preview`, the App tab and the app's own tab now show every load error as `TypeError: … at app.js line 7:11: <source line>`.
- Unit: `test/workflow-tests.test.ts` (stack mapping, app sources, test file collection, the fake api, the harness run against a fake api). E2E: `e2e/workflow-tests.spec.ts` (an app test with fake writes, an assertion line, an app error line, a selector miss, a missing mock, `app_preview` locations, step tests, `t.real` asking first, the Run tab report) and an inline module test in `e2e/modules.spec.ts`.

## Workflow blocks: steps and apps unified, live blocks, Development and Work mode — done (unit + e2e tested)

Plan: `docs/2026-12-10-1156-workflow-blocks.md`. A step was either a step script (one-shot, tool sandbox, `api.*`) or an app (`index.html`, `workflowApi.*`, ended by `step.done`), and nothing could keep running. Now every step is a **block**: code with an optional UI, one `api`, and two lifecycles.

- **Blocks** (`model.ts`, schema 2):
  - A block runs its private `index.html` (a UI), else its private `main.js` (headless; the body of an async function). `blockEntry` decides this; the `entry` field and `appSize` are gone.
  - Each block has a `mode`:
    - `once` (default) runs in run order and ends with an output: `api.done(output)` or `main.js`'s return value.
    - `live` runs until stopped (listeners, clocks). Run workflow starts every live block first, then runs the once blocks.
  - Work-mode fields: `ui` (`card` | `custom`), `hideInWork` and `tile` (`cols` 1–3, `height`).
- **I/O variables.** Variables gain `io` (input/output), `type` (text, longtext, number, boolean, select with `options`, json, image) and type checks (`typeError`) in `defineVar`/`setVar`. Inputs are persistent by default. `var_define`, the Data tab form and exports carry them.
- **One `api`** (`block-doc.ts`): `composeBlock` builds the block's document with the shim, its inlined components, the active modules and source maps.
  - New since steps and apps: `api.in`/`api.out`, `api.vars.watch`/`api.data.watch` (call back now and on every change, return an unsubscribe), `api.done`/`api.fail`, `api.onStop`, `api.ui.resize`, `api.block`, `api.running`.
  - A `main.js` with a syntax error fails its block with the error.
- **Block runner** (`blocks.ts`):
  - Every running or previewed block gets its own `ui/app-sandbox.html` frame. Api calls are routed by `ev.source`, so a block acts only in its own scope.
  - `changed()` diffs variable values and dataset contents after every commit (and other tabs' changes) and posts `api-event`s to the blocks that see them.
  - `FrameLayer` keeps frames in one fixed layer and lays each over the App tab or a Work tile, so switching modes never reloads a running UI. A stopped frame leaves the screen at once.
  - `LlmGate`: in a live block, `api.llm` calls run one at a time, at most 30 a minute.
- **Runtime** (`runtime.ts`):
  - The step-script sandbox path, `step-channel.ts`, `app-tab.ts` and `ui/app.html` are gone; the router's `EXTENSION_UI_URLS` lost `ui/app.html`.
  - `runBlock`, `startLive`, `stopBlock`, `runAll` (live first) and `stop` (Stop all).
  - A once UI block waits for the user and reveals itself in the App tab.
- **Development / Work mode** (`page.ts`, `work-view.ts`, `work-card.ts`):
  - A header switch selects the mode, which is remembered per workflow (`?mode=work`). The list page has **Open in Work mode**.
  - Work mode hides the canvas and panel. It shows a grid of tiles: a generated I/O card (input fields typed by `type`, live outputs), or the block's own UI. The Workflow tile shows global I/O.
  - Run workflow and Stop all appear in the header. Untrusted workflows show an Allow scripts banner and start nothing. Tool prompts show as a modal.
  - The Data tab shows the same I/O card.
  - Canvas nodes show once/live and UI/code badges, Run / Start / Stop and View.
- **Tools and prompt.**
  - Renamed: `step_*` → `block_*` (`block_create`/`block_update` take `mode`, `ui`, `hideInWork`, `tileCols`, `tileHeight`), and `app_preview` → `block_preview`.
  - New: `block_stop`.
  - Removed: `app_open_tab`.
  - `var_define` takes `io`/`type`/`options`.
  - The system prompt documents the block api, with a live clock and a grammar checker as examples.
- **Tests infrastructure.** `t.app()`/`t.step()` → `t.block(name?, { input })`, plus `t.setInput`, `t.output` and `t.wait`; `t.done()` returns a once block's output.
- **Files.** Exports are version 2: `.workflow.json` and `.block.json`.
  - Version 1 workflow and step files are converted by `migrate`, which stored workflows also go through on read:
    - an entry script becomes `main.js` (a global entry is loaded with `api.lib`);
    - a step with both a script and an app is split into two connected blocks;
    - `workflowApi` calls are rewritten to `api`.
- Unit:
  - `test/workflow-model.test.ts`: `blockEntry`, mode/ui/tile round-trip, `typeError`, typed `defineVar`, `migrate` cases, and v1 workflow and step imports.
  - `test/workflow-blocks.test.ts`: `LlmGate` and the change-event diff.
  - The tool tests cover live blocks and typed `var_define`.
- E2E:
  - `e2e/workflow.spec.ts`:
    - UI blocks in the App tab, and their fail / Stop / done;
    - Work mode with a live clock card and a debounced grammar card, plus Stop all and Open in Work mode;
    - a live custom UI that keeps its document across Develop → Work → Develop;
    - an untrusted import that starts nothing;
    - a v1 file that imports and runs.
  - `e2e/workflow-tests.spec.ts`: a live block test with `t.setInput`/`t.output`.
- Known, not from this change: `e2e/extension.spec.ts` "per-origin concurrent session limit" also fails on the previous commit.

## Auto-run covers every tool — done (e2e tested)

With a workflow's auto-run on, its chat no longer asks before any tool. That includes the workflow tools that delete parts of it (`block_delete`, `component_delete`, `var_delete`, `file_delete`) or bring in code (`module_add`, `module_tool_write`); before, these still asked. With auto-run off, these tools ask as before. Untrusted (imported) workflows still ignore auto-run. The auto-run question, the Run tab's checkbox tooltip and CLAUDE.md say so. E2E: `e2e/workflow.spec.ts` "auto-run lets the chat's script tools run without asking" now also deletes a component without a prompt.

## Block run locations: canvas, side panel or a tab of its own; Work mode removed — done (unit + e2e tested)

Plan: `docs/2026-12-10-2313-block-locations.md`. A block runs in one of three locations, and a running block is in exactly one of them. Work mode is gone: the locations replace it.

- **Locations** (`model.ts`):
  - `Workflow.blockLocation` sets the default (the side panel when unset); `Block.location` overrides it. `blockLocation(wf, block)` resolves them.
  - `Block.uiSize` is the size of the UI area under the node on the canvas (`api.ui.resize({ width, height })` and a resize grip set it).
  - `hideInWork` and `tile` are gone. `migrate` drops them from stored workflows, and a tile's height becomes `uiSize.height`. Imports read and drop them.
- **Canvas** (`canvas.ts`, `FrameLayer`):
  - A block running on the canvas gets a UI area under its node. Its frame is laid over the area, scaled with the zoom and clipped to the canvas.
  - A card block whose location is the canvas shows its I/O card there before it runs, so inputs can be set first.
  - Nodes show where the block runs. **Run ▾** runs or moves it to another location; **Focus tab** brings a block's tab to the front.
- **Side panel** (`panel.ts`):
  - The App tab shows the block's frame, or its I/O card for card blocks.
  - For a block running elsewhere, it says where, with **Show here**, **Focus tab** and **Stop**. A running block has **To canvas** and **To its tab**.
  - Settings: "Runs in" per block, and "Run blocks in" for the workflow.
- **A block's own tab** (`block-view.ts`, `ui/workflow.html?id=…&block=…`):
  - `entry.ts` picks this view or the canvas page from the address.
  - The tab has its own Runtime, so the block keeps running when the workflow tab closes; closing its tab stops it.
  - It has Run/Stop, its frame or I/O card, logs, tool prompts as a modal, and **To canvas** / **To side panel** (it stops here and the workflow tab runs it; the workflow tab opens if it isn't open).
  - An untrusted workflow starts nothing there.
- **One location per running block** (`presence.ts`):
  - Running a block for real takes the Web Lock `wf-block:<workflow>:<block>` until its frame is gone.
  - On the `workflow-blocks` BroadcastChannel, pages say what they run (with a heartbeat; a closed or silent page drops out). They ask each other to run or stop a block, and a block's tab says when it is ready for the run it was opened for.
  - `Runtime.run` routes:
    - a block running elsewhere runs there again, unless a location is given: then it moves (stop, wait for the lock, start);
    - a block whose location is its own tab opens one;
    - otherwise it runs here.
  - Between canvas and panel a block only moves, with no reload. Run workflow waits for once blocks in tabs, and Stop all stops them too.
- **Merged saves** (`sync.ts`, `store.saveMerged`, `mergeWorkflow`, `adoptWorkflow`):
  - Pages saving the same workflow do a three-way merge per block, variable, component, file and run record. What a page changed since its last read wins; the rest keeps what others wrote. A block writing its outputs in its tab doesn't undo edits on the canvas.
  - Changes from other pages are merged in place, so unsaved edits stay.
- **Tools and prompt:**
  - `block_create` and `block_update` take `location`.
  - New `workflow_update` (name, description, `blockLocation`).
  - `block_run` takes `in` (a location for this run; it moves a running block).
  - `workflow_get` reports `location` and where each block runs now.
  - The system prompt explains the locations.
- **Removed:**
  - `work-view.ts`, the Develop/Work switch, `?mode=work` and "Open in Work mode".
  - `work-card.ts` was renamed `io-card.ts`.
- **Unit tests:**
  - `test/workflow-locations.test.ts`: `mergeWorkflow` cases, `adoptWorkflow`, the presence message parser and the owner registry.
  - `test/workflow-model.test.ts`: `blockLocation`, `clampUiSize`, the Work-field migration and the location round-trip.
  - `test/workflow-tools.test.ts`: `workflow_update`, `location` and `block_run in`.
- **E2E tests** (`e2e/workflow.spec.ts`):
  - canvas cards for a live clock and grammar block, with focus kept while typing and Stop all;
  - a live custom UI moving canvas → panel → canvas without reloading;
  - a once UI block in its own tab feeding a block during Run workflow;
  - a live block moved tab → canvas → tab, with exactly one copy running, and closing its tab ending it;
  - an untrusted import starting nothing at the block-tab address.

## Chrome side panel replaces the popup and the page tabs — done (e2e tested)

- The toolbar icon opens the Chrome side panel (`sidePanel` permission, `side_panel.default_path`, `setPanelBehavior({ openPanelOnActionClick: true })` on every worker start). `action.default_popup` is gone; `options_ui` stays for chrome://extensions.
- `ui/sidepanel.html` (`sidepanel.ts`): a nav over **Site**, **Playground**, **Workflows** and **Settings**. Each view is a frame of the page with `?panel=1`, made on first use and kept alive while hidden, so a chat or a running workflow survives switching views. **Open in tab ↗** opens the shown view's current address in a tab (a framed workflow then goes back to the list). The last view is kept for the panel's session.
- `ui/embed.ts`: `inPanel()`, `panelHref()`, `unpanelledUrl()`, `showPanelView()`. A framed page hides its mode tabs and Settings/Playground/Workflows links (`.in-panel`).
- Site view (`ui/site.html`, was the popup): follows the active tab of its window (`tabs.onActivated`/`onUpdated`) and re-renders in place instead of closing or reloading.
- Workflows in the panel open in the same frame, with **← Workflows** and **⤢ Open in window**: it stops the canvas's blocks, flushes the save, opens a screen-sized window on the workflow and sends the frame back to the list. Blocks running there start again in the window (their locks go with the panel page). An extension can't set the side panel's width.
- Router: the `llm-playground` port no longer needs `sender.tab` (side panel pages have none); it checks the extension origin and the `EXTENSION_UI_URLS` prefix, and uses tabId -1.
- E2E: `e2e/sidepanel.spec.ts` (views framed, playground chat from the frame and kept across view switches, workflow opened in the frame and moved to a window). The playground-port rejection test now uses `ui/site.html`.

## Skills — done (unit and e2e tested)

Plan: `docs/2026-12-16-2124-skills.md`.

- **Skill bank** (`shared/skills.ts` pure, `shared/skill-store.ts` IndexedDB `local-llm-skills`, BroadcastChannel `skills`). A skill has:
  - a name, a description and a Markdown body (SKILL.md without its frontmatter);
  - files: `.js` scripts and text references;
  - a `playground` switch.
  Limits: 64 KB body, 50 files, 256 KB per skill, 200 skills. A skill can't be renamed, because blocks refer to it by name.
- **Skills view** (`ui/skills.html`, a side panel tab between Workflows and Settings, or a tab of its own):
  - create, edit (Markdown preview), add, edit and remove files;
  - import a SKILL.md, a skill folder (binary files skipped) or a `.skill.json`;
  - export as `.skill.json` or SKILL.md;
  - delete, with an inline confirm that names the workflow blocks using the skill.
- **Tools** (group `skills`, on by default):
  - `skill_read` (no prompt) and `skill_run_script` (asks first; runs in `ui/tool-sandbox.html` with `args` and `api.callTool`) act only on the chat's active skills, and are offered only when the chat has some (`declarations({ skills })`);
  - `skill_create` and `skill_update` ask first.
  - Blocks' `api.tool()` can't call the skill tools.
- **Playground:** a Skills panel next to Tools, every skill on by default, with All on / All off and Edit skills. The skills that are on are listed (name and description) after the system prompt, and a change starts a new session with the conversation kept.
- **Workflow mode:**
  - `Block.skills` (names; none by default, merged per block); a canvas panel tab **Skills** where only the user ticks them.
  - A block's chat gets their list in its system prompt and the skill tools. The global chat has no skills.
  - A block's `api.llm()` calls get the skills' full text as a system message (`inlineSkills`, 32K cap).
  - Exports carry skill names only, and the summary lists them.
- **Tests:**
  - `test/skills.test.ts`: validation, SKILL.md round trip, folder import, index and inline cap, store, tools gating and refusal, block merge and export round trip.
  - `e2e/skills.spec.ts`: Skills view, playground list, `skill_read` and switching off, a block's Skills tab and Context, the side panel view.
- **Not yet verified:**
  - the `api.llm()` skill text end to end (the echo engine ignores the system prompt);
  - importing a real skill folder in Chrome.

## Page blocks: workflow blocks that run on web pages — done (unit + e2e tested)

- Plan: `docs/2026-12-16-2301-page-blocks.md`. A block with location `"page"` runs in a frame on the web pages its URL patterns match (`Block.page`: `matches` (Chrome match patterns, http/https; empty, the default, means every website: `effectiveMatches` gives `https://*/*` and `http://*/*`, written into the index, so the worker and overlay treat it like any patterns; switching it on asks for access to all sites, and the chat's dialog says "every website"; changing the patterns either way switches it off), `start` `"button"` (a launcher, default) or `"auto"`, `surface` geometry, `enabled`). Browser-wide: it starts on its pages whether or not a workflow page is open. Page blocks don't take part in Run workflow. The canvas Run / Start (and `block_run`) on a switched-on page block starts it on the open tab its patterns match that the user used last (the overlay's `page-overlay:start`, as the Site view's Start) and brings that tab forward; switched off, or no matching tab, it says what to do. Run in canvas / panel still works, without `api.page`
- Only the user switches a page block on (block settings → On web pages → **Active on pages**, which also asks for host access to those sites from the click). The workflow chat can ask with `page_block_activate`: the extension's own dialog (block title, patterns, the sites Chrome will ask about, the assistant's reason quoted) with **Allow and switch on** (requests the access from that click) / **Not now**; never skipped by auto-run; a decline stops repeat asks for a minute; the patterns must not have changed while the dialog was open. `block_create` / `block_update` set `pageMatches`, `pageStart`, `pageSurface`; new patterns from the tools switch the block off again. Exports carry the patterns, not the switch; imports stay `untrusted`
- Index: after every workflow save the pages write `chrome.storage.local.pageBlocks` (titles, patterns, surfaces; never code; untrusted workflows and switched-off blocks left out). `background/page-blocks.ts` registers `page-overlay.js` (isolated world, `document_idle`, top frame) for the patterns with a host permission, and injects it into tabs already open on newly covered pages
- Tokens: the overlay asks `page-blocks:query`; the worker matches the URL Chrome reports for the sender and returns a one-time token per block (`TokenBook`, in `storage.session`, 2 min, bound to the tab). `ui/page-block.html#<token>` redeems it (`page-blocks:redeem`, accepted only from that page, framed in the same tab) and then loads the workflow and runs the block with its own `Runtime` (like a block's own tab); its lock is per tab (`<block>@<tab>`), so a page block runs on several tabs at once
- Overlay (`src/page-overlay/overlay.ts`): a closed shadow root on `<html>` (re-attached if the site removes it) with launchers and *surfaces*: transparent, borderless iframes placed by geometry only (`place` fixed to the window, `anchor` next to an element and following it, `drag`, `z`, `hidden`); the block's own index.html draws everything. The extension's badge (drag, minimize, stop) stays on top. SPA navigations re-match (Navigation API, plus polling)
- `api.page` (block-doc shim → runtime handler → port to the overlay): `url`, `query` (refs like `@e3`; password values null), `text`, `html`, `table`, `selection`, `fill` / `fillForm` (native value setters + input/change events), `click`, `insert` / `update` / `remove` (sanitized HTML: tag and attribute allowlist, no scripts, `on*`, `javascript:`/`data:` URLs, forms or iframes), `css` (no `url()` / `@import`), `highlight`, `on` (click, input, change, submit, selection, mutation, navigate, pointer (the mouse's x/y in the window and the window's size only, nothing about what is under it, at most 10 a second); `preventDefault` only on what the block inserted), `surface.move` / `fit` / `hide` / `show`, `close`; `data-page-drag` elements drag the frame. Everything a block added is removed when it stops. Browser tools (`api.tool`) default to the page's tab
- Web-accessible: `ui/page-block.html` and `ui/app-sandbox.html` with `use_dynamic_url`; pages can't load or fetch their static URLs, so sites still can't detect the extension. Extension pages load the sandbox by its static URL (`appSandboxUrl`), a page block's frame by the dynamic one. No new permissions
- Side panel Site view lists the page blocks on the active tab with Start / Stop; canvas nodes show the patterns and on/off
- Force stop: the badge's ✕ stops the block and switches it off for every page (`page-blocks:off`: the worker checks the block matches the overlay's tab URL, clears `page.enabled` in the workflow and rewrites the index before answering), so reloads, other tabs and SPA URL changes don't start it again; its frames on other tabs stop when they see the change. Every Stop does the same: the Site view's Stop (Turn off when it isn't running), the workflow's Stop on a block running on pages (canvas, App tab, `block_stop`; run on the canvas or panel it just stops), and the canvas node's Turn off while it is on. e2e: ✕, then reload starts nothing; canvas Stop and Turn off empty the index
- Tests: `test/page-blocks.test.ts` (patterns and matching, permission origins, geometry and config checks, the index, exports, tokens, strict messages, frame-page check, sanitizer and CSS rules, the LLM's fields and the off-on-new-patterns rule); `e2e/page-blocks.spec.ts` (auto start, api.page read/insert/fillForm with sanitizing, the page sees neither frame nor shadow root, stop removes inserted nodes, launcher start, strict-CSP page, forged token, untrusted workflow, the settings switch writes and clears the index, canvas Start runs it on the matching tab or explains the switch). Workflow tests fake `api.page`: reads need `t.mock.page(op, result)`, changes and listeners do nothing
- Spike (before the build): an extension frame on an http page reads the extension's unpartitioned IndexedDB, shares BroadcastChannel and Web Locks with other extension pages, loads under `frame-src 'none'`, and reaches its tab with `chrome.tabs.connect`
- Deferred: extra surfaces per block (`api.page.surface.open(component, geometry)`, a second frame for another HTML component); buttons beside page elements are done with sanitized `insert` plus `api.page.on("click", selector)`. A sandbox test fixture DOM (`t.page(html)`) was replaced by `t.mock.page`. Not yet verified: the permission prompt in a real profile (the test build has localhost access already), a page block's tool prompts (`confirmModal`) in a small frame

## LLM roles: a model per call in a block — done (unit + e2e tested)

- Plan: `docs/2026-12-17-0109-llm-roles.md`.
- Backend ids: `local`, `local:<catalog id>`, `<provider>` (its model from settings) and now `<provider>:<model>`; `splitBackendId` (`shared/settings.ts`) splits on the first `:` (Ollama `llama3:8b`, OpenRouter `vendor/model`). The router's `backendSpec` uses a named model only when it is known (`isKnownModel` in `background/models.ts`: the configured one, curated, fetched, or an Ollama tag), else `DataError`. Sessions go to the host under the provider id, so monthly caps and the usage log still count them. Only the `llm-playground` port names a backend; the site path is unchanged.
- `backendOptions` (`ui/llm-client.ts`) lists each enabled provider's settings model (bare id) and then every model it offers, grouped by provider (`<optgroup>`): workflow default, block backend, roles, chat header and the playground picker.
- `Block.llms` / `Workflow.llms`: role → backend id (`model.ts`: `LLM_ROLE_NAME`, `default` reserved, 12 per scope, `checkLlmRoles`, `setLlmRoles`, `resolveLlm`, `visibleLlmRoles`; merged like other settings). `api.llm({ …, use: "role" })` resolves the role at call time (block, ancestors, workflow), so a change applies to the next call without a restart; an undefined role is an error. `api.llm.roles()` → `{ role: id }`, read-only. Test mocks record `use`.
- Picking: block / workflow settings (LLM roles), **LLMs ▾** popovers on canvas nodes, the App tab and a block's own tab (`ui/workflow/llm-roles.ts`), and the chat header's backend · model picker, which sets the scope's `chat` role. The chat's assistant: `llm_backends` (ids with labels), `llms` on `block_update` / `workflow_update` (ids must be set up here; `""` removes).
- Exports: `llms` on blocks and the workflow; `requires.backends` lists the exact ids; the summary lists each block's roles. A block file carries the workflow roles it inherits as its own.
- Tests: `test/llm-roles.test.ts` (ids, known models, resolution, chat fallback, validation, merge, `use`, file round trips, tools); `e2e/workflow.spec.ts` "LLM roles: …" (`llm_backends`, `block_update llms`, `use` and the missing-role error, the node popover remove/add, the chat header picker).
- Not yet verified: two real cloud models in one block (`npm run test:live` with keys); the I/O card has no picker of its own (the chrome around it has one); page-block surfaces have none (change roles on the canvas).

## Block errors reach the workflow chat — done (unit + e2e tested)

- Plan: `docs/2026-12-17-0150-block-errors-to-llm.md`.
- Every failed api call from a block frame logs `error: api.<method>: <message>` into the run's log, even when the block catches the rejection (`blocks.ts` `app-api`); `block-fail` / `api.fail()` and uncaught errors and console warnings now go to the run's own log too (`BlockRunner.start({ log })`), so `block_run`'s `logs` carry them (`earlierErrors` keeps error lines cut off with older logs).
- Tests: `TestSession.handler` logs failed calls the same way; mocked `api.llm` first runs `Runtime.checkLlm` (argument shape, image refs readable, and the block's backend reads images via `info`), so a test fails where the real call would, with no model call.
- `workflow_get`: `lastRun.errorLogs` (last 5 error lines) and `errorsNow` (errors a block running on this page reported).
- Tests: `test/workflow-tests.test.ts` (mocked llm with images on a text-only backend, logged failure); `e2e/workflow.spec.ts` block_run (caught `api.llm` failure and `api.fail` in logs); `e2e/workflow-tests.spec.ts` (unmocked llm in logs).
- Not yet verified: a real text-only backend (Ollama text model) rejecting images through `block_run` / `run_tests` (`npm run test:live`); the echo engine reads images.

## Import backend check: turn on the backends a workflow needs, or use defaults — done (unit + e2e tested)

- Plan: `docs/2026-12-17-0200-import-backend-check.md`.
- `shared/backend-status.ts` (pure): `backendStatus(id, facts)` (`ok`, `unknown-provider`, `off`, `no-permission`, `no-key`, `keystore-locked`, `unknown-model`, `local-missing`), the same checks and order as the router's `backendSpec`; `defaultFor` (missing model → bare provider when the provider runs, `local:<id>` → `local`, else the user's default); `statusText`; `isKnownModel` moved here (re-exported from `background/models.ts`).
- `model.ts`: `backendUses` (every place an id is written, optionally only some blocks), `replaceBackend` (backend fields inherit, roles get the fallback id), `Workflow.backendsReviewed` (merged, never exported).
- `ui/workflow/backend-check.ts`: the dialog. Each row shows the id, where it is used, and its status, with Turn on <provider> (`chrome.permissions.request` from the click, then `saveSettings` enabled), an API key field (`setKey`), Open Settings (custom provider, Ollama, local download, locked key store), and Use <default>. It re-checks on storage and permission changes, so rows turn ✓ Ready. Use defaults for the rest / Close mark the workflow reviewed.
- Where: importing on the list page now opens the workflow; on load the dialog opens if backends are missing and the workflow isn't reviewed, else the header banner ("⚠ N LLM backends … aren't ready · Review") opens it; block import checks the new blocks only; a block's own tab shows a note linking to the workflow tab.
- Tests: `test/backend-status.test.ts`; `e2e/workflow.spec.ts` "importing a workflow that needs other backends …" (dialog contents, Use defaults rewrite, run, reviewed on reload, block import + Close + banner). The three list-page import tests now take the page the import opens.
- Not yet verified: Turn on and Save key against a real provider (Chrome's permission prompt can't be driven in Playwright).


## Google Drive workflow library — done (unit + e2e tested against a fake Drive)

- Plan: `docs/2026-12-18-0006-drive-workflow-library.md`.
- **Workflows → Drive** tab (`ui/drive.html`, `ui/drive.ts`; `workflowsTabs` in `modes.ts` switches between the list and Drive, in the side panel and in a tab; the panel's nav has no Drive button): Connect / Disconnect (revokes the token); **Host repos**: add by folder link (asks for `drive.readonly`), list `.workflow.json` files in the folder and subfolders (3 deep, 500 files), summary, Import (untrusted, opens it), Drive ↗, Remove; **Host your own repo**: create a folder here (`drive.file`), Publish/update workflows to it, Share in Drive ↗; **My Drive**: link the private folder ("Local LLM Workflows", found again by its appProperties mark on another computer), Upload, Pull / Update local copy, Move to trash (two clicks).
- Upload updates the linked file, or asks (Overwrite / Keep both / Cancel) when it changed in Drive since this browser last pushed or pulled it (md5). A pull of the unchanged version only opens it; anything else comes in `untrusted`. Update local copy keeps the workflow's id and global files; block files go (exports carry none).
- Built-in host repos: `drive.config.json` `hosts` (now the "Shared workflows" folder) is listed in every install, marked "built in", not removable; until the user grants `drive.readonly` its card shows **Allow reading**. Test builds list none.
- Workflows list: a tag on each card, **Mine** (made here), **Mine · in your Drive** (uploaded to the private folder) or **From <repo> · by <owner>** (pulled from a host repo); **Refresh** on linked workflows pulls a newer Drive version (`library.refresh`); **Upload to Drive** on workflows that aren't from a host repo. Duplicates drop the link.
- Edits on both sides: each pull and upload stores a fingerprint of the workflow's content (`localHash`, SHA-256 of `portable.contentKey`: the exported workflow without its canvas view). A pull (Refresh, or the Drive tab's Update local copy) of a changed file into a copy edited here asks: **Replace my edits** (same workflow takes the Drive version), **Keep both** (the edited copy stays, unlinked, as "… (my edits)"; the Drive version comes in as the linked workflow) or Cancel. Changed only in Drive: updated without asking. Changed only here: "up to date (you have changes here that aren't in Drive)". Links from before fingerprints count as edited.
- Manifest: `identity` optional permission; `oauth2` written by `build.mjs` from `drive.config.json` (empty client ids → no `oauth2`, and the Drive view says Drive isn't set up). `pack.mjs` builds with `--store` (no dev `"key"`) and refuses a config with anything but client ids and the dev key.
- Privacy: `PRIVACY.md` and `docs/privacy.html` describe Drive and the Google API Services User Data Policy statement.
- Tests: `test/drive.test.ts` (links, queries, multipart, responses, errors, state, repo walk, exports never carry the link, the client's 401 retry, paging, multipart create, no-client refusal); `e2e/drive.spec.ts` (fake Drive: connect, no-access folder, host listing and summary, untrusted import, private link, upload, conflict and Keep both, pull, trash, disconnect; the Workflows list's Upload to Drive and the side panel's Drive view).
- The dev build has no `"key"`: its id stays path-derived (`gnlggjoe…` for this checkout) so existing data stays. A key would change the id and leave the old install's workflows behind.
- Not yet verified: real Google sign-in and Drive calls (needs the OAuth client ids in `drive.config.json`, the dev `"key"`, and test users on the consent screen); a host repo on a shared drive; Google's verification for `drive.readonly` before a public release.

## Apps mode, Phase 1: release zip and first-run welcome page — done (unit + e2e tested)

- Plan: `docs/2026-12-18-0809-apps-mode-easy-install.md` (Phases 2–4 not started: Add-a-workflow box with links, install review screen, My apps home and Developer mode, public gallery).
- Release: `scripts/pack.mjs --unpacked` (`npm run pack:unpacked`) packs the dev build as `release/chrome-llm-platform-<version>-unpacked.zip`; the store zip is unchanged. `.github/workflows/release.yml` runs on `v*` tags: checks the tag matches the manifest version, typecheck, unit tests, `fetch:webllm-libs`, both packs, and `gh release create` with both zips and Load-unpacked steps in the notes. README has an "Install from a release" section.
- Welcome page `ui/welcome.html` (`src/ui/welcome.ts`): opened by the worker on `onInstalled` reason `install` (not in test builds); Settings nav → **Setup guide**. Step 1 suggests a local model from `shared/onboarding.ts` `recommendModel` (pure: WebGPU, `navigator.deviceMemory` and the WebGPU buffer limit choose Qwen3.5 4B, Qwen3.5 2B or Qwen2.5 0.5B; smallest runnable model as a last resort), **Download** saves it and runs the host's `download` op with progress; Chrome's built-in model when present (no download); links to Settings → Backends for API keys and all models. Step 2 opens the side panel (`chrome.sidePanel.open` from the click). Step 3 adds a `.workflow.json` by drop or file picker (imported `untrusted`, its page opens), or links to the Drive library and the Workflows list.
- `docs/architecture.svg`: the options box now names welcome.html.
- Tests: `test/onboarding.test.ts`; `e2e/welcome.spec.ts` (suggestion without WebGPU, import as untrusted, Settings link).
- Not yet verified: the release workflow on GitHub Actions (runs on the first `v*` tag; `fetch:webllm-libs` downloads ~132 MB from raw.githubusercontent.com); the welcome page's download and side-panel steps in a real Chrome (headless Playwright can't open the side panel or download weights); the welcome tab on a real first install.

## Apps mode, Phase 2: Add a workflow from a file or link, install review — done (unit + e2e tested)

- Plan: `docs/2026-12-18-0809-apps-mode-easy-install.md` (Phases 3–4 not started).
- `shared/workflow-link.ts` (pure): `classifyWorkflowLink` turns a pasted link into an https download (GitHub file pages → raw.githubusercontent.com, gists → their raw file, Dropbox → `dl=1`), a Drive file or a Drive folder; refuses non-https (http allowed only for localhost / 127.0.0.1) and links with credentials. `originPermission` for one origin.
- `ui/workflow/add-box.ts`: the box on the welcome page (drop zone + link) and the Workflows list (Import file… + link; replaces the old Import… button). Links are fetched in the extension page with `credentials: "omit"`, 20 MB cap, HTML pages refused; a fetch blocked by CORS offers **Allow access to <host>**, whose click requests that origin only (`<all_urls>` is already an optional host permission, so nothing new in the manifest) and retries. Drive file links: `library.pullFileLink` (asks for `drive.readonly`, imports untrusted, tagged "From a shared link"); folder links: `library.addHost`, with an Open Drive library button.
- `ui/workflow/review.ts` + `install-summary.ts` (pure): the install review after every add: name, description, blocks and author scripts, models with readiness (`gatherFacts` with the downloaded local models from the host), extension tools, each page block's sites ("every website" when it has no patterns; off until switched on), modules, a trust line. **Install & open** clears `untrusted` (the Allow-scripts click) and opens it; **Look at the code first** opens it untrusted; **Remove** deletes it; **Not now** / Esc keeps it untrusted in the list. Missing backends are still set up by the canvas's backend check.
- The Drive tab's own Import still opens the canvas untrusted without the review.
- Figures: `workflow-mode.svg` (list adds files or links; install review).
- Tests: `test/workflow-link.test.ts`, `test/install-summary.test.ts`; `e2e/welcome.spec.ts` (file → review → look first; link errors; localhost link → review contents → Install & open enables Run; list Remove / Not now); `e2e/drive.spec.ts` (Drive file link and folder link against the fake Drive); `e2e/workflow.spec.ts` list imports now go through the review (`importOnList`).
- Not yet verified: the Allow access path against a real site without CORS (Chrome's permission prompt can't be driven in Playwright); GitHub, gist and Dropbox links fetched live; a real Drive file link.

## Apps mode, Phase 3: My apps home, developer mode, app metadata — done (unit + e2e tested)

- Plan: `docs/2026-12-18-0809-apps-mode-easy-install.md` (Phase 4, the public gallery, not started).
- **My apps** (`ui/apps.html`, `src/ui/apps.ts`), first in the side panel's nav: a tile per workflow with its icon, name and description. **Run** opens its main block full size; untrusted workflows show **Review** (the install review; Install & open runs it) instead; **Edit** opens the canvas; **Remove** takes two clicks. The Add-a-workflow box sits below (Install & open runs the app, `openInstalled`).
- App view: `block-view.ts` with `&app=1` (in the panel's frame or a tab): header ← My apps, the app's icon and name, Run / Stop (Run again after a run), Edit; no moves, roles or logs; it starts by itself when allowed (the tile's Run was the click).
- `ui/workflow/app-meta.ts` (pure): `Workflow.app` `{ icon, mainBlock }` (`isAppIcon`: 1–4 characters, no markup or spaces), `appIcon` (else the name's first letter), `appEntryBlock` (the chosen block, else the first in run order with its own UI, then with I/O, then with code; never a page block). Exported and imported (`mainBlock` mapped to the new block id; strict), merged like other workflow fields. The workflow's settings on the canvas have **App icon** and **My apps opens**.
- **Developer mode** (`Settings.developerMode`, Settings → Limits and compatibility): off shows only My apps and Settings; on adds Site, Playground, Workflows and Skills. True when absent, so existing installs and test builds keep every view and still open on Site; the worker writes false on `onInstalled` reason `install` (not in test builds) before opening the welcome page. The panel follows the switch live.
- Figures: `architecture.svg` (side panel: My apps home, dev-mode views), `workflow-mode.svg` (apps.ts; the `&app=1` app view among run locations).
- Tests: `test/app-meta.test.ts`; `e2e/apps.spec.ts` (developer mode off and the switch; add → Not now → Review → Install & open runs the main block's UI; back, Run, Edit; Remove; canvas icon and main block, exported).
- Not yet verified: a fresh install in real Chrome (developer mode off, welcome tab); the workflow chat's tools can't set `app` yet (workflow_update has no field for it).

## Apps mode, Phase 4: public workflow gallery with a one-click handoff — done (unit + e2e tested)

- Plan: `docs/2026-12-18-0809-apps-mode-easy-install.md` (all four phases done). Decisions: direct handoff, limited to the Pages origin + path; `dev.key` not set yet.
- Landing page `docs/index.html` + `docs/gallery.js` (GitHub Pages, no external resources or tracking): "Get the extension" (Add to Chrome when `docs/gallery/extension-ids.json` has a store id, else the latest GitHub Release with Load-unpacked steps; "Installed ✓ (version)" once detected), a card per workflow listed in `docs/gallery/index.json` (icon, name, description, what it uses) with **Open in extension** when connected, **Copy link** and **Download**. Detection pings the store id, the unpacked id, `?ext=` and an id the user pasted (localStorage).
- Sample workflows in `docs/gallery/`: Summarizer, Translator, Email reply (one UI block each, `api.llm` on the user's model, app icon and main block).
- Handoff: `gallery.config.json` (origin `https://gosienna.github.io`, path `/Project14_ChromeLLMBackend/`) → `build.mjs` writes `externally_connectable` and `__GALLERY__`; `pack.mjs` refuses anything but an https origin and a path. `background/gallery.ts` (`onMessageExternal`): only top-frame senders under the origin + path; `ping` → `{ ok, version }`; `open-workflow` with a `.json` url under the same origin + path (`shared/gallery.ts`, strict) → a new tab `ui/apps.html?add=<url>` next to the page, at most one per 2 s. My apps re-checks the url, downloads it through the Add-a-workflow box (`addUrl`) and shows the install review. Nothing else crosses.
- Figures: `architecture.svg` (gallery page → gallery.ts via externally_connectable). CLAUDE.md has the rule.
- Tests: `test/gallery.test.ts` (sender and message checks; every gallery file imports, has an icon and an app block; the ids file); `e2e/gallery.spec.ts` against `docs/` served on localhost:8791 (not detected → paste id → reload remembers; Open in extension → review → Install & open → the Summarizer UI answers with the echo engine; other origins get no answer and open nothing; bad messages refused; no store id → release link only). Playwright now starts a second web server for `docs/`.
- Not yet verified: the live Pages site (GitHub Pages must serve `/docs` from `main`, see `docs/STORE.md`); real Chrome with a store or fixed unpacked id in `extension-ids.json`; the samples on a real model.

## My apps: Shared apps from the built-in Drive repo — done (e2e tested)

- **Shared apps** in My apps (`src/ui/apps-shared.ts`), between the tiles and the Add box: one block per built-in host repo (`drive.config.json` `hosts`, "Shared workflows"). Hidden when the build lists none or has no Drive client. Not connected, or without `drive.readonly`: **Connect Google Drive** (`library.grantReadonly`, from the click). Connected: the repo's `.workflow.json` files as rows with **Add** (`library.pull`, untrusted and linked to its Drive file, then the install review; Install & open runs it as an app), **Added** when the local copy matches, **Update** when Drive has a newer version (both sides changed: Replace my edits / Keep both), **About** (the file's summary), **Drive ↗**, and Refresh.
- Test builds still list no built-in repos (the Drive page's tests start clean); `apps-shared.ts` reads `testBuiltInHosts` from `chrome.storage.local` in test builds only.
- Figures: `architecture.svg` (My apps → Drive API), `workflow-mode.svg` (apps.ts + shared).
- Tests: `e2e/apps.spec.ts` (connect, Add → review → Install & open runs the app, Added, Update → review; no section without a repo).
- Not yet verified: the real "Shared workflows" folder with a real Google account. `e2e/welcome.spec.ts:41` fails on this machine because it has WebGPU (the test assumes it doesn't); not caused by this change.

## My apps: page blocks on their tile — done (e2e tested)

- A workflow made only of page blocks no longer says "Nothing to run: it has only page blocks or no code yet." Its tile (in `apps.ts`) lists each page block that has code: where it runs (`describeMatches`) and whether it's on, with **Turn on** (asks for access to those sites from the click, then sets `page.enabled`, only if the patterns are still the ones shown) or **Turn off** (clears it; open frames stop on the change). No Run button when there's no app block. Install & open from the Add box stays on My apps for such a workflow. Untrusted workflows show the rows without the switch.
- Tests: `e2e/apps.spec.ts` (page-block-only file → review → tile shows its sites → Turn on puts it in the index → Turn off takes it out).

## My apps in the side panel stays on My apps — done (e2e tested)

- Edit on a tile (and in the app view) used to load the canvas inside the panel's My apps frame, which then stayed on it: the frame is kept alive, so the My apps button didn't bring My apps back. Now, in the panel, My apps' Edit, the review's Look at the code first, the Add box's opened workflows and the Drive library open in a browser tab (labelled "Edit ↗"); "Build or edit workflows" shows the Workflows view in developer mode, else a tab. Outside the panel (My apps in a tab) they open in the same tab as before.
- `sidepanel.ts`: showing My apps sends its frame back to `apps.html?panel=1` when it is on anything but My apps or an app view (`&app=1`).
- Tests: `e2e/apps.spec.ts` (panel: Edit ↗ opens a tab and My apps stays; a strayed frame comes back on the My apps button; the app view's Edit ↗ opens a tab).
- Follow-up: in developer mode, Edit (tile, app view, Look at the code first) switches the side panel to the Workflows view and opens that workflow's canvas there: My apps posts `panel:edit-workflow` (`embed.ts` `editWorkflow`); `sidepanel.ts` checks the sender is one of its frames and the id, loads `workflow.html?id=&panel=1` in the Workflows frame unless it already shows that canvas, and shows the view. Without developer mode (no Workflows view) Edit opens a browser tab. My apps keeps showing the app. Tests: `e2e/apps.spec.ts` (developer mode: app view's and tile's Edit land on the canvas in the Workflows view; without it: a tab).

## Users see "apps", not "workflows"; the Workflows view is Build — done (unit + e2e tested)

- Every user-facing string says app instead of workflow (an app, apps, App): headings, buttons, labels, dialogs ("Review app", "New app", "Run app", "Untitled app"), errors, the install review, My apps, Drive, the welcome page, the module bank and options, the page overlay, and what the chat model reads (system prompt, tool descriptions). The side panel's Workflows view, the mode tab and the list page are **Build**; the list's sub-tabs are **Apps** · **Drive**. Page titles too (`App`, `App block`, `Build · Chrome LLM platform`).
- Unchanged on purpose: code identifiers and file names, page URLs (`workflows.html`, `workflow.html`), storage (`local-llm-workflows`, `driveLibrary`), the export format (`.workflow.json`, `agent-browser-toolkit/workflow`, the `workflow` key), tool names (`workflow_get`…), JSON paths in import errors (`workflow.edges`…), and the Drive private folder "Local LLM Workflows" (found by name). `drive.config.json`'s built-in repo is labelled "Shared apps". New apps are named "Untitled app", so exports default to `untitled-app.workflow.json`.
- Done with a literal-only rewrite (strings and template text, never comments or identifiers), reviewed by hand; e2e and unit expectations updated to the new wording.
- Docs: `README.md`, `docs/BUILD_PLAN.md`, `LLM_BACKEND.md`, `STORE.md`, `privacy.html`, `index.html` and the three figures ("Build mode", app wording; type names such as `Workflow` kept). Dated plan files and the history above keep their original wording. CLAUDE.md has a Naming section.
- Tests: 454 unit, 110 e2e pass; failing and unrelated: `e2e/welcome.spec.ts:41` (this machine has WebGPU) and the untracked `e2e/zz-debug-options.spec.ts`.

## Workspace folders: build apps in an IDE, run them in the extension — done (unit + e2e tested)

Plan: `docs/2026-12-19-0152-app-folders.md`.

- **Link a workspace folder** (Build → Workspace folders → Link workspace folder…): Chrome's folder picker (File System Access API, no new permission), then the extension's own confirmation ("Run code from the folder …? Every app in it, including apps added to it later, will run whatever is in its folder without asking again."). Allow & link is the Allow-scripts click for its apps. The folder gets `AGENTS.md` if it has none. The confirmation also offers **Also save my N apps into this folder** (on by default, listing them): every app not in a workspace yet is written as its own subfolder and kept in step. Apps whose folder is already there, matched by the `app.json` id, are skipped, and the scan relinks them. Only a folder that ends up with no app gets the starter app.
- **Many apps per folder**: each subfolder with an `app.json` is an app (`folder-format.ts`: `app.json`, `globals/`, `blocks/<folder>/block.json` + component files, `files/` for binaries, generated `README.md`, `.runs/`). A new subfolder on disk becomes a trusted app. A renamed one relinks by the id in its `app.json`. A copy with an id already in use becomes a new app, and its `app.json` gets the new id. A removed one leaves its app marked **Folder missing**, unlinked. Deleting an app in the extension leaves its folder alone until its `app.json` changes. **Save to workspace** writes an app as a new subfolder.
- **Two-way sync** (`folder-sync.ts`): one extension page per workspace (Web Lock `workspace:<id>`: Build, My apps, an app canvas or a block's tab) watches the folder (`FileSystemObserver`, else a 1 s poll). Disk edits are read strictly, all or nothing, and merged with `saveMerged` against what was last synced. Extension edits are written back as changed files only, and only files the sync wrote are removed. Ids stay stable: blocks by folder, the rest by name. Local-only state is never written or read: `untrusted`, `autoRun`, Drive and folder links, `page.enabled`, variable values, keys.
- **Hot reload and feedback**: when a block's files change, pages pull the new code and restart it if it is running (canvas, side panel, its own tab; page blocks aren't restarted). Workspace switches: Restart running blocks on change (on) and Run tests on change (off; calls stay faked, `t.real` refused). `.runs/` gets `sync.json` (errors by file), `blocks/<folder>.json` (last run, error locations such as `blocks/fail/main.js:2:7`), `tests.json` / `tests.md`, and the root's `workspace.json`.
- **CLI**: `npm run app-folder -- pack <folder> [out.workflow.json]`, `unpack <file> <folder>` and `guide [AGENTS.md]`, on the same format code.
- **Guide for coding agents** (`AGENTS.md`, `block-api.ts` `agentsGuide`): a quick start, the folder layout with every `app.json` / `block.json` field, how blocks run (UI vs headless, scripts inlined so no `import` between components, no CDN scripts or `localStorage`: use modules and `api.data`), once vs live, variables, models, tests, the check loop over `.runs/`, page blocks, rules (no keys, don't edit `.runs/`), then the block api the app chat gets. A unit test reads the quick start's files as an app.
- Store: DB version 3 adds `workspaces` and `folders`. `Workflow.folder` is local only, kept in merges, dropped by Duplicate.
- Figures: `workflow-mode.svg` (Workspace folders row; store.ts), `architecture.svg` (Storage: Workspace folder).
- Tests: `test/folder-format.test.ts` (layout, local-only fields never written, round trip with stable ids, disk edits, the page switch never read, all-or-nothing errors with file paths, binaries, new app); `test/folder-sync.test.ts` (link with AGENTS.md and a starter app, disk → app, app → disk removing only its own files, both sides merged, invalid file kept out and reported, new / renamed / copied / removed folders, a deleted app's folder left alone, Save to workspace, unlink); `e2e/workspace-folder.spec.ts` against the fake folder (linking saves the apps made here, checkbox on by default; link + confirmation, trusted app with its tag, live block restarted with new code from disk, error location in `.runs/`, rename written back, invalid file reported, new app folder, unlink).
- `e2e/page-blocks.spec.ts` seeds the database at version 3 now. Fixed: a real folder refuses to read a file listed before a write, which made the scan stop half-way through a new app and make it again on every pass (one app became dozens); the fake folder now has the same rule, the app and its record are saved first, an app linked to the same folder is relinked rather than copied, and copies left behind are marked Folder missing. `e2e/workspace-folder.spec.ts` also syncs a real handle (the origin-private file system). Totals: 475 unit tests, 114 of 116 e2e. Failing and unrelated: `e2e/welcome.spec.ts:41` (WebGPU on this machine) and the untracked `e2e/zz-debug-options.spec.ts`.
- Not yet verified: a real folder in real Chrome (the picker, `FileSystemObserver`, permission after a restart → Reconnect), and the picker inside the Chrome side panel.

## One simple UI in every build: My apps · Chat · Build · ⚙ — done (unit + e2e tested)

Plan: `docs/2026-12-20-2222-one-simple-ui.md`.

- **Same UI for the unpacked and store builds.** Developer mode is gone (`Settings.developerMode`, its switch and the onInstalled write). The welcome/setup guide is gone too (`welcome.ts`, `welcome.html`, `shared/onboarding.ts` and their tests). A fresh install opens My apps in a tab. The side panel nav is **My apps** (default) · **Chat** · **Build**, then ↗ (Open in tab) and the ⚙ gear (Settings). Site moved into Settings ("This site", `site-view.ts`; `site.html` still works). Skills moved under Build (Apps · Drive · Skills). `panel:view` messages for `site` and `skills` land on their new places.
- **My apps lists Drive apps next to local ones.** `apps-shared.ts` became a data source (`driveApps`, `getDriveApp`). Each app in the built-in repo not added yet gets a tile with **Get** (pull it untrusted, show the install review, then Install & open runs it), About, and Drive ↗. A local tile that came from Drive says so and shows **Update** when the file changed. The Add box is folded into "Add from a file or link"; the gallery's `?add=` opens it.
- **Google account chip** (`drive/account-chip.ts`) on My apps, Build → Drive and Settings → Google account. It shows Not signed in (Sign in, which asks for `identity` + `drive.readonly` from the click), Signed in as <email> (Sign out), or Google sign-in expired (Sign in again). Authentication is unchanged: each user signs in with their own Google account, and tokens stay in Chrome's identity cache.
- **Chat shows every backend.** `backendOptions(client, { all: true })` also lists providers that are off, grouped "<Provider> (needs setup)" and marked `off`. Those are never picked as a default (`fallbackBackend`, the new-role picker), and the chat model's `llm_backends` doesn't see them. Picking one shows a setup bar under the picker, and Send stays disabled until the backend is ready. System prompt, temperature, Markdown, Tools and Skills are under **Advanced**. Build's pickers list the same backends.
- **API keys apps need.** `backend-setup.ts` `setupControls` (Turn on with the host permission from the click, an API key field, or Open Settings) is shared by the Chat's setup bar, the install review (each backend that isn't ready gets its setup inline and turns to ✓ Ready), an app's view (`block-view.ts`, which replaces the "use the editor tab" link) and the canvas's backend check.
- Figures: `architecture.svg` (side panel nav, options with This site and the Google account, Chat, Build → Skills / Drive), re-rendered and checked.
- Tests: `e2e/apps.spec.ts` (nav and gear; Drive tiles with the chip: Not signed in → Sign in → Signed in as → Get → review → run → Update → Sign out; the review's inline setup; the Add box folded), `e2e/playground.spec.ts` (every provider listed; the setup bar; Send and Enter wait; back to local, it sends), plus `sidepanel`, `skills`, `drive`, `playground-tools` updated to the new nav and the Advanced fold.
- **Store build needs `store.clientId`** in `drive.config.json` (the OAuth client registered to `chhoefopddonlgkjdgcgkdmiofkpjmof`). Without it, My apps shows local apps only, with one line saying shared apps aren't available in this build, and no chip.

## Exports carry an app's binary files — done (unit + e2e tested)

Plan: `docs/2026-12-21-1644-include-files-in-exports.md`.

- **Why:** `capybara-buddy` loaded from Drive showed no capybara: its export had no sprite sheets.
- **App files carry files.** Export, Export block and Drive uploads of an app with binary files ask first (`export-dialog.ts`: names, sizes, **Include files** on by default). The bytes go as base64 in `requires.files`; `version` stays 2 and nothing else in the file changes, so 1.1.4 still loads new exports, without the files. Import restores them with new ids, under the usual limits (25 MB per file, 200 per scope, 250 MB per app).
- **Files left out are named** in the install review, the Drive status line and after a block import. This works for older exports too (read from the summary).
- **No size cap** on downloading or importing an app file (it was 20 MB); an app's code and text stay under 20 MB. 1.1.4 still refuses files over 20 MB from Drive or a link, and about 30 MB from disk.
- **Drive:** uploads over 5 MB use a resumable session. An update replaces local files with the ones it carries, and keeps the local ones when it carries none. A changed file counts as a local edit, so an app with files linked before this change asks once on its next update.
- **After updating from 1.1.4:** a linked app that 1.1.4 imported without its files shows **Update** and pulls the same Drive version again (`library.ts` `isCurrent`, told by the file's size).
- **CLI:** `pack` includes files (`--no-files` leaves them out), `unpack` writes them.
- Tests: `test/workflow-files.test.ts`, `test/drive-files.test.ts`, `test/drive.test.ts` (resumable), `e2e/app-files.spec.ts`. Checked by hand: five real apps packed and unpacked byte for byte, and `capybara-buddy` drawn on a page from its packed file, limited to localhost.
- Not yet verified: a real Google Drive upload over 5 MB.

## Page blocks reach into the page's own frames — done (e2e tested)

- **Why:** on portals such as the LCMS care platform the whole form stands in an iframe, so Help me fill's picker could only choose the menus around it.
- **`api.page` targets may name a frame:** `"#PORTAL >>> input"` works for reads, fill, click, insert, highlight and `on`; `css(text, { frame })` styles inside one. `api.page.frames()` lists them with the selector that leads to each, nested ones too, and whether they are visible.
- **Same origin only.** Frames of other sites stay out of reach. Password values are still never read, and Stop cleans up inside frames too.
- **Help me fill** reads visible frames as part of the page, and its picker lays its covers inside them.
- **Its picker works on big pages:** up to 5000 places instead of the first 500 (a long menu tree used them all up), pages over 200 000 characters are read whole, piece by piece, and the copy keeps the page's exact element tree. Places scrolled out of view or invisible get no cover.
- **Checkboxes drawn as pictures** (`checkbox_checked.gif`) are read as lists: scripts get `h.ticks()`, unticked options are not page text for them, and picking any option takes the list's ticked ones.
- **Text typed on the page**: HTML a page block inserts may hold `contenteditable="plaintext-only"` text (no other value; inputs and forms are still dropped), and `input`/`change` events carry `data-*` for what the block inserted. Unit and e2e tested.
- **Help me fill works on the page itself** (plan: `2026-12-24-1110-help-me-fill-on-the-page.md`; the app is in the git-ignored `apps/help-me-fill`). A small bar with one switch, 擷取 / 填寫, replaces the panel. Targets are outlined with a tag beside them: label and time are typed in the tag, × removes, ＋ adds. The AI returns element numbers as JSON instead of scripts. Templates are lists of DOM places, matched when at least 60% are found on the same site, without the URL; older templates are read once and kept. Values are fitted to the form's options locally first; the AI may only choose among a field's own options, and each choice waits for the user. Checked with 32 tests in the app and 5 browser runs on made-up pages; not yet with a real model or on the real portal.
- Tests: `e2e/page-blocks.spec.ts` (`e2e/pages/portal.html`).
- **Help me fill: the first fill of a form is written by the AI.** One small script per field (which item, which reading, how it is converted), written from the items' names and formats; values that fit no option are asked for again, masked. The app checks every result, the user corrects it in the tag or in the form, and the scripts are saved as the template only after 結果正確，儲存範本; later fills run them without the AI. Without a reading for the form's own time, the most recent one before it is used by default, shown in amber with its date. Private data is covered on the page before anything is sent. Checked with 38 tests in the app and 7 browser runs on made-up pages, and the prompts by hand with a small local model.
- Not yet verified: Help me fill on the real portal.

## Agent CLIs as backends: Grok, Codex, Claude Code, over ACP — built, tested against a fake agent and mock APIs; not yet verified end-to-end with all real accounts

Plan: `docs/2026-12-24-1203-acp-agent-backends.md`.

- **Grok CLI** (`grok-cli`, tested `1.0.116`), **Codex** (`codex-cli`, `@agentclientprotocol/codex-acp`, tested `2.18.0`) and **Claude Code** (`claude-code`, `@agentclientprotocol/claude-agent-acp`, tested `0.119.2`) show as "Local agents" in Chat and Build and answer as plain models: text and images in, streamed text and thinking out, the extension's own tools through the prompt. Set up under Settings → Backends → Local agents: install the helper (`npm run agent-helper -- install --extension-id <id>`), sign in with each CLI's account (`npm run agent-helper -- login <agent>`; `--device-auth` for a code/headless flow) or give it an API key (`key <agent>`), Turn on. A sign-in wins over a key; `logout` goes back to it
- **Websites and page blocks are refused** for all three agent ids (e2e tested, including when forced into a site's stored settings)
- **Checked with all three real CLIs on macOS against local mock APIs** (`npm run test:agents`, 20 tests):
  - **Grok 1.0.116**: no tools offered, our system prompt sent, user's name not sent, no start without its custom `strict` sandbox, nothing of the conversation left on disk, account sign-in and token refresh tested; trap test confirms an unknown tool name brings all tools back
  - **Codex (`codex-acp` 2.18.0)**: `sandbox_mode = "read-only"`, `approval_policy = "never"`, `web_search = "disabled"`, `[agents] enabled = false`, `model_instructions_file`, `include_environment_context = false`, ephemeral sessions, and all shell/exec/web/browser/computer-use/image/subagent/sleep/goal/plugin/app features off (only inert non-capability model-catalog entries remain, with Code Mode failing closed); user's name not sent; nothing left on disk; trap test confirms re-enabling features brings back `exec_command` and `web_search`; disabled tool calls rejected by Codex and forced tool calls cancelled by the helper
  - **Claude Code (`claude-agent-acp` 0.119.2)**: `tools: []`, `settingSources: []`, `allowDangerouslySkipPermissions: false`, `persistSession: false`, `disableAutoMode: "disable"`, mode enforced to `default`, system prompt overridden, model selected via `session/set_config_option`; zero tools offered, auto mode off, user's name not sent, nothing left on disk; trap test confirms omitting `tools: []` brings back built-in tools (`Bash`, `Read`, ...); `tool_use` cancels the turn
- **Gemini CLI was removed (2026-12-25):** Google no longer accepts personal accounts in it and points to Antigravity, which has its own chat (below). The Gemini API provider stays
- **Fixed: `login claude-code` on macOS failed with "Couldn't save your login".** macOS finds the keychain through `HOME`, which the helper moves to a temp folder; that home's own preferences now name the user's default keychain (`useKeychain`), for sign-in, sign-out and account runs. The check after the login now runs in the login's own environment: the Keychain entry is named after `USER`, which the helper leaves out. A real account sign-in is saved and found again; no real answer yet
- **Session reuse:** the next turn goes to the same agent session, unless the conversation differs from what that session saw
- **The model list updates whenever a CLI starts:** the first message to a new process sends its models to the extension (`models` in `agent-protocol.ts`, `withModels` in `shared/agents.ts`), and open Chat and Build pickers follow without disturbing the chat. Skipped when Grok's list is late (over 5 s). Needs the current helper: run its install command again after updating
- **Known problem: agent CLIs often stop after announcing a step** ("I'll look at the block first."), without a prompted tool call. A reminder on every user turn (`toolReminder`, `PLAIN_TEXT_CALLS` in `offscreen/tools/prompted.ts`; agents only) helps, though native MCP tool calling remains a separate future option
- **Only tested CLI versions run.** Other versions are refused until `npm run test:agents` passes for them
- Tests: `packages/agent-helper/test/`, `test/agents.test.ts`, `e2e/agents.spec.ts`
- Not yet verified: real answers and real account sign-in flows against live xAI / OpenAI / Anthropic / Google accounts; Windows install; Linux with the real CLIs; publishing the helper to npm; gallery install steps
- Open note: Settings notes that some providers restrict using consumer subscriptions or Google sign-in through third-party apps, and API keys are meant for that

## Local agents in their own chat: Agent in Build's chat and in Chat — built, tested against a fake agent and the real CLIs on mock APIs; not yet verified with real accounts

Plan: `docs/2026-12-25-0914-how-about-letting-local-modular-pike.md`.

- **The agent runs its own loop; its only tools are ours.** An MCP server in the helper (127.0.0.1, random port, a token per chat) offers exactly the tools the page sent and passes each call to that page. Agents: **Grok CLI** (`1.0.116`), **Claude Code** (`claude-agent-acp` `0.119.2`) and **Antigravity** (`agy` `1.6.4`, chat only: its terms refuse use as a raw model proxy, so it is in no backend picker)
- **Build → an app → Chat → Agent**: a Model | Agent switch in the app's chat (it was a page of its own at first). Model is the chat as before; Agent works on the whole app and is told which block is selected. Each side keeps its conversation, and the side used last comes back. One agent chat per app. The agent lists, reads, searches, writes and edits the app's files in IndexedDB, runs blocks in the sandbox (Preview), clicks and types in them, reads errors and runs the tests. Edits go straight to the app and open canvases follow; **Undo last turn** keeps the last 10 turns and the user's own edits since. `api.llm` is real without asking (30/min; asks past 50 a turn); tabs, tools and writes are faked unless allowed. Binary files are listed only
- **The Preview has a picker** (`ui/agent/preview.ts`): what the agent runs, any block, or any component. A picked block or HTML component runs in a second sandbox frame, so it never disturbs the agent's run, with its errors, output and last log lines under it; Reload says when the code changed. Other components show their text. Not covered: variables and binary files
- **Chat → Agent**: a Model | Agent switch; the agent gets the tools and skills switched on in Chat, Ask first still asks, and each side keeps its conversation
- **The prompt** (`ui/agent/prompt.ts`) is built from the tools offered: names, arguments, examples, and how this agent calls them. "What the agent is told" shows it
- **Fails closed:** a tool call of the agent's own, one that can't be identified, or an unapplied setting ends the turn and the CLI
- **Measured with the real CLIs against mock APIs** (`test/chat.agents.ts`, 5 tests each): the model is offered only `search_tool`, `use_tool` (Grok), `mcp__browser__*` (Claude Code), `call_mcp_tool`, `list_resources`, `read_resource`, `manage_task` (Antigravity)
- **Codex's chat gets our tools as text** (`EXTENSION_TOOL {…}`, `text-tools.ts`), not over MCP. Fixed: a reply with anything after its first call ended the turn with "Unexpected non-whitespace character after JSON". Now calls written one after another run in order, the same call twice in a row runs once, what follows is ignored, and an unreadable call or one mixed with other text runs nothing and is sent back to the agent to correct (3 times, then the reply is shown). Needs the current helper
- **Slow tools:** Grok and Claude Code waited 180 s for a result; Antigravity waited 75 s but not 180 s, so calls past 60 s answer "still running" and `wait_for_result` picks the result up
- Helper: `runner.ts` now shares `launch.ts` with the chats; a missing adapter or sign-in is reported with the exact command. Settings says what each vendor's terms allow
- Tests: `packages/agent-helper/test/chat.test.ts`, `chat.agents.ts`, `test/agent-view.test.ts`, `e2e/agent-view.spec.ts`
- Not yet verified: any real account, including Antigravity's sign-in into the helper's own folder; Windows and Linux. Needs the current helper: run its install command again after updating

## Run, errors, logs and tests moved into the app's Chat tab — done (e2e tested)

- **No Run tab.** The Chat tab's top row runs, restarts and stops the selected block and runs the app, for both Model and Agent (`ui/workflow/run-bar.ts`). **Log** unfolds each block's status, output and log, the tests and auto-run. Allow scripts and "Ask first" prompts show there too
- **Errors stay** until the block runs again (or Dismiss), also those of a start that failed. **Ask to fix** puts the error and the last 40 log lines in the message box, for the user to send; **Copy log** copies them
- **A block for web pages that is off** no longer just fails: Start opens the switch-on dialog, and **Test here** runs it in the side panel without a page (`api.page` doesn't work there)
- **Fixed:** lines a live block logged while starting were wiped once it counted as running (a log now starts over when the run starts, `RuntimeHost.starting`); and a slow tool call's result that arrived while an agent wasn't waiting for it was lost (`agent-chat.ts` `patient`; needs the current helper)
- Not covered: errors a page block hits while running on a website aren't brought back to the Chat tab
