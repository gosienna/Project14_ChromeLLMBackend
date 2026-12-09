// The workflow canvas tab (ui/workflow.html?id=…): one workflow on an infinite canvas, with the
// side panel (chat, components, data, run, app, tools). Talks to the router over the same port as the
// playground; tools and step scripts run from this page.

import { h, send as uiSend } from "../dom";
import { backendOptions, LlmClient } from "../llm-client";
import { modeTabs } from "../modes";
import { ToolsPanel } from "../playground/tools-panel";
import { registryEvents, seedBuiltins } from "../tools/registry";
import type { RunOptions } from "../tools/run";
import { describeWorkflow, type WorkflowHost } from "../tools/workflow";
import { appTabUrl, hasApp } from "./app";
import { Canvas } from "./canvas";
import { WorkflowChat } from "./chat";
import { deleteFile } from "./data-files";
import { downloadStep, downloadWorkflow, readStepFile } from "./files";
import { addEdge, addStep, allFiles, autoRuns, GLOBAL, insertImportedStep, removeEdge, removeStep, resolveBackend, scopeLabel, type Scope, type Workflow } from "./model";
import { SidePanel } from "./panel";
import { Runtime, type StepState } from "./runtime";
import { runAppStep, TabSurface, type AppSurface } from "./step-channel";
import { deleteFileBlobs, getFileBlob, getWorkflow, onWorkflowChange, saveWorkflow, TAB_ID } from "./store";
import { listModules, onModulesChange } from "../../shared/module-store";
import { describeModules, type BankModule } from "../../shared/modules";
import { activeModuleTools, activeModulesWithCode } from "./modules";
import { TestRunner, type TestOptions, type TestReport } from "./testing";
import { activeModules } from "./model";

const app = document.getElementById("app")!;
const id = new URLSearchParams(location.search).get("id") ?? "";

let wf: Workflow;
let scope: Scope = GLOBAL;
let backends: Array<[string, string]> = [];
/** The module bank without code, for the system prompt; refreshed when it changes. */
let bank: BankModule[] = [];
const states = new Map<string, StepState>();
const liveLogs = new Map<string, string[]>();
const client = new LlmClient();

// ---- Saving ---------------------------------------------------------------------

let saveTimer: ReturnType<typeof setTimeout> | undefined;
/** When the oldest unsaved edit happened (0: nothing pending). */
let pendingSince = 0;
const saveState = h("span", { class: "small muted", role: "status" });
/** Saves wait for a 300 ms pause in edits, but never longer than this after the first one. */
const SAVE_MAX_WAIT_MS = 1500;

function scheduleSave() {
  clearTimeout(saveTimer);
  saveState.textContent = "Saving…";
  const now = Date.now();
  pendingSince ||= now;
  // Without the cap, edits arriving faster than the pause (a busy step, the model's tool calls)
  // would postpone the save indefinitely.
  saveTimer = setTimeout(flushSave, Math.max(0, Math.min(300, pendingSince + SAVE_MAX_WAIT_MS - now)));
}

function flushSave() {
  clearTimeout(saveTimer);
  if (!pendingSince) return;
  pendingSince = 0;
  saveWorkflow(wf).then(
    () => {
      if (!pendingSince) saveState.textContent = "Saved";
      saveState.classList.remove("warn-text");
    },
    (e: Error) => {
      saveState.textContent = `Not saved: ${e.message}`;
      saveState.classList.add("warn-text");
    },
  );
}

// Save what's pending when the tab is hidden or closed.
addEventListener("pagehide", flushSave);
document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flushSave());

/** File ids at the last commit: bytes of files that disappear (a step deleted, say) are deleted too. */
let fileIds = new Set<string>();

function dropOrphanBlobs() {
  const now = new Set(allFiles(wf).map(({ file }) => file.id));
  const gone = [...fileIds].filter((id) => !now.has(id));
  fileIds = now;
  if (gone.length) void deleteFileBlobs(wf.id, gone).catch(() => {});
}

/** After any edit: save, redraw the canvas, refresh the panel. */
function commit() {
  if (!wf.steps.some((s) => s.id === scope)) scope = GLOBAL;
  document.title = `${wf.name} · Workflow`;
  nameInput.value = wf.name;
  dropOrphanBlobs();
  scheduleSave();
  canvas.render(wf, scope, states);
  panel.render();
  chat.show();
}

