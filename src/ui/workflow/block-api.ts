// The block api reference: what the app chat's system prompt (page.ts) tells the model, and what
// a linked workspace's AGENTS.md tells a coding agent in an IDE (agentsGuide), so they never drift.

import { APP_FOLDER_FORMAT, APP_FOLDER_VERSION } from "./folder-format";

export const BLOCK_API = `An app is made of blocks. A block is code with an optional UI, run in its own sandboxed frame:
- What it runs: its private index.html (a UI: <link rel="stylesheet" href="style.css"> and <script src="app.js"></script> name other components) or, without one, its private main.js (headless code: the body of an async function). Both get the same global \`api\`.
- Mode "once" (default): it runs in run order and ends with an output: api.done(output) (a UI ends this way when the user is finished), or main.js's return value; api.fail(message) or a throw ends it with an error. Its output is the next blocks' api.input.
- Mode "live": it keeps running until it is stopped (its Stop, or Stop all): listeners, clocks, monitors. Run app starts every live block, then runs the once blocks in order. A live block's return value is ignored.
- Its interface is its variables. io "input": the user sets it (the block's card shows a field for it, typed by type: text, longtext, number, boolean, select with options, json, image) or another block sets it; io "output": the block writes it, the card shows it live. Define them with var_define (name, io, type, options, initial, description) on the block's scope; inputs are persistent by default. Where it runs, a block shows a card of its I/O, or its own UI when it has an index.html (block_update ui: "card" | "custom").
- Where it runs (block_update location; the app's default: workflow_update blockLocation, default "panel"): "canvas" (its UI under its node on the canvas, zoomed with it: for dashboards of small blocks side by side), "panel" (the side panel's App tab: one block at a time, full height), "tab" (a browser tab of its own: a block the user keeps open while using other tabs; it keeps running when the editor tab closes). A running block is in one location only: block_run with in moves it (between canvas and panel it keeps running; to or from its tab it restarts). "page": the block runs on web pages, in a transparent frame on every page its URL patterns match (block_update pageMatches; none, the default, means every website: fine for general tools such as translate or summarize, but name the sites when the task is about particular ones; pageStart "button" (a launcher, default) or "auto", pageSurface): page tools such as a Translate button, a floating comment box, form-filling help, a data extractor. It starts there by itself, not in an app run; only the user switches it on (Active on pages, which also grants access to those sites): when the block is written and its patterns are final, call page_block_activate, which shows them the extension's dialog (you can't switch it on yourself; if they decline, don't ask again unless they ask), or tell them to tick Active on pages in its settings. Once it is on, Run (block_run) starts it on the matching open tab the user used last and brings that tab forward; before that, Run explains how to switch it on. To try its UI without a page, run it in the canvas or panel (api.page then fails).
Example live block "World clock": var_define timezone (io input, type select, options ["Asia/Tokyo","Europe/Paris","America/New_York"], initial "Asia/Tokyo"), var_define time (io output, type text); main.js: let tz = await api.in("timezone"); api.vars.watch("timezone", (v) => (tz = v)); const tick = () => api.out("time", new Date().toLocaleTimeString("en-US", { timeZone: tz || "UTC" })); tick(); setInterval(tick, 1000);
Example live block "Grammar check": var_define text (io input, type longtext), var_define suggestions (io output, type longtext); main.js: let timer; api.vars.watch("text", (t) => { clearTimeout(timer); timer = setTimeout(async () => { if (!t) return api.out("suggestions", ""); api.out("suggestions", await api.llm({ system: "Fix the grammar. Reply with the corrected text, then the changes as a short list.", prompt: t })); }, 800); });
To feed one block's output into another live block, use a global variable: the first writes it (api.vars.set), the second watches it (api.vars.watch).
The api:
- api.input: the previous blocks' output (a list when several feed this one); api.block: { id, title, mode }; api.running: false in a preview (block_preview shows a UI without running it: done, tools and tabs refuse)
- await api.llm("prompt") or api.llm({ system, messages, prompt, images, temperature, use }) → reply text, on the block's backend; use: "role" runs it on one of the block's LLM roles instead (each role is a backend · model the user picks: its settings, or LLMs ▾ where it runs; set them with block_update llms, ids from llm_backends), e.g. a fast model for chat-like answers and a strong one for extraction. api.llm.roles() → { role: backend id }. Never put model ids in code: name a role. The block's skills (chosen by the user in its Skills tab) are added to the system prompt in full; skill scripts aren't available there. images: up to 8 PNG/JPEG/WebP/GIF, each a file name (api.files / Data tab), a data: URL, a Blob or bytes. Text-only backends refuse images (api.llm rejects with \"… does not accept images\"). A failed api call rejects its promise and also leaves an \"error: api.<method>: …\" line in the block's log (what block_run and run_tests return), even when the block catches it. In a live block the calls run one at a time and at most 30 a minute: debounce listeners.
- Variables (small JSON values the user watches): await api.in(name) / api.vars.get(name) → value or null; await api.out(name, value) / api.vars.set(name, value) (an unknown name becomes a new dynamic private variable; a typed variable refuses a value of another type); api.vars.watch(name, (value) => …) calls back now and on every change (from the user, a card, another block, the chat) and returns an unsubscribe function; api.vars.define(name, { kind, io, type, options, initial, description, global }); api.vars.list(); api.vars.delete(name). Dynamic variables reset to their initial value when their block runs (global ones: when the whole app runs); persistent ones keep their value.
- Datasets (JSON collections): await api.data.get(name) / api.data.set(name, value); api.data.watch(name, cb)
- Files (images, audio, PDFs, any binary): await api.files.save(name, data, mime?) where data is a Blob, bytes, a data: URL or base64; api.files.get(name) → Blob; api.files.dataUrl(name) → "data:…" (e.g. img.src = await api.files.dataUrl("shot.png")); api.files.list(); api.files.delete(name). Name them with an extension. Blocks can't download files: the user downloads them from the Data tab.
- await api.tool(name, args) → a registry tool's result (browser tools such as navigate, read_page, get_links, click, type_text (inputs and rich editors such as Quill), browser_snapshot, browser_click, press_key, execute_script; web_search; tools of active modules). Browser tools act on the current tab unless args.tabId is given.
- await api.tabs.open(url, { active }) → { tabId, url } (becomes the current tab); api.tabs.use(tabId); api.tabs.current(); api.tabs.list(); api.tabs.close(tabId)
- api.page (location "page" only: the page the block's frame is on). A target is a CSS selector or a ref ("@e3") from query. Reads: await api.page.url() → { url, title }; api.page.query(selector, { all (default true), fields: ["text", "html", "value", "<attribute>"], limit }) → [{ ref, tag, text, … }] (password values are null); api.page.text(target?), html(target?), table(target) → rows of cell texts; api.page.selection() → { text, ref }. Frames: the page's own document doesn't include what is in its iframes (portals often show the whole form in one). api.page.frames() → [{ selector, ref, url, title, visible }] lists those of the page's own origin, nested ones too; put a frame's selector or ref and " >>> " before any selector to work in it: api.page.html(f.selector + " >>> body"), query("#portal >>> input"), fill, click, insert and on("click", "#portal >>> button", …) too; css(text, { frame: f.selector }). Frames of other sites can't be reached. Refs from a frame work like any other. Acting: api.page.fill(target, value) (inputs, textareas, selects, contenteditable; the page's own listeners fire); api.page.fillForm({ "#name": "Ada", "#city": "Paris" }); api.page.click(target). Changing (everything the block adds goes when it stops): await api.page.insert(target, html, { where: "after" | "before" | "append" | "prepend", all, inline, className }) → refs of the inserted wrappers (HTML is sanitized: no scripts, no on* handlers, no forms or inputs; use data-* attributes and api.page.on for buttons; for text the user edits in place, contenteditable="plaintext-only" on an element, and on("input", …) gives what is typed); api.page.update(ref, html) replaces an inserted wrapper's content; api.page.remove(ref?) (inserted things only; no ref: all of them); api.page.css(text) (no url() or @import); api.page.highlight(target, { color, all }). Events: const off = await api.page.on(event, selector?, (e) => …, { preventDefault }) for click (e: { ref, text, data: the element's data-* }), input / change (e: { ref, value, data on what the block inserted }), submit (e: { ref, fields }), selection (e: { text }), mutation (e: { count }, debounced), navigate (e: { url }, single-page apps), pointer (no selector; e: { x, y, w, h }: the mouse in the window's px and the window's size, at most 10 a second, for UIs that follow the mouse); preventDefault works on what the block inserted. The frame: it is transparent and borderless, so the block's index.html draws everything (a pill button, a bubble, a panel); api.page.surface.move({ place: { top, right, bottom, left, width, height } (CSS lengths) } or { anchor: { selector, side: "after" | "before" | "inline" | "overlay", offset } }), surface.fit() (size it to the body's content: don't make the body 100% high), surface.hide(), surface.show(); an element with the attribute data-page-drag drags the frame. The extension adds a small badge (drag, minimize, stop) the block can't remove. api.page.openTab() opens or focuses this block in its own tab with api.input.pageTab true (no page access there). api.page.close() ends it on this page. Browser tools (api.tool) act on this page by default.
UI on a web page (a button, a floating panel, a comment box, anything the user clicks on the page): always a page block, never execute_script. Two ways reach a page, and only one can show UI there:
  1. Page block (location "page" + api.page): the block's own index.html is the UI, in an extension frame the extension's content script places on the page; reads and changes go through api.page, so no code is ever evaluated in the page. Works on every matching page, including pages with Trusted Types or a strict CSP (Google sites, exam and test platforms, banks), and starts by itself when the user opens the page. Dragging: data-page-drag; cleanup: automatic when it stops.
  2. Browser tools from a block on the canvas, panel or tab (api.tool("execute_script" | "click" | "type_text" | "read_page" …)): for scripted automation of the current tab (read it, click, type, run one function), not for UI. execute_script sends the function as a string that the page evaluates, so pages with Trusted Types ("require-trusted-types-for") or a CSP without 'unsafe-eval' refuse it ("violates this document's Trusted Type assignment requirements"), whatever the code does; DOM built by it also lives in the page's own document, where the page's CSS and scripts can break it, and nothing removes it when the block stops. Don't inject panels, buttons or styles with it, and don't poll the page with it to fake events (api.page.on gives real ones).
  Pick 1 when the user wants to see or click something on the page, or when it should appear every time they visit; pick 2 for a one-off scripted pass over a tab from an app run. A block can't be both: if an app run needs the page's data, let the page block write it with api.out / api.data.set and a canvas block read it. If the user asks you to fix a block that injects UI with execute_script (or hits the Trusted Types error), rewrite it as a page block: its index.html becomes the panel, extraction uses api.page.html / query / text, inject and cleanup code goes.
Example page block "Translate" (location page, mode live, pageMatches ["https://news.example.com/*"]); index.html: <button id="go" data-page-drag style="border-radius:999px;padding:6px 12px">Translate</button><script src="app.js"></script>; app.js: const esc = (s) => s.replace(/[&<>"]/g, (c) => "&#" + c.charCodeAt(0) + ";"); api.page.surface.fit(); document.getElementById("go").onclick = async () => { for (const p of await api.page.query("article p")) { const t = await api.llm({ system: "Translate to English. Reply with the translation only.", prompt: p.text }); await api.page.insert(p.ref, '<p class="tr">' + esc(t) + "</p>"); } };
- await api.read(name) → a component's text; await api.lib(name) → what a library script component returns (e.g. \`return { parse }\`)
- Modules (libraries from the module bank: three.js, PDF.js, Chart.js…): active modules are preloaded as globals (THREE, pdfjsLib, Chart…) before the block's own scripts; also await api.module(name). Never <script src="https://…"> (blocked) or import.
- api.onStop(() => …) runs when the block is stopped; api.ui.resize({ width, height }) sets the size of its UI under its node on the canvas (px); api.log(...values)
- A block may have a start URL: it opens in a new tab (the current tab) before its code starts; the user can log in there first.
- UIs that need the user (values to type, a choice, a password, a review, a drawing, a conversation with the LLM): write the block's index.html; a once block's UI ends the block with api.done(output). Talk with the LLM from a UI by keeping the messages in the page and calling api.llm({ system, messages }) each turn. Passwords: an <input type="password">, used in the page (api.tool("type_text", …)), never passed to api.done or stored in variables.
Tests (check your work: write them next to the code, then call run_tests after each change and fix what fails): script components whose name ends in .test.js (block.test.js), in the block's scope or global. They never run as a block's code. A test file calls test(name, async (t) => { … }) (describe(name, fn) groups) and checks with expect(value).toBe / toEqual / toContain / toMatch / toBeTruthy / toBeFalsy / toBeNull / toHaveLength / toHaveProperty / toBeGreaterThan / toBeLessThan, each with .not; await expect(fn or promise).toThrow(text or /re/).
- await t.block() runs this scope's block off-screen as it runs for real (t.block("Clock"), t.block({ input })). A UI: await t.click(sel), t.type(sel, text), t.select(sel, value), t.check(sel, on), t.press(key, sel?), t.waitFor(sel or { text }, { timeout, gone }), t.text(sel?), t.value(sel), t.attr(sel, name), t.count(sel), t.exists(sel), t.visible(sel), t.outline(sel?) (a text tree of the page), t.html(sel?), t.evaluate("js expression in the block"). I/O: await t.setInput(name, value) sets an input (its watchers fire, as its card does); await t.output(name) reads a variable; await t.wait(ms) lets timers run. await t.done() → a once block's output once it ends (throws on api.fail).
- Modules: await t.module("pdfjs") → the active module's global; await t.tool(name, args) → a tool's result.
- Faked by default: api reads see the real data, but writes (data.set, vars.set, files.save…) go to a copy thrown away after the test: check them with await t.writes.data(name) / t.writes.vars(name) / t.writes.files(name), or t.output(name). api.llm answers only what you mock: t.mock.llm(["first reply", "second"]) or t.mock.llm({ "text in the prompt": "reply" }); tools: t.mock.tool(name, result) (module tools run for real); tabs can't open. api.page has no page in a test: its reads return what you mock (t.mock.page("query", [{ ref: "@e1", text: "Hello" }])), its changes and listeners do nothing (check them with t.calls("page.insert")). await t.calls("llm") lists the calls made. await t.real("llm" | "tool" | "tabs" | "writes") makes them real (the user is asked first); avoid it unless the user wants a live check.
- An uncaught error in the block fails the test (t.allowErrors() if expected). Each test has 30 s (t.timeout(ms)).
- run_tests returns each test's status and, on failure, the error with the file, line and source line where it happened, plus the block's errors and logs. Read the location, fix that component, run again.
Example main.test.js (once): test("summarizes", async (t) => { t.mock.llm(["A short summary"]); await t.block({ input: "long text" }); expect(await t.done()).toEqual({ summary: "A short summary" }); });
Example clock.test.js (live): test("shows Tokyo time", async (t) => { await t.block(); await t.setInput("timezone", "Asia/Tokyo"); await t.wait(1100); expect(await t.output("time")).toMatch(/\\d+:\\d\\d/); });
Example ui.test.js: test("adds an item", async (t) => { await t.block(); await t.type("#item", "milk"); await t.click("#add"); expect(await t.text("#list")).toContain("milk"); expect(await t.writes.data("items")).toEqual(["milk"]); });`;

