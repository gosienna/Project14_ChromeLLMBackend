# Module bank: libraries plus tools, for workflows and for websites

## Context
Workflow scripts and apps run in the manifest sandbox pages. Their CSP blocks remote `<script src>` and `import()`, so libraries such as three.js, PDF.js and Chart.js can't be used. Add a **module bank**: libraries the user pulls into IndexedDB, inert until something uses them. Each module can also define **tools** (for example `pdf_extract_text`, `chart_render_png`), and the extension can run those tools on behalf of:
1. **Workflows.** A workflow activates modules. Its apps get the libraries as globals, its step scripts get `api.module(name)`, and its canvas chat gets the modules' tools.
2. **Websites.** Any site using the extension can call the tools of the modules the user enabled for that site, each module switched on separately. The tools run in an extension sandbox, and the site gets only their results. This turns the extension into a local tool backend.

Decisions (from the user):
- **Sources:** an https URL or an uploaded `.js` file. Presets pre-fill pinned CDN URLs; nothing downloads until someone clicks.
- **Workflow LLM:** can list, activate and deactivate modules, and `module_add` by URL (prompts every time).
- **Formats:** classic/UMD only; ESM is refused.
- **Websites:** module tools run in the extension, with a per-site toggle for each module (off by default).

This adds a second exception to the rule "pages only get the tools they declare". It is built like `search`: a per-site switch, rate limits, results only, and the router as the trust boundary.

## How the code flows

### 1. Adding a module to the bank
```
 User (Modules page / workflow Modules tab)          Workflow chat LLM
   │ paste CDN URL / upload .js / pick preset           │ module_add {name, urls}
   │                                                    ▼
   │                                       ┌─ tool prompt: "Download …?" ─┐
   │                                       │   (asks every time)          │
   ▼                                       ▼                              │
 shared/modules.ts  addFromUrl / addFromFile                              │
   ├─ https only, fetch(mode:"cors", credentials:"omit")                  │
   ├─ size cap (10 MB), reject HTML, looksLikeEsm() → refuse ESM          │
   └─ sha256 each file                                                    │
   ▼
 shared/module-store.ts ──► IndexedDB "local-llm-modules"   (inert: nothing runs)
   └─ BroadcastChannel "modules" → canvas tabs, Modules page, options refresh
```

### 2. Workflow use (canvas tab)
```
 Workflow.modules = ["three", "pdfjs"]   ← "Active" checkbox, or module_activate from the LLM
        │
        ├── App preview ───────────────────────────────────────────────────────────┐
        │   panel.ts loads the active modules from the bank                        │
        │   composeApp(wf, scope, modules)                                         │
        │     <head> shim → <script data-module="three">…</script> → app scripts   │
        │   ──postMessage──► ui/app-sandbox.html ► inner srcdoc frame              │
        │                    the app's code calls THREE.* directly (full API)      │
        │                                                                          │
        ├── Step script ───────────────────────────────────────────────────────────┤
        │   runtime.ts ──run──► ui/tool-sandbox.html                               │
        │   script: const pdfjsLib = await api.module("pdfjs")                     │
        │     sandbox ──api "modules.code"──► runtime (active modules only)        │
        │     ◄── { files, global } ── (0,eval)(file) per file, cached per frame   │
        │                                                                          │
        └── Canvas chat / api.tool() ──────────────────────────────────────────────┘
            the LLM calls pdf_extract_text or three_run { code }
            module-runner builds { libs, code } → canvas sandbox → JSON / PNG result
```

### 3. Website use (the extension as a tool backend)
```
 Web page (MAIN world)                 Extension
 ─────────────────────                 ──────────────────────────────────────────────────────
 tools = await localLLM.moduleTools()
   │ {kind:"module-tools"} ──► bridge ──► router.ts
   │                                       └─ reads site.modules (chrome.storage) + bank
   │ ◄── declarations of ENABLED tools ───┘   (no code; nothing about other modules)
   ▼
 session = await LanguageModel.create({ tools })
 await session.prompt("Summarize this PDF …")
   │ the model decides to call pdf_extract_text(args)
   │ the polyfill runs the tool's execute() → {kind:"module-call", tool, args}
   │      │
   │      ▼  bridge (schema check: strict fields, args ≤ 8 MB)
   │    router.ts  ◄── trust boundary: origin = port.sender.origin
   │      ├─ policy.gate(): consent ok? module in site.modules? code tool → code:true?
   │      ├─ rate limit per origin (30/min)
   │      ├─ router looks up the tool's code in the bank (the page never sends code)
   │      ▼
   │    offscreen host  op:"runModuleTool" {origin, libs, code, args, timeout 30 s}
   │      └─ per-origin sandbox iframe (ui/tool-sandbox.html, opaque origin, no APIs)
   │           eval libs once → run tool code(args, lib) → JSON / PNG data URL
   │      ◄── result (≤ 1 MB) ── usage log: origin, time, tool name (never args)
   │ ◄── result
   ▼
 polyfill returns the result to the model's tool loop → the model writes the final answer
```