function select(next: Scope) {
  if (next === scope) return;
  scope = next;
  canvas.setSelected(scope);
  panel.scopeChanged();
  chat.show();
}

// ---- Backends -------------------------------------------------------------------

function fallbackBackend(): string {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("playground.backend");
  } catch {
    /* storage unavailable */
  }
  return backends.some(([b]) => b === saved) ? saved! : (backends[0]?.[0] ?? "local");
}

const backendFor = (s: Scope) => resolveBackend(wf, s, fallbackBackend());

// ---- Runtime --------------------------------------------------------------------

/** App steps: their app runs in the side panel (or the whole page)… */
const panelSurface: AppSurface = {
  start: (run, events) => panel.startAppRun(run, events),
  resize: (size) => panel.resizeAppRun(size),
  end: () => panel.endAppRun(),
};
/** …or in its own tab, which this page serves over a BroadcastChannel; it closes when the step ends. */
const tabSurface = new TabSurface(() => wf.id, {
  open: async (s, token) => {
    await saveNow();
    const tab = await chrome.tabs.create({ url: `${appTabUrl(wf.id, s)}&run=${token}` });
    return tab.id;
  },
  close: (tabId) => {
    void chrome.tabs.remove(tabId).catch(() => {});
    void chrome.tabs.getCurrent().then((t) => (t?.id != null ? chrome.tabs.update(t.id, { active: true }) : undefined)).catch(() => {});
  },
});

const runtime = new Runtime({
  runApp: (run, signal) => runAppStep(run, signal, { panel: panelSurface, tab: tabSurface }),
  get: () => wf,
  commit,
  client,
  fallbackBackend,
  confirmTool: (rec, args, stepId) => autoRuns(wf) ? Promise.resolve(true) : panel.confirmTool(rec.name, args, wf.steps.find((s) => s.id === stepId)?.title ?? "a step"),
  onLog: (stepId, line) => {
    const logs = liveLogs.get(stepId) ?? [];
    logs.push(line);
    liveLogs.set(stepId, logs.slice(-500));
    if (panel.currentTab === "run") panel.render();
  },
  onState: (stepId, state) => {
    states.set(stepId, state);
    if (state === "running") liveLogs.set(stepId, []);
    canvas.render(wf, scope, states);
    panel.render();
  },
});

async function runStep(stepId: string) {
  try {
    const r = await runtime.runStep(stepId);
    liveLogs.delete(stepId);
    panel.flash(r.status === "ok" ? "Step finished." : `Step ${r.status}: ${r.error ?? ""}`, r.status === "error");
  } catch (e) {
    panel.flash((e as Error).message, true);
  }
  panel.render();
}

async function runAll() {
  try {
    panel.setTab("run");
    await runtime.runAll((step) => liveLogs.delete(step.id));
    panel.flash("Workflow run finished.");
  } catch (e) {
    panel.flash((e as Error).message, true);
  }
  panel.render();
}

async function openStepTab(stepId: string, url?: string) {
  const step = wf.steps.find((s) => s.id === stepId);
  const target = url ?? step?.startUrl;
  if (!target) throw new Error("This step has no start URL");
  const r = await runtime.openTab(target, { active: true });
  panel.flash(`Opened tab ${r.tabId}; browser tools in this workflow now act on it.`);
  return r;
}

// ---- Tools ----------------------------------------------------------------------

const workflowHost: WorkflowHost = {
  get: () => wf,
  scope: () => scope,
  commit,
  runStep: async (stepId) => {
    const r = await runtime.runStep(stepId);
    liveLogs.delete(stepId);
    return r;
  },
  openTab: (stepId, url) => openStepTab(stepId, url),
  previewApp: (s) => panel.preview(s),
  openAppTab: (s) => openAppTab(s),
  runTests: (opts) => runTests(opts),
  backends: async () => backends.map(([b]) => b),
  fileBlob: (fileId) => getFileBlob(wf.id, fileId),
  deleteFile: (s, name) => deleteFile(wf, s, name, commit),
  modulesChanged: () => modulesChanged(),
};

// ---- Tests -----------------------------------------------------------------------

let testing = false;