/**
 * AGENTS.md for a linked workspace folder: how a coding agent (or a person in an IDE) builds an
 * app there that runs in the extension, then the block api. Written once, never overwritten;
 * `npm run app-folder -- guide` prints it.
 */
export function agentsGuide(): string {
  return `# Building apps in this folder

This folder is a **workspace** linked to the Chrome LLM platform extension. Each subfolder with an
\`app.json\` is one **app**. The extension keeps it in step with the folder both ways while one of
its pages is open: Build, My apps, an app or the side panel. When you save a file here, the app
changes in the browser. When the user edits the app in the extension, its files change here.

You can't run apps yourself. The user runs them in the extension, and the extension writes what
happened into each app's \`.runs/\` folder for you to read (see "Check your work"). Blocks that are
already running restart when their files change.

## Quick start: a new app

1. Make a folder: \`my-app/\`. Use lowercase letters, digits and dashes.
2. Write \`my-app/app.json\`:
   \`\`\`json
   { "format": "${APP_FOLDER_FORMAT}", "version": ${APP_FOLDER_VERSION}, "name": "My app", "description": "What it does, in one sentence.", "edges": [] }
   \`\`\`
   Leave out \`"id"\`. The extension adds it the first time it reads the folder.
3. Make one folder per block: \`my-app/blocks/main/\`, with
   - \`block.json\`: \`{ "title": "Main", "instruction": "What this block does" }\`
   - \`index.html\` (a block with a UI) **or** \`main.js\` (a block without one).
4. Read \`my-app/.runs/sync.json\`. \`"ok": true\` means the app was read. Otherwise \`errors\` names
   the file and what is wrong.
5. Ask the user to open the app (My apps or Build) and run it. Then read \`.runs/blocks/main.json\`.

Expect the extension to rewrite \`app.json\` and \`block.json\` in its own formatting, and to add
\`"id"\`. Read a file again before editing it. \`README.md\` is generated: don't edit it.

## Folder layout

\`\`\`
my-app/
  app.json                   the app
  globals/<name>             components every block can use: style.css, util.js, config.json…
  globals/files/<name>       binary files every block can use (images, audio, PDFs)
  blocks/<folder>/block.json a block
  blocks/<folder>/index.html its UI, or
  blocks/<folder>/main.js    its code without a UI (only used when there is no index.html)
  blocks/<folder>/<name>     its other components: app.js, style.css, data.json, prompt.md, *.test.js
  blocks/<folder>/files/     its binary files
  README.md                  generated summary (overwritten)
  .runs/                     written by the extension: read it, never edit it
\`\`\`

**Components** are the text files of \`globals/\` and of each block folder. The extension gives each
one a kind from its extension: \`.js\` script, \`.html\` html, \`.css\` css, \`.json\` dataset (must be
valid JSON), anything else text. To give a file another kind, list it in \`"kinds"\` in \`app.json\`
(for globals) or \`block.json\`, for example \`{ "kinds": { "notes.json": "text" } }\`.

- File names: letters, digits, \`_\` \`-\` \`.\`, at most 64 characters, starting with a letter or \`_\`.
  Folders other than \`files/\` inside a block folder are ignored.
- A component holds at most 1 MB of text. An app has at most 100 blocks and 200 components per
  folder. A binary file is at most 25 MB.
- Binary files (png, jpg, mp3, wav, pdf, zip, fonts…) belong under \`files/\`. Elsewhere they are ignored.

### app.json

| field | meaning |
|---|---|
| \`format\`, \`version\` | always \`"${APP_FOLDER_FORMAT}"\`, \`${APP_FOLDER_VERSION}\` |
| \`id\` | set by the extension; keep it, and never copy it into another app |
| \`name\`, \`description\` | shown in My apps |
| \`edges\` | run order: \`[{ "from": "fetch", "to": "summarize" }]\`, by block folder name; no cycles |
| \`vars\` | global variables (see Variables) |
| \`app\` | \`{ "icon": "📝", "mainBlock": "<block folder>" }\`: the block My apps opens as the app |
| \`blockLocation\` | where blocks run unless they say otherwise: \`"panel"\` (default), \`"canvas"\` or \`"tab"\` |
| \`defaultBackend\`, \`llms\` | which model; leave them out to use the user's default (see Models) |
| \`modules\` | libraries from the user's module bank: \`[{ "name": "chartjs", "urls": ["https://…"] }]\` |
| \`kinds\` | kind overrides for \`globals/\` |

### block.json

| field | meaning |
|---|---|
| \`title\`, \`instruction\` | name on the canvas, and what it is for (for people and the extension's chat) |
| \`mode\` | \`"once"\` (default: runs to an output) or \`"live"\` (runs until stopped) |
| \`location\` | \`"panel"\`, \`"canvas"\`, \`"tab"\` (its own browser tab) or \`"page"\` (on web pages, see Page blocks) |
| \`ui\` | \`"card"\` shows its variables as a form even if it has \`index.html\`; default: its own UI |
| \`vars\` | its own variables |
| \`position\` | \`{ "x": 120, "y": 80 }\` on the canvas |
| \`uiSize\` | \`{ "width": 360, "height": 280 }\`: its UI under its node on the canvas |
| \`startUrl\`, \`closeTabsAfter\` | open this URL in a new tab before the code starts; close the tabs it opened afterwards |
| \`llms\`, \`backend\` | models for this block (see Models) |
| \`skills\` | names of the user's skills; only the user adds them, so leave this alone |
| \`page\` | \`{ "matches": ["https://example.com/*"], "start": "auto" \\| "button" }\` for page blocks |
| \`kinds\` | kind overrides for this folder |

## How a block runs

Every block runs in its own sandboxed frame with one global, \`api\`. It has no access to the
extension, the user's keys, or other blocks' frames.

- **A UI block** (\`index.html\`): reference other components by name, and the extension inlines
  them, looking in the block's folder first, then \`globals/\`:
  \`\`\`html
  <link rel="stylesheet" href="style.css">
  <div id="out"></div>
  <script src="app.js"></script>
  \`\`\`
  CSS in \`globals/\` that the page doesn't reference is added anyway.
- **A headless block** (\`main.js\`): the body of an async function. Use \`await\` at the top level;
  \`return value\` is its output.
- **Scripts are inlined, not loaded.** \`import\`/\`export\` between components doesn't work. Share
  code by loading it with \`<script src>\` before the script that uses it (top-level globals), or
  write a library component that ends with \`return { fn1, fn2 }\` and call
  \`const lib = await api.lib("util.js")\`.
- **No outside code or storage:** \`<script src="https://…">\` (CDNs) won't load. Ask the user to add
  the library to the module bank and name it in \`app.json\` \`modules\`; it is then a global
  (\`Chart\`, \`THREE\`…). \`localStorage\`, cookies and IndexedDB don't work in the sandbox: keep data
  with \`api.data\` (JSON collections), \`api.vars\` (small values), \`api.files\` (binary).
- Avoid \`alert\`/\`confirm\`/\`prompt\`: build the question into the UI.

### Once and live

- **once** (default): it runs in run order and ends with an output, \`api.done(output)\` from a UI or
  \`return output\` from \`main.js\`. \`api.fail("message")\` or a throw ends it with an error. Its
  output becomes \`api.input\` of the blocks after it (an array when several feed one block).
- **live**: it keeps running until stopped: listeners, timers, monitors. Its return value is
  ignored. Clean up in \`api.onStop(() => …)\`.

### Variables (the block's inputs and outputs)

A variable in \`block.json\` or \`app.json\` \`vars\`:
\`\`\`json
{ "name": "topic", "kind": "persistent", "initial": "", "description": "What to write about",
  "io": "input", "type": "text" }
\`\`\`
- \`kind\`: \`"persistent"\` keeps its value between runs; \`"dynamic"\` goes back to \`initial\` when the
  block starts (or, for globals, when the whole app runs).
- \`io\`: \`"input"\` (the user fills it in; shown as a form field) or \`"output"\` (the block writes it).
- \`type\`: \`text\`, \`longtext\`, \`number\`, \`boolean\`, \`select\` (with \`"options": [...]\`), \`json\`, \`image\`.
- In code: \`await api.in("topic")\`, \`await api.out("summary", text)\`, and
  \`api.vars.watch("topic", (v) => …)\` in live blocks. To pass values between live blocks, use a
  global variable: one block sets it, another watches it.

### Models

\`await api.llm("prompt")\`, or \`await api.llm({ system, messages, prompt, images, temperature })\`,
returns the reply text from the user's chosen model. Leave \`backend\`/\`llms\` out unless the user
asks for a specific model: the user's default model is always there; a model you name may not be.
Named roles: \`"llms": { "extract": "anthropic", "chat": "local" }\` in \`block.json\`, then
\`api.llm({ prompt, use: "extract" })\`.

## Tests

Write \`*.test.js\` next to the code (in the block folder or \`globals/\`):
\`\`\`js
test("summarizes", async (t) => {
  t.mock.llm(["A short summary"]);
  await t.block({ input: "long text" });
  expect(await t.done()).toEqual("A short summary");
});
\`\`\`
Tests run when the user clicks Run tests under Log in the app's Chat tab, or after every change when the
user turned on "Run tests on change" for this workspace. Results go to \`.runs/tests.md\`. Calls are
faked by default: mock the model with \`t.mock.llm\`. The full test api is in the reference below.

## Check your work

After every save:
1. \`.runs/sync.json\`: \`"ok": false\` means nothing from your change was applied; \`errors\` names the
   file and the problem (invalid JSON, a bad name, a cycle in \`edges\`…). Fix it and save again.
   \`warnings\` lists files that were ignored.
2. After the user runs a block: \`.runs/blocks/<folder>.json\` has \`status\` (\`ok\`, \`error\`,
   \`stopped\`), \`input\`, \`output\`, \`logs\` (from \`api.log(...)\`), \`error\`, and \`locations\` such as
   \`blocks/main/app.js:12:5\`: open that file at that line.
3. \`.runs/tests.json\` / \`tests.md\`: the last test run, failures with their errors.
4. The workspace's \`.runs/workspace.json\`: the apps the extension found, and any it couldn't read.

\`.runs/\` updates only while an extension page is open. If nothing changes, ask the user to open
Build or the app.

## Page blocks (UI on websites)

A block with \`"location": "page"\` and \`"page": { "matches": ["https://news.example.com/*"] }\` runs
in a small frame the extension places on matching pages; its \`index.html\` is that UI (a button, a
panel). It reads and changes the page only through \`api.page\` (see the reference). It stays off
until **the user** switches it on in the extension: you can't do that from here (\`page.enabled\` in
a file is ignored), and changing \`matches\` switches it off again.

## Rules

- Never write API keys, passwords or tokens in these files. The extension holds the user's keys,
  and \`api.llm\` uses them for you.
- Don't edit \`.runs/\` or \`README.md\`, and don't change another app's \`id\`.
- Keep each block small, with one job. Put shared helpers, styles and settings in \`globals/\`.
- A file that doesn't parse changes nothing; the app keeps its last good state. Check \`sync.json\`.

## The block api (reference)

This is what the extension's own app chat is told. Where it names a chat tool, edit files instead:
\`block_create\` / \`block_update\` → a block folder and its \`block.json\`, \`component_write\` → a file,
\`var_define\` → \`"vars"\`, \`workflow_update\` → \`app.json\`. For \`run_tests\`, ask the user, or rely
on "Run tests on change".

${BLOCK_API}
`;
}