### Who may do what
```
                     task tools        code tool (<m>_run)       library (THREE.*)
 workflow app        –                 –                         ✓ (active modules)
 workflow step       ✓ via api.tool    ✓ via api.tool            ✓ via api.module
 workflow chat LLM   ✓ (active)        ✓ (active, codeTool on)   (writes app/step code)
 website             ✓ per-site toggle ✓ per-site "+ code" box   ✗ (never served to pages)
```

### Example: the workflow LLM builds a web app
```
 User: "Build a 3D bouncing ball"                    User: "Build a PDF editor"
   ▼                                                   ▼
 module_list → module_activate three                 module_activate pdfjs, pdflib
 component_write index.html (<canvas>, app.js)       component_write index.html (toolbar, page canvases,
 component_write app.js:                               <input type=file>), app.js, style.css
   new THREE.WebGLRenderer({canvas})                   open: <input type=file> or workflowApi.files.get("in.pdf")
   SphereGeometry + light + requestAnimationFrame       view: pdfjsLib.getDocument(bytes) → page.render(canvas)
 app_preview → App tab shows the live 3D scene         edit: PDFLib.PDFDocument.load(bytes) → drawText / rotate /
                                                             removePage / copyPages
                                                       save: workflowApi.files.save("out.pdf", bytes)
                                                             → the user downloads it from the Data tab
```
Limits of the app sandbox:
- The default sandbox flags don't include `allow-downloads`, so the app saves through `workflowApi.files.save` instead of an `<a download>` link.
- PDF.js renders on the main thread (it can't use its worker), so very large PDFs are slow.
- The app is a canvas preview inside the extension. It isn't published as a standalone site.

## Branch
First, create a new branch `backend_module` from the current `workflow` branch (`git checkout -b backend_module`) and do all the work there. Then copy this plan into `docs/` as CLAUDE.md requires.

## Data
New `src/shared/module-store.ts`. It uses IndexedDB `local-llm-modules` and no DOM APIs, so the service worker, the canvas and the Modules page can all use it. Changes are announced on a BroadcastChannel (`modules`).
```ts
interface BankModule {
  name: string; version: string; description: string; usage: string;   // usage: notes for LLMs
  global?: string;                                                      // e.g. "THREE"
  files: { name: string; url?: string; code: string; sha256: string; size: number }[];  // run in order
  tools: ModuleTool[];
  source: "url" | "upload" | "preset"; addedAt: number; updatedAt: number;
}
interface ModuleTool { name: string; description: string; parameters: JSONSchema; code: string }
// code: async function body (args, lib) → JSON result; lib = the module's global
```
- Limits: 10 MB per module, 100 MB for the bank, 30 tools per module.
- Tool names follow the registry's name rule and must be unique across the bank (pure validators in `src/shared/modules.ts`, unit-tested together with `looksLikeEsm`).
- `Workflow.modules?: string[]`: per-workflow activation. Exports carry `{ name, version, urls }` references, never code.
- `BankModule.codeTool?: boolean` (off by default) switches on the module's generated code tool, described in the next section.
- `SiteConfig.modules?: { name: string; code?: boolean }[]` in `shared/settings.ts`: the modules whose task tools this site may call, and, when `code` is set, also the module's code tool. Absent means none. It is normalized like `webSearch`.

## Two kinds of module tools
A library like three.js has hundreds of functions, and none of them is wrapped one by one. A module reaches a model in three ways:
1. **As a library.** Code the LLM writes (workflow apps and steps) calls `THREE.*` directly, with the full API.
2. **Task tools.** A few curated tools per module, each doing one whole task (`pdf_extract_text`, `chart_render_png`). These are predictable, and they suit small local models.
3. **The code tool `<module>_run { code, input? }`.** It is generated, not written by hand, and has to be switched on per module and per site. `code` (at most 20 KB) is an async function body that receives `(lib, input)` and runs in the sandbox with the library loaded.
   - It returns JSON. A returned `HTMLCanvasElement`, `OffscreenCanvas`, `ImageBitmap` or `Blob` is converted to a PNG data URL, so `three_run` can return a rendered scene.
   - The tool's description includes the module's `usage` notes (at most 2 KB). For three.js these say: create a `WebGLRenderer` on `new OffscreenCanvas(w, h)`, render, and return the canvas.
   - Same timeout, rate limit and result cap as task tools.
   - For a site, the code tool means that site's model can run any code against the library in the extension's sandbox. It still has an opaque origin and no extension APIs, so this is no more reach than the page has itself, but it uses the user's CPU and GPU. That's why it is a separate per-site checkbox.

## Presets
New `src/shared/module-presets.ts`. Pinned versions; check each URL when implementing.
- `three` r159 (`three.min.js`, global `THREE`). No task tools; its code tool `three_run` comes with offscreen-render usage notes, and the preset turns it on in the bank (each site still needs its own code checkbox).
- `pdfjs` 3.11.174 legacy UMD: `pdf.worker.min.js` then `pdf.min.js`, global `pdfjsLib`. Loading the worker file defines `globalThis.pdfjsWorker`, so PDF.js uses its main-thread fake worker. That matters because `child-src 'self'` blocks blob workers. Tools: `pdf_extract_text { data: base64, pages? }` and `pdf_info`.
- `pdflib` (pdf-lib 1.17.1 UMD, `pdf-lib.min.js`, global `PDFLib`). It is for editing and writing PDFs: add text and images, merge, reorder and delete pages, fill forms. PDF.js only reads and renders. Task tools: `pdf_merge`, `pdf_add_text`. Code tool `pdflib_run`.
- `chartjs` 4.4.x (`chart.umd.js`, global `Chart`). Tool: `chart_render_png { config, width, height }`, which returns a data URL rendered on an OffscreenCanvas.

## Running code (one path for everyone)
- **`ui/tool-sandbox.ts`.** The `run` message gains an optional `libs: { key, files: string[] }[]` field. Each lib is evaluated once per frame with indirect eval (`(0, eval)(code + sourceURL)`), so UMD builds set their globals; the key is name + sha256. Workflow step scripts also get `api.module(name)`, which loads a lib lazily through a new `modules.code` runtime method and returns its global.
- **New `src/shared/module-runner.ts`.** It builds the run payload for a module tool: libs + `"const lib = globalThis[global];" + tool.code`. The canvas and the offscreen host both use it.
- **Move `Sandbox` from `ui/tools/run.ts` to `src/shared/sandbox.ts`** so the offscreen host can create sandbox iframes. `ui/tools/run.ts` re-exports it.

## Websites: protocol, router, host
- **Protocol** (`shared/protocol.ts`, kept strict in `parsePageRequest`):
  - `{ kind: "module-tools" }` → the declarations (name, description, parameters, module) of tools from modules enabled for this origin. No code, and nothing about modules that aren't enabled, so a site can't learn what else is in the bank.
  - `{ kind: "module-call", tool, args }`: `args` is JSON, at most 8 MB, so base64 PDFs fit.
- **Policy** (`background/policy.ts`): `module-tools` is allowed like `models`. `module-call` is denied unless the site's consent isn't `deny` and the tool's module is in `site.modules`. A code tool (`<module>_run`) also needs `code: true` for that site and `codeTool` on in the bank. The router does the lookup and passes `{ moduleEnabled, codeAllowed, isCodeTool }` into `gate()`, so the logic stays pure and unit-tested. `module-tools` lists a module's code tool only when it is allowed.
- **Router** (`background/router.ts`):
  - It looks the tool up by name in the bank itself and checks that the tool's module is in `site.modules`.
  - It rate-limits per origin (`TokenRateLimiter`, for example 30 calls per minute) and sends host op `{ op: "runModuleTool", origin, libs, code, args, timeoutMs: 30000 }`.
  - It caps the result at 1 MB of JSON. The usage log records origin, time and tool name, never args.
  - The `forget(origin)` paths clear the limiter.
- **Host** (`offscreen/host.ts` + new `offscreen/module-tools.ts`):
  - Each origin gets its own sandbox iframe, so state left in one site's sandbox globals can't leak to another site. A sandbox is disposed after 2 minutes idle and on `revokeOrigin`.
  - The host enforces the timeout with `Sandbox.reset`.
  - The sandbox has an opaque origin and no extension APIs. Its `fetch` is CORS-limited with `Origin: null`, so it can't reach more than the page itself could.
- **Polyfill** (`polyfill/polyfill.ts`):
  - `localLLM.moduleTools()` returns `ToolOption[]` whose `execute` sends `module-call`. A page passes them to `create({ tools })`, the same way `webSearchTool()` works, so the model's tool loop doesn't change.
  - It also adds `localLLM.callModuleTool(name, args)` and `capabilities.moduleTools: true`.
  - Mirror these in `packages/web` types if they are declared there.

## Extension UI
- **New Modules page** (`ui/modules.html` + `ui/modules.ts`, a tab in `modes.ts` next to Playground and Workflows):
  - The bank list, an Add form (name, URL(s) or file, global, description, usage) with a presets row, and Remove (which asks first and names the workflows and sites that use the module).
  - A tool editor for each module (name, description, JSON-schema parameters, code) with a "Test" button that runs the tool in a sandbox on this page.
  - A per-module "Sites" list with toggles that write `site.modules`.
- **Options → Sites** (`ui/options.ts`): a "Module tools" list next to the web search switch. Each bank module that has tools gets a checkbox, plus a "+ code" checkbox when its code tool is on in the bank. It writes `site.modules`.
- **Modules page:** a "Code tool" switch per module, which shows the generated declaration.
- **Workflow canvas** (`workflow/panel.ts`): a Modules tab with an "Active in this workflow" checkbox per bank module and a link to the Modules page. It also lists modules an imported workflow names that the bank lacks, each with an Add button.
  - `composeApp(wf, scope, modules = [])` inlines active modules' files as `<script data-module>` in `<head>`, after the shim and before any app script. `panel.ts` loads the modules and passes them in.
  - The canvas chat and `api.tool()` in step scripts also offer the tools of active modules. They run in the canvas's own sandbox through `module-runner`, and existing confirm handling applies.

## Workflow LLM tools (`ui/tools/workflow.ts`, group `workflow`; host methods on `workflowHost` in `page.ts`)
- `module_list` (bank, active flags, usage, tools), `module_activate` and `module_deactivate`. These run without a prompt.
- `module_add { name, urls[], global?, description?, usage? }` and `module_tool_write { module, name, description, parameters, code }`. These ask every time (`toolOptions()` already skips prompts only for `step_run`).
- System prompt (`page.ts`): add `api.module(name)` and preloaded app globals, list the active modules with usage notes and tool names, and list inactive bank names briefly.

## Docs
- CLAUDE.md Rules:
  - Module bank code runs only in sandbox pages.
  - Websites reach module tools only through `module-call`, gated per site and per module (off by default), rate-limited, results only, one sandbox per origin.
  - The router resolves tools; a page never sends code.
  - The workflow LLM's `module_add` and `module_tool_write` always prompt. No new permissions.
- CLAUDE.md Layout: add the new files.
- STATUS.md and `demo/` (a conformance entry for `moduleTools()` when enabled).

## Verification
- `npm run typecheck`, `npm test`. New unit tests cover:
  - `looksLikeEsm` and the validators (`test/modules.test.ts`)
  - `gate()` for `module-call` with and without `site.modules`, and for code tools with and without `code: true`, plus settings normalization
  - Code tool: generating the declaration, and converting a returned canvas or Blob to PNG
  - `parsePageRequest` for the new kinds: extra fields and oversized args are rejected
  - `composeApp` injection order, the portable round trip with module refs, and the workflow module tools with a fake host
- `npm run test:e2e`, with no network: upload a tiny UMD fixture (`e2e/pages/fixture-umd.js`, which sets `globalThis.Fixture`) that has a tool `fixture_echo`.
  - Workflow: activate the module; a step returns `(await api.module("fixture")).ok`; an app reads `window.Fixture`.
  - Site (`security.spec.ts` style): with the module off, `localLLM.callModuleTool` gives `NotAllowedError` and `moduleTools()` returns `[]`. With the module enabled for the test origin, the call returns the echo, and a second origin is still refused. An ESM upload is refused.
- Manual check in Chrome: add the three, PDF.js and Chart.js presets. Check that (1) a workflow app renders a three.js cube, (2) a step runs `pdf_extract_text` on an uploaded PDF, (3) `demo/`, with PDF.js enabled for its origin, has the model call `pdf_extract_text` through `localLLM.moduleTools()`, (4) asking the canvas chat to "add lodash" shows the `module_add` prompt.