/** Run test files (testing.ts); the Run tab shows the report. One run at a time. */
async function runTests(opts: TestOptions): Promise<TestReport> {
  if (testing) throw new Error("Tests are already running");
  testing = true;
  panel.render();
  const runner = new TestRunner({
    get: () => wf,
    runtime,
    modules: () => activeModulesWithCode(wf).catch(() => []),
    // Real calls from tests ask like a step's tools do; auto-run lets them go ahead.
    confirmReal: (kinds) => (autoRuns(wf) ? Promise.resolve(true) : panel.confirmTool(`real ${kinds.join(", ")} calls`, { kinds }, { subject: "A test wants to make" })),
  });
  try {
    const report = await runner.run(opts);
    panel.showTests(opts.scope, { report });
    return report;
  } catch (e) {
    panel.showTests(opts.scope, { error: (e as Error).message });
    throw e;
  } finally {
    testing = false;
    panel.render();
  }
}

/** Save pending edits now: an app tab reads the stored workflow. */
async function saveNow() {
  if (!pendingSince) return;
  pendingSince = 0;
  clearTimeout(saveTimer);
  await saveWorkflow(wf);
  saveState.textContent = "Saved";
}

/** Save pending edits (the tab reads the stored workflow), then open `s`'s app in its own tab. */
async function openAppTab(s: Scope): Promise<{ tabId: number; url: string }> {
  if (!hasApp(wf, s)) throw new Error(`No app in ${scopeLabel(wf, s)}: add an html component named index.html`);
  await saveNow();
  const url = appTabUrl(wf.id, s);
  const tab = await chrome.tabs.create({ url });
  return { tabId: tab.id ?? -1, url };
}

/** Active modules or the bank changed: chats get the new tools and prompt on their next message. */
function modulesChanged() {
  chat.markToolsStale();
  if (panel.currentTab === "modules") panel.render();
}

function setAutoRun(on: boolean) {
  if (on === !!wf.autoRun) return;
  if (on) wf.autoRun = true;
  else delete wf.autoRun;
  commit();
}

function toolOptions(confirm: RunOptions["confirm"]): RunOptions {
  return {
    // Auto-run lets the chat run steps, scripts and browser tools without asking; the workflow tools
    // that delete things or bring in code (step_delete, module_add, …) still ask.
    confirm: (rec, args) => (autoRuns(wf) && (rec.group !== "workflow" || rec.name === "step_run") ? Promise.resolve(true) : confirm(rec, args)),
    webSearch: (args) => uiSend({ type: "tool:web_search", args }),
    defaultTabId: () => runtime.ctx.current,
    workflow: workflowHost,
  };
}