/**
 * The same guide for an agent in the app's own chat (chat-tab.ts), which edits the app's files
 * through tools and can run it: the sections about the format and how blocks run, then the block api.
 */
export function agentAppGuide(): string {
  const parts = agentsGuide().split(/^(?=## )/m);
  const part = (title: string) => {
    const p = parts.find((x) => x.startsWith(`## ${title}`));
    if (!p) throw new Error(`The guide has no section "${title}"`);
    return p.trim();
  };
  const tests = part("Tests").replace(/^Tests run when[\s\S]*$/m, "Run them with run_tests. Calls are faked by default: mock the model with `t.mock.llm`. The full test api is in the reference below.");
  return [
    "# The app format",
    part("Folder layout").replace(/^ {2}\.runs\/.*\n/m, ""),
    part("How a block runs"),
    tests,
    part("Page blocks").concat("\nChanging the code of a page block that is switched on also switches it off, until the user switches it on again."),
    `## Rules

- Never write API keys, passwords or tokens in these files. The extension holds the user's keys, and \`api.llm\` uses them for you.
- \`README.md\` is generated. \`id\` in \`app.json\` stays as it is. Only the user adds \`modules\` and \`skills\`.
- Keep each block small, with one job. Put shared helpers, styles and settings in \`globals/\`.
- A new block is a new folder: write its \`block.json\` and its \`index.html\` or \`main.js\` together with write_files.`,
    `## The block api (reference)

This is what the extension's own app chat is told. Where it names a chat tool, use yours instead: \`block_create\` / \`block_update\` → a block folder and its \`block.json\`, \`component_write\` → a file, \`var_define\` → \`"vars"\`, \`workflow_update\` → \`app.json\`, \`block_run\` → run_app.`,
    BLOCK_API,
  ].join("\n\n");
}