const SCRIPT_API = `Step scripts are the body of an async function; \`return\` the step's output. They run in a sandbox and reach the browser only through \`api\`:
- api.input: the previous step's output (a list when several steps feed this one); api.step: { id, title }
- await api.llm("prompt") or api.llm({ system, messages, prompt, images, temperature }) → reply text, on the step's backend. images: up to 8 PNG/JPEG/WebP/GIF, each a file name (api.files / Data tab), a data: URL, a Blob or bytes; e.g. api.llm({ prompt: "Describe this", images: ["shot.png"] }). Text-only backends refuse images.
- await api.tool(name, args) → a registry tool's result (browser tools such as navigate, read_page, get_links, click, type_text, browser_snapshot, browser_click, execute_script; web_search). Browser tools act on the current tab unless args.tabId is given.
- await api.tabs.open(url, { active }) → { tabId, url } (becomes the current tab); api.tabs.use(tabId); api.tabs.current(); api.tabs.list(); api.tabs.close(tabId)
- await api.data.get(name) / api.data.set(name, value): JSON datasets (private first, then global)
- Variables (small named JSON values the user watches live in the Data tab and on the canvas: key URLs, ids, counters, progress/status, key inputs/outputs): await api.vars.get(name) → value or null; await api.vars.set(name, value) (an unknown name becomes a new dynamic private variable); api.vars.define(name, { kind: "dynamic" | "persistent", initial, description, global }); api.vars.list(); api.vars.delete(name). Dynamic variables reset to their initial value when their step runs (global ones: when the whole workflow runs); persistent ones keep their value across runs. Prefer variables for monitoring and run state, datasets for collected data.
- Files (images, audio, PDFs, any binary): await api.files.save(name, data, mime?) where data is a Blob, bytes, a data: URL or base64; api.files.get(name) → Blob; api.files.dataUrl(name) → "data:…" string; api.files.list(); api.files.delete(name). The user sees them in the Data tab. Name them with an extension (shot.png, report.pdf).
- await api.read(name) → a component's text; await api.lib(name) → what a library script returns (e.g. \`return { parse }\`)
- Modules (libraries from the extension's module bank, e.g. three.js, PDF.js, Chart.js): const pdfjsLib = await api.module("pdfjs") → the active module's global. Tools of active modules work with api.tool(name, args).
- api.log(...values)
A step may also have a start URL: it opens in a new tab (the current tab) before the script runs; the user can log in there first.
Apps: an html component named index.html, with <link rel="stylesheet" href="style.css"> and <script src="app.js"></script> naming other components; app code calls window.workflowApi.llm / data.get / data.set / vars.get / vars.set / vars.list / read / log / files.list / files.get / files.dataUrl / files.save (e.g. img.src = await workflowApi.files.dataUrl("shot.png")). Active modules are preloaded in apps as globals (THREE, pdfjsLib, PDFLib, Chart…) before the app's own scripts: use them directly, never <script src="https://…"> (blocked) or import. Apps can't download files: save output with workflowApi.files.save and the user downloads it from the Data tab.
App steps (how a step talks with the user): a step with its own private index.html is an app step. Running it opens the start URL and runs the entry script (both optional), then shows the app and waits; the app does the step's work with the user and ends the step. There is no built-in input form: when a step needs the user (values to type, a choice, a password, a review, a drawing, a conversation with the LLM), write the step's app.
- workflowApi.step.current() → { id, title, input } while the app runs as its step (input: the entry script's return value, else the step's input), null in a preview
- workflowApi.step.done(output) ends the step with that output (the next steps get it); workflowApi.step.fail(message) ends it with an error
- workflowApi.step.resize("panel" | "full" | "tab"): the side panel (default; a few values or keywords), the whole workflow page, or its own browser tab (drawing, editors, long text). Set where it opens with step_update appSize. Moving to or from a tab restarts the app with the same input.
- While it runs as its step, the app also gets workflowApi.tool(name, args), workflowApi.tabs.open/list/close/use/current, workflowApi.vars.define/delete and workflowApi.files.delete, like a step script.
- Talk with the LLM from the app: keep the messages in the page and call workflowApi.llm({ system, messages }) each turn.
- Passwords and secrets: an <input type="password">; use the value in the app (e.g. workflowApi.tool("type_text", …)) rather than passing it to done(), since the step's output is saved as its last result. Never store it in variables or datasets.
Example app.js: document.querySelector("form").onsubmit = (e) => { e.preventDefault(); workflowApi.step.done({ keyword: kw.value }); };
Tests (check your work: write them next to the code, then call run_tests after each change and fix what fails): script components whose name ends in .test.js (app.test.js, step.test.js), in the step's scope or global. They never run as the step's entry or as app code. A test file calls test(name, async (t) => { … }) (describe(name, fn) groups) and checks with expect(value).toBe / toEqual / toContain / toMatch / toBeTruthy / toBeFalsy / toBeNull / toHaveLength / toHaveProperty / toBeGreaterThan / toBeLessThan, each with .not; await expect(fn or promise).toThrow(text or /re/).
- Apps: await t.app() renders this scope's app off-screen (t.app("global"), t.app({ scope, input }): an app step's app runs as its step with that input). Then await t.click(sel), t.type(sel, text), t.select(sel, value), t.check(sel, on), t.press(key, sel?), t.waitFor(sel or { text }, { timeout, gone }), t.text(sel?), t.value(sel), t.attr(sel, name), t.count(sel), t.exists(sel), t.visible(sel), t.outline(sel?) (a text tree of the page: use it to see what rendered), t.html(sel?), t.evaluate("js expression in the app"). await t.done() → an app step's output once the app calls workflowApi.step.done (throws on step.fail).
- Step scripts: await t.step({ input }) runs this step's entry script and returns its output; t.step("Step 2", { input, script: "other.js" }).
- Modules: await t.module("pdfjs") → the active module's global; await t.tool(name, args) → a tool's result.
- Faked by default: api/workflowApi reads see the real data, but writes (data.set, vars.set, files.save…) go to a copy thrown away after the test: check them with await t.writes.data(name) / t.writes.vars(name) / t.writes.files(name). api.llm answers only what you mock: t.mock.llm(["first reply", "second"]) or t.mock.llm({ "text in the prompt": "reply" }); tools: t.mock.tool(name, result) (module tools run for real); tabs can't open. await t.calls("llm") lists the calls made. await t.real("llm" | "tool" | "tabs" | "writes") makes them real (the user is asked first); avoid it unless the user wants a live check.
- An uncaught app error fails the test (t.allowErrors() if expected). Each test has 30 s (t.timeout(ms)).
- run_tests returns each test's status and, on failure, the error with the file, line and source line where it happened (in the test, an app script or the step script), plus app errors and logs. Read the location, fix that component, run again.
Example step.test.js: test("summarizes", async (t) => { t.mock.llm(["A short summary"]); const out = await t.step({ input: "long text" }); expect(out).toEqual({ summary: "A short summary" }); });
Example app.test.js: test("adds an item", async (t) => { await t.app(); await t.type("#item", "milk"); await t.click("#add"); expect(await t.text("#list")).toContain("milk"); expect(await t.writes.data("items")).toEqual(["milk"]); });`;

function systemPrompt(s: Scope): string {
  const summary = JSON.stringify(describeWorkflow(wf, s));
  return `You help the user build a workflow in a browser extension. A workflow is a canvas of steps that run in order; each step has private components, and global components are shared by every step. Components are scripts, html, css, datasets (JSON) and text.
Use the workflow tools (workflow_get, step_create, step_update, step_open_tab, component_write, component_read, component_list, dataset_append, step_run, app_preview, run_tests) to make changes instead of only describing them. Keep scripts small and focused; put shared helpers, styles and configuration in the global scope.
This chat is on ${s === GLOBAL ? "the whole workflow (global scope)" : scopeLabel(wf, s)}: components you write without a scope go there.

${SCRIPT_API}

Module bank (module_list, module_activate, module_add):
${describeModules(bank, activeModules(wf))}

The workflow now: ${summary.length > 6000 ? `${summary.slice(0, 6000)}… (call workflow_get for the rest)` : summary}`;
}

// ---- Page -----------------------------------------------------------------------

const canvas = new Canvas({
  select,
  moveStep: () => scheduleSave(),
  addStep: (position) => {
    const step = addStep(wf, { position });
    scope = step.id;
    commit();
    panel.scopeChanged();
    chat.show();
  },
  connect: (from, to) => {
    try {
      addEdge(wf, from, to);
      commit();
    } catch (e) {
      panel.flash((e as Error).message, true);
    }
  },
  disconnect: (from, to) => {
    removeEdge(wf, from, to);
    commit();
  },
  runStep: (stepId) => {
    select(stepId);
    panel.setTab("run");
    void runStep(stepId);
  },
  openTab: (stepId) => void openStepTab(stepId).catch((e: Error) => panel.flash(e.message, true)),
  preview: (s) => {
    select(s);
    void panel.preview(s);
  },
  viewChanged: () => scheduleSave(),
});

const chat = new WorkflowChat({
  client,
  scope: () => scope,
  label: (s) => (s === GLOBAL ? "Workflow" : (wf.steps.find((x) => x.id === s)?.title ?? "Step")),
  backend: backendFor,
  systemPrompt,
  toolOptions,
  moduleTools: () => activeModuleTools(wf),
  runModuleTool: (name, args) => runtime.moduleTools.run(wf, name, args),
  autoRun: () => (wf.untrusted ? null : autoRuns(wf)),
  setAutoRun: (on) => setAutoRun(on),
});
client.onDisconnect = () => chat.forgetSessions();

const tools = new ToolsPanel({ workflow: true });
const panel = new SidePanel(
  {
    wf: () => wf,
    scope: () => scope,
    select,
    commit,
    backends: () => backends,
    fallbackBackend,
    runtime,
    runStep: (stepId) => void runStep(stepId),
    runAll: () => void runAll(),
    stop: () => runtime.stop(),
    removeStep: (stepId) => {
      removeStep(wf, stepId);
      scope = GLOBAL;
      commit();
      panel.scopeChanged();
    },
    exportStep: (stepId) => {
      try {
        downloadStep(wf, stepId);
      } catch (e) {
        panel.flash((e as Error).message, true);
      }
    },
    logs: (stepId) => liveLogs.get(stepId) ?? [],
    runTests: (s) => runTests({ scope: s }),
    testing: () => testing,
    running: () => runtime.busy,
    modulesChanged: () => modulesChanged(),
    openAppTab: (s) => openAppTab(s),
    allowScripts: () => {
      delete wf.untrusted;
      commit();
      panel.flash("Scripts allowed for this workflow.");
    },
    setAutoRun: (on) => setAutoRun(on),
  },
  chat,
  tools,
);

// Import a .step.json into this workflow. Its scripts are unreviewed, so the workflow locks again.
const stepInput = h("input", { type: "file", accept: ".json,application/json", hidden: true, onchange: async () => {
  const file = stepInput.files?.[0];
  stepInput.value = "";
  if (!file) return;
  try {
    const imported = await readStepFile(file);
    const r = insertImportedStep(wf, imported);
    commit();
    select(r.step.id);
    const parts = [`Imported step "${r.step.title}".`];
    if (r.addedGlobals.length) parts.push(`Added globals: ${r.addedGlobals.join(", ")}.`);
    if (r.skippedGlobals.length) parts.push(`Kept existing globals: ${r.skippedGlobals.join(", ")}.`);
    if (r.addedVars.length) parts.push(`Added variables: ${r.addedVars.join(", ")}.`);
    if (r.skippedVars.length) parts.push(`Kept existing variables: ${r.skippedVars.join(", ")}.`);
    parts.push("Review its scripts, then click Allow scripts on the Run tab.");
    panel.flash(parts.join(" "));
  } catch (e) {
    panel.flash(`${file.name}: ${(e as Error).message}`, true);
  }
} }) as HTMLInputElement;

const nameInput = h("input", { class: "wf-name", "aria-label": "Workflow name", onchange: () => {
  wf.name = nameInput.value.trim() || "Untitled workflow";
  commit();
} });

async function main() {
  if (!id) throw new Error("No workflow id in the address");
  const loaded = await getWorkflow(id);
  if (!loaded) throw new Error("This workflow doesn't exist (it may have been deleted)");
  wf = loaded;
  // Listen first: the Tools panel rendered before the built-ins were seeded.
  registryEvents.addEventListener("change", () => {
    chat.markToolsStale();
    void tools.render();
  });
  await seedBuiltins();
  backends = await backendOptions(client);
  bank = await listModules().catch(() => []);
  onModulesChange(() => {
    void listModules().then((b) => {
      bank = b;
      modulesChanged();
    });
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !("settings" in changes)) return;
    void backendOptions(client).then((b) => {
      backends = b;
      panel.render();
      chat.forgetBackendInfo();
      chat.show();
    });
  });
  // Another tab (the list, or this workflow open twice) changed it.
  onWorkflowChange(async (c) => {
    if (c.id !== wf.id || c.source === TAB_ID) return;
    if (c.deleted) {
      app.replaceChildren(h("p", { class: "warn" }, "This workflow was deleted in another tab."));
      return;
    }
    if (runtime.busy) return;
    const fresh = await getWorkflow(wf.id);
    if (!fresh) return;
    wf = fresh;
    commit();
  });

  const main = h("div", { class: "wf-main" }, canvas.element, panel.element);
  app.append(
    h("header", { class: "wf-head row" },
      modeTabs("workflows"),
      h("a", { href: "workflows.html", class: "small" }, "All workflows"),
      nameInput,
      saveState,
      h("span", { class: "pg-spacer" }),
      h("button", { type: "button", title: "Add a step from a .step.json file", onclick: () => stepInput.click() }, "Import step…"),
      stepInput,
      h("button", { type: "button", onclick: () => downloadWorkflow(wf) }, "Export"),
      h("button", { type: "button", class: "primary", onclick: () => void runAll() }, "Run workflow"),
      h("a", { href: "options.html", class: "small" }, "Settings")),
    main,
  );
  panel.attach(main);
  commit();
  saveState.textContent = "";
  if (wf.view.x === 0 && wf.view.y === 0 && wf.view.zoom === 1 && wf.steps.length) canvas.fit();
}

main().catch((e) => app.replaceChildren(h("div", { class: "options" }, h("p", { class: "warn" }, String((e as Error).message ?? e)), h("a", { href: "workflows.html" }, "← All workflows"))));
