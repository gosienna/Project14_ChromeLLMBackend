// Workflow tools: let the model build the open workflow (steps, global and private components)
// and run its steps. Registered with the other built-ins (group "workflow"), offered only on the
// workflow canvas, where the page binds ToolContext.workflow to the open workflow and the side
// panel's current scope.

import {
  addStep,
  COMPONENT_KINDS,
  deleteComponent,
  GLOBAL,
  removeStep,
  requireStep,
  resolveComponent,
  runOrder,
  defineVar,
  deleteVar,
  previewValue,
  resolveFile,
  resolveVar,
  scopeComponents,
  scopeVars,
  setVar,
  VARIABLE_KINDS,
  visibleVars,
  type VariableKind,
  scopeFiles,
  scopeLabel,
  visibleComponents,
  visibleFiles,
  writeComponent,
  type ComponentKind,
  type RunRecord,
  type Scope,
  type Workflow,
} from "../workflow/model";
import type { BuiltinTool, ToolContext } from "./builtin";
import { getModule, listModules, updateModule } from "../../shared/module-store";
import { moduleRef, moduleToolDecls, moduleSize, validateTool, type BankModule } from "../../shared/modules";
import { addModuleFromUrls } from "../module-bank";
import { activeModules, isAppSize, isAppStep, setModuleActive, syncEntry } from "../workflow/model";
import type { TestOptions, TestReport } from "../workflow/testing";

type Args = Record<string, unknown>;

export interface WorkflowHost {
  /** The live workflow; tools edit it in place and then commit(). */
  get(): Workflow;
  /** The side panel's scope: "global" or a step id. */
  scope(): Scope;
  /** Save and redraw after an edit. */
  commit(): void;
  runStep(stepId: string): Promise<RunRecord>;
  openTab(stepId: string, url: string): Promise<{ tabId: number; url: string }>;
  /** Render the app visible from `scope`; resolves "ok" or a description of what failed. */
  previewApp(scope: Scope): Promise<string>;
  /** Open the app visible from `scope` in its own browser tab. */
  openAppTab?(scope: Scope): Promise<{ tabId: number; url: string }>;
  /** Run *.test.js files (workflow/testing.ts) and report each test with mapped error locations. */
  runTests?(opts: TestOptions): Promise<TestReport>;
  /** Backend ids the user has configured. */
  backends(): Promise<string[]>;
  /** A file's bytes (only file_info's image size reads them; the model never gets bytes). */
  fileBlob(fileId: string): Promise<Blob | undefined>;
  /** Delete a visible file (metadata and bytes) and commit. */
  deleteFile(scope: Scope, name: string): Promise<void>;
  /** The workflow's active modules changed: chat sessions pick up their tools. */
  modulesChanged?(): void;
}

function host(ctx: ToolContext): WorkflowHost {
  if (!ctx.workflow) throw new Error("Workflow tools work only on a workflow canvas (Workflows → open a workflow)");
  return ctx.workflow;
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** "global", "current" (or omitted: the panel's scope), or a step id, title or 1-based number. */
function scopeOf(h: WorkflowHost, v: unknown): Scope {
  const s = str(v)?.trim();
  if (!s || s === "current") return h.scope();
  if (s.toLowerCase() === GLOBAL) return GLOBAL;
  return requireStep(h.get(), s).id;
}

/** A step: the given one, or the panel's current step. */
function stepOf(h: WorkflowHost, v: unknown) {
  const wf = h.get();
  const s = str(v)?.trim() || (h.scope() === GLOBAL ? undefined : h.scope());
  if (!s) throw new Error("Name the step (id, title or number); the chat is on the whole workflow");
  return requireStep(wf, s);
}

const httpUrl = (v: string) => {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`"${v}" is not a URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http(s) URLs can be opened");
  return u.href;
};

const brief = (wf: Workflow, scope: Scope) =>
  scopeComponents(wf, scope).map((c) => ({ name: c.name, kind: c.kind, chars: c.content.length }));

const briefFiles = (wf: Workflow, scope: Scope) => scopeFiles(wf, scope).map((f) => ({ name: f.name, mime: f.mime, bytes: f.size }));

const briefVars = (wf: Workflow, scope: Scope) => scopeVars(wf, scope).map((v) => ({ name: v.name, kind: v.kind, value: previewValue(v.value, 120), ...(v.description ? { description: v.description } : {}) }));

const fileScope = (s: Scope) => (s === GLOBAL ? "global" : "private");

/** Pixel size of an image Blob, or null when it can't be decoded here. */
async function imageSize(blob: Blob): Promise<{ width: number; height: number } | null> {
  if (typeof createImageBitmap !== "function") return null;
  try {
    const bmp = await createImageBitmap(blob);
    const size = { width: bmp.width, height: bmp.height };
    bmp.close();
    return size;
  } catch {
    return null;
  }
}

export function describeWorkflow(wf: Workflow, current: Scope) {
  let order: string[];
  try {
    order = runOrder(wf).map((s) => s.id);
  } catch {
    order = wf.steps.map((s) => s.id);
  }
  return {
    name: wf.name,
    description: wf.description,
    currentScope: current === GLOBAL ? "global" : current,
    defaultBackend: wf.defaultBackend ?? null,
    globals: brief(wf, GLOBAL),
    globalFiles: briefFiles(wf, GLOBAL),
    globalVars: briefVars(wf, GLOBAL),
    steps: order.map((id, i) => {
      const s = wf.steps.find((x) => x.id === id)!;
      return {
        number: i + 1,
        id: s.id,
        title: s.title,
        instruction: s.instruction,
        backend: s.backend ?? null,
        entry: s.entry ?? null,
        startUrl: s.startUrl ?? null,
        ...(isAppStep(wf, s) ? { appStep: true, appSize: s.appSize ?? "panel" } : {}),
        components: brief(wf, s.id),
        files: briefFiles(wf, s.id),
        vars: briefVars(wf, s.id),
        lastRun: s.lastRun ? { status: s.lastRun.status, error: s.lastRun.error } : null,
      };
    }),
    edges: wf.edges,
  };
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const SCOPE = { type: "string", description: '"global", "current" (default: the scope this chat is on), or a step id, title or number' };
const STEP = { type: "string", description: "Step id, title or 1-based number (default: the step this chat is on)" };

export const WORKFLOW_TOOLS: BuiltinTool[] = [
  {
    name: "workflow_get",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Describe the open workflow: steps in run order (with instruction, backend, entry script, start URL, private components and last run) and the global components.",
    inputSchema: obj({}),
    run: (_args, ctx) => {
      const h = host(ctx);
      return describeWorkflow(h.get(), h.scope());
    },
  },
  {
    name: "step_create",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Add a step to the workflow. It is connected to run after `after` (default: the last step).",
    inputSchema: obj(
      {
        title: { type: "string", description: "Short title, e.g. \"Log in to site A\"" },
        instruction: { type: "string", description: "What the step does, in plain words" },
        after: { type: "string", description: "Step id, title or number to run after" },
      },
      ["title"],
    ),
    run: (args, ctx) => {
      const h = host(ctx);
      const step = addStep(h.get(), { title: String(args.title ?? ""), instruction: str(args.instruction), after: str(args.after) });
      h.commit();
      return { ok: true, id: step.id, title: step.title };
    },
  },
  {
    name: "step_update",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description:
      "Change a step: title, instruction, the backend its api.llm() calls use, its entry script (a script component Run executes), a start URL opened in a new tab before the script runs, whether to close its tabs afterwards, and where an app step's app opens (appSize). Pass an empty string to clear backend, entry or startUrl.",
    inputSchema: obj({
      step: STEP,
      title: { type: "string" },
      instruction: { type: "string" },
      backend: { type: "string", description: "Backend id (see workflow_get / the backend picker); empty = inherit the workflow default" },
      entry: { type: "string", description: "Name of a script component visible from the step" },
      startUrl: { type: "string", description: "http(s) URL" },
      closeTabsAfter: { type: "boolean" },
      appSize: { type: "string", enum: ["panel", "full", "tab"], description: "App steps (a private index.html): where the app opens when the step runs. panel (default) for a few inputs; full (the whole workflow page) or tab (its own browser tab) for drawing, editors, long text" },
    }),
    run: async (args, ctx) => {
      const h = host(ctx);
      const wf = h.get();
      const step = stepOf(h, args.step);
      if (str(args.title) !== undefined) step.title = str(args.title)!;
      if (str(args.instruction) !== undefined) step.instruction = str(args.instruction)!;
      if (str(args.backend) !== undefined) {
        const b = str(args.backend)!;
        if (b && !(await h.backends()).includes(b)) throw new Error(`Backend "${b}" is not set up; available: ${(await h.backends()).join(", ")}`);
        if (b) step.backend = b;
        else delete step.backend;
      }
      if (str(args.entry) !== undefined) {
        const e = str(args.entry)!;
        if (e && resolveComponent(wf, step.id, e)?.component.kind !== "script") throw new Error(`No script component "${e}" is visible from this step`);
        if (e) step.entry = e;
        else delete step.entry;
      }
      if (str(args.startUrl) !== undefined) {
        const u = str(args.startUrl)!;
        if (u) step.startUrl = httpUrl(u);
        else delete step.startUrl;
      }
      if (typeof args.closeTabsAfter === "boolean") step.closeTabsAfter = args.closeTabsAfter;
      if (args.appSize !== undefined) {
        if (!isAppSize(args.appSize)) throw new Error("appSize must be panel, full or tab");
        if (args.appSize === "panel") delete step.appSize;
        else step.appSize = args.appSize;
      }
      h.commit();
      return { ok: true, id: step.id };
    },
  },
  {
    name: "step_open_tab",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Open the step's start URL (or `url`) in a new browser tab and make it the step's current tab: browser tools called without tabId then act on it.",
    inputSchema: obj({ step: STEP, url: { type: "string", description: "http(s) URL; default: the step's startUrl" } }),
    run: (args, ctx) => {
      const h = host(ctx);
      const step = stepOf(h, args.step);
      const url = str(args.url) || step.startUrl;
      if (!url) throw new Error("Give a url, or set the step's startUrl first");
      return h.openTab(step.id, httpUrl(url));
    },
  },
  {
    name: "step_delete",
    group: "workflow",
    confirm: true,
    defaultEnabled: true,
    description: "Delete a step and its private components.",
    inputSchema: obj({ step: STEP }, ["step"]),
    run: (args, ctx) => {
      const h = host(ctx);
      const step = stepOf(h, args.step);
      removeStep(h.get(), step.id);
      h.commit();
      return { ok: true };
    },
  },
  {
    name: "component_list",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "List the components visible from a scope (a step sees its own, then the global ones), with kind, size and where each lives.",
    inputSchema: obj({ scope: SCOPE }),
    run: (args, ctx) => {
      const h = host(ctx);
      const wf = h.get();
      const scope = scopeOf(h, args.scope);
      return visibleComponents(wf, scope).map(({ component: c, scope: s }) => ({ name: c.name, kind: c.kind, chars: c.content.length, scope: s === GLOBAL ? "global" : "private" }));
    },
  },
  {
    name: "component_read",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Read a component's content (private first, then global).",
    inputSchema: obj({ name: { type: "string" }, scope: SCOPE }, ["name"]),
    run: (args, ctx) => {
      const h = host(ctx);
      const wf = h.get();
      const found = resolveComponent(wf, scopeOf(h, args.scope), String(args.name ?? ""));
      if (!found) throw new Error(`No component "${args.name}" is visible there`);
      return { name: found.component.name, kind: found.component.kind, scope: found.scope === GLOBAL ? "global" : "private", content: found.component.content };
    },
  },
  {
    name: "component_write",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: `Create or replace a component. Kinds: ${COMPONENT_KINDS.join(", ")}. Datasets are JSON. Write to "global" for things every step shares (styles, config, helper libraries); otherwise it goes to the current step. An html component named index.html is the step's app: <link href="x.css"> and <script src="x.js"> pull in other components by name.`,
    inputSchema: obj(
      {
        name: { type: "string", description: "e.g. main, index.html, style.css, articles" },
        kind: { type: "string", enum: [...COMPONENT_KINDS] },
        content: { type: "string" },
        scope: SCOPE,
      },
      ["name", "kind", "content"],
    ),
    run: (args, ctx) => {
      const h = host(ctx);
      const wf = h.get();
      const scope = scopeOf(h, args.scope);
      const c = writeComponent(wf, scope, String(args.name ?? ""), String(args.kind ?? "") as ComponentKind, String(args.content ?? ""));
      // A step's first script becomes its entry (not app code its html loads).
      if (scope !== GLOBAL) syncEntry(requireStep(wf, scope), c);
      h.commit();
      return { ok: true, name: c.name, scope: scopeLabel(wf, scope) };
    },
  },
  {
    name: "component_delete",
    group: "workflow",
    confirm: true,
    defaultEnabled: true,
    description: "Delete a component from a scope.",
    inputSchema: obj({ name: { type: "string" }, scope: SCOPE }, ["name"]),
    run: (args, ctx) => {
      const h = host(ctx);
      deleteComponent(h.get(), scopeOf(h, args.scope), String(args.name ?? ""));
      h.commit();
      return { ok: true };
    },
  },
  {
    name: "dataset_append",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Append rows to a dataset component (a JSON array), creating it if needed.",
    inputSchema: obj({ name: { type: "string" }, rows: { type: "array", items: {} }, scope: SCOPE }, ["name", "rows"]),
    run: (args, ctx) => {
      const h = host(ctx);
      const wf = h.get();
      const scope = scopeOf(h, args.scope);
      const name = String(args.name ?? "");
      if (!Array.isArray(args.rows)) throw new Error("rows must be a list");
      const existing = scopeComponents(wf, scope).find((c) => c.name === name);
      let rows: unknown[] = [];
      if (existing) {
        if (existing.kind !== "dataset") throw new Error(`"${name}" is not a dataset`);
        const parsed = existing.content.trim() ? JSON.parse(existing.content) : [];
        if (!Array.isArray(parsed)) throw new Error(`"${name}" is not a JSON array`);
        rows = parsed;
      }
      rows.push(...args.rows);
      writeComponent(wf, scope, name, "dataset", JSON.stringify(rows, null, 2));
      h.commit();
      return { ok: true, rows: rows.length };
    },
  },
  {
    name: "step_run",
    group: "workflow",
    confirm: true,
    defaultEnabled: true,
    description: "Run a step now (default: the step this chat is on): open its start URL, then execute its entry script. Returns the status, output, logs and, on failure, the error with the script name, line and source line where it happened, so you can fix the script and run it again.",
    inputSchema: obj({ step: STEP }),
    run: async (args, ctx) => {
      const h = host(ctx);
      const step = stepOf(h, args.step);
      const r = await h.runStep(step.id);
      return { status: r.status, input: r.input ?? null, output: r.output ?? null, error: r.error ?? null, logs: r.logs.slice(-50), ms: r.ms };
    },
  },
  {
    name: "app_preview",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Render the app (index.html with its CSS and scripts) visible from a scope in the preview. Returns \"ok\" or the errors it reported while loading, each with the component, line and source line where it happened. To check what the app does (click, type, read the page), write a *.test.js and use run_tests.",
    inputSchema: obj({ scope: SCOPE }),
    run: (args, ctx) => {
      const h = host(ctx);
      return h.previewApp(scopeOf(h, args.scope));
    },
  },
  {
    name: "run_tests",
    group: "workflow",
    // Calls are faked unless a test asks for real ones, and those ask the user themselves.
    confirm: false,
    defaultEnabled: true,
    description:
      "Run workflow tests: the *.test.js script components of a scope (global: the global ones and every step's), or one file, or test code given inline. Tests drive apps (t.app, t.click, t.type, t.waitFor, t.text, t.outline), run step scripts (t.step) and modules (t.module, t.tool) with the api faked (writes thrown away, api.llm and tools answer only what the test mocks). Returns { passed, failed, total, results: [{ file, scope, name, status: pass|fail|error, ms, error, appErrors, logs }] }; each error says the component, line and source line where it happened, so fix that and run again.",
    inputSchema: obj({
      scope: SCOPE,
      file: { type: "string", description: "Run only this test file (component name)" },
      name: { type: "string", description: "Run only tests whose name contains this" },
      code: { type: "string", description: "Test code to run once without saving it (as a test file in the scope); prefer saving tests as *.test.js components" },
    }),
    run: async (args, ctx) => {
      const h = host(ctx);
      if (!h.runTests) throw new Error("Tests run on the workflow canvas");
      return h.runTests({
        scope: scopeOf(h, args.scope),
        ...(str(args.file) ? { file: str(args.file) } : {}),
        ...(str(args.name) ? { name: str(args.name) } : {}),
        ...(typeof args.code === "string" ? { code: args.code } : {}),
      });
    },
  },
  {
    name: "app_open_tab",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Open the app visible from a scope full-window in its own browser tab (it keeps using this workflow's data, variables, files and the LLM). Use it when the user wants to use the app outside the canvas.",
    inputSchema: obj({ scope: SCOPE }),
    run: async (args, ctx) => {
      const h = host(ctx);
      if (!h.openAppTab) throw new Error("Apps can't be opened in a tab here");
      return h.openAppTab(scopeOf(h, args.scope));
    },
  },
  {
    name: "var_define",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description:
      "Create a variable, or change its kind, initial value or description. Variables are small named JSON values the workflow uses and the user watches live (Data tab, canvas cards): key URLs, ids, counters, progress or status, a step's key input or result. Use them for anything worth monitoring. kind \"dynamic\" (default) goes back to `initial` each time its step runs (global ones: each time the whole workflow runs); \"persistent\" keeps its value across runs (e.g. last processed id). Scripts read and write them with api.vars.get/set.",
    inputSchema: obj(
      {
        name: { type: "string", description: "e.g. loginUrl, pagesDone, status, lastOrderId" },
        kind: { type: "string", enum: [...VARIABLE_KINDS] },
        initial: { description: "Starting value (JSON); default null" },
        description: { type: "string", description: "What it tracks, shown to the user" },
        scope: SCOPE,
      },
      ["name"],
    ),
    run: (args, ctx) => {
      const h = host(ctx);
      const scope = scopeOf(h, args.scope);
      const kind = str(args.kind);
      if (kind !== undefined && !VARIABLE_KINDS.includes(kind as VariableKind)) throw new Error('kind is "persistent" or "dynamic"');
      const v = defineVar(h.get(), scope, String(args.name ?? ""), {
        ...(kind ? { kind: kind as VariableKind } : {}),
        ...(args.initial !== undefined ? { initial: args.initial } : {}),
        ...(typeof args.description === "string" ? { description: args.description } : {}),
      });
      h.commit();
      return { ok: true, name: v.name, kind: v.kind, value: v.value, scope: scopeLabel(h.get(), scope) };
    },
  },
  {
    name: "var_set",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Set a variable's value (private first, then global). An unknown name becomes a new dynamic variable in the scope.",
    inputSchema: obj({ name: { type: "string" }, value: { description: "Any JSON value" }, scope: SCOPE }, ["name", "value"]),
    run: (args, ctx) => {
      const h = host(ctx);
      const r = setVar(h.get(), scopeOf(h, args.scope), String(args.name ?? ""), args.value === undefined ? null : args.value);
      h.commit();
      return { ok: true, name: r.variable.name, kind: r.variable.kind, value: r.variable.value, scope: scopeLabel(h.get(), r.scope), ...(r.created ? { created: true } : {}) };
    },
  },
  {
    name: "var_list",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "List the variables visible from a scope (its own, then global) with kind, current value, initial value and description.",
    inputSchema: obj({ scope: SCOPE }),
    run: (args, ctx) => {
      const h = host(ctx);
      return visibleVars(h.get(), scopeOf(h, args.scope)).map(({ variable: v, scope: s }) => ({ name: v.name, kind: v.kind, value: v.value, initial: v.initial, description: v.description, scope: s === GLOBAL ? "global" : "private" }));
    },
  },
  {
    name: "var_delete",
    group: "workflow",
    confirm: true,
    defaultEnabled: true,
    description: "Delete a variable (private first, then global). The user is asked first.",
    inputSchema: obj({ name: { type: "string" }, scope: SCOPE }, ["name"]),
    run: (args, ctx) => {
      const h = host(ctx);
      const name = String(args.name ?? "");
      const found = resolveVar(h.get(), scopeOf(h, args.scope), name);
      if (!found) throw new Error(`No variable "${name}" is visible there`);
      deleteVar(h.get(), found.scope, name);
      h.commit();
      return { ok: true, name, scope: scopeLabel(h.get(), found.scope) };
    },
  },
  {
    name: "file_list",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "List the files (images, audio, PDFs and other binary data) visible from a scope: name, type, size and where each lives. Steps store them with api.files.save; the user uploads them in the Data tab. You see metadata only, never the bytes.",
    inputSchema: obj({ scope: SCOPE }),
    run: (args, ctx) => {
      const h = host(ctx);
      return visibleFiles(h.get(), scopeOf(h, args.scope)).map(({ file: f, scope: s }) => ({ name: f.name, mime: f.mime, bytes: f.size, scope: fileScope(s) }));
    },
  },
  {
    name: "file_info",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Details of one file (private first, then global): type, size, when it was saved, and for images the width and height in pixels.",
    inputSchema: obj({ name: { type: "string" }, scope: SCOPE }, ["name"]),
    run: async (args, ctx) => {
      const h = host(ctx);
      const found = resolveFile(h.get(), scopeOf(h, args.scope), String(args.name ?? ""));
      if (!found) throw new Error(`No file "${args.name}" is visible there`);
      const f = found.file;
      const info: Record<string, unknown> = { name: f.name, mime: f.mime, bytes: f.size, scope: fileScope(found.scope), updatedAt: new Date(f.updatedAt).toISOString() };
      if (f.mime.startsWith("image/")) {
        const blob = await h.fileBlob(f.id);
        const size = blob ? await imageSize(blob) : null;
        if (size) Object.assign(info, size);
      }
      return info;
    },
  },
  {
    name: "file_delete",
    group: "workflow",
    confirm: true,
    defaultEnabled: true,
    description: "Delete a file (private first, then global). The user is asked first.",
    inputSchema: obj({ name: { type: "string" }, scope: SCOPE }, ["name"]),
    run: async (args, ctx) => {
      const h = host(ctx);
      const scope = scopeOf(h, args.scope);
      const name = String(args.name ?? "");
      const found = resolveFile(h.get(), scope, name);
      if (!found) throw new Error(`No file "${name}" is visible there`);
      await h.deleteFile(scope, name);
      return { ok: true, name, scope: scopeLabel(h.get(), found.scope) };
    },
  },
  ...moduleTools(),
];

// ---- Module bank ------------------------------------------------------------------

const moduleBrief = (m: BankModule, active: string[]) => ({
  name: m.name,
  version: m.version || null,
  active: active.includes(m.name),
  global: m.global ?? null,
  description: m.description,
  usage: m.usage,
  kb: Math.round(moduleSize(m) / 1000),
  tools: moduleToolDecls(m, { code: true }).map((t) => t.name),
  codeTool: !!m.codeTool,
});

function moduleTools(): BuiltinTool[] {
  return [
    {
      name: "module_list",
      group: "workflow",
      confirm: false,
      defaultEnabled: true,
      description:
        "The module bank: JavaScript libraries (three.js, PDF.js, Chart.js…) stored in the extension, and which ones this workflow has active. An active module's global (THREE, pdfjsLib…) is preloaded in the workflow's apps, step scripts load it with `await api.module(name)`, and its tools are offered to you and to api.tool().",
      inputSchema: obj({}),
      run: async (_args, ctx) => {
        const active = activeModules(host(ctx).get());
        const bank = await listModules();
        return { modules: bank.map((m) => moduleBrief(m, active)), missing: active.filter((n) => !bank.some((m) => m.name === n)) };
      },
    },
    {
      name: "module_activate",
      group: "workflow",
      confirm: false,
      defaultEnabled: true,
      description: "Use a module from the bank in this workflow: its global is preloaded in apps, step scripts get api.module(name), and its tools become available (from your next message).",
      inputSchema: obj({ name: { type: "string" } }, ["name"]),
      run: async (args, ctx) => {
        const h = host(ctx);
        const m = await getModule(String(args.name ?? ""));
        if (!m) throw new Error(`No module "${args.name}" in the bank; module_list shows what's there, module_add downloads one`);
        setModuleActive(h.get(), moduleRef(m), true);
        h.commit();
        h.modulesChanged?.();
        return { ok: true, ...moduleBrief(m, activeModules(h.get())) };
      },
    },
    {
      name: "module_deactivate",
      group: "workflow",
      confirm: false,
      defaultEnabled: true,
      description: "Stop using a module in this workflow (it stays in the bank).",
      inputSchema: obj({ name: { type: "string" } }, ["name"]),
      run: async (args, ctx) => {
        const h = host(ctx);
        const name = String(args.name ?? "");
        if (!activeModules(h.get()).includes(name)) throw new Error(`Module "${name}" is not active here`);
        setModuleActive(h.get(), { name }, false);
        h.commit();
        h.modulesChanged?.();
        return { ok: true, active: activeModules(h.get()) };
      },
    },
    {
      name: "module_add",
      group: "workflow",
      confirm: true,
      defaultEnabled: true,
      description:
        "Download a JavaScript library into the module bank from https URLs (a CDN such as cdn.jsdelivr.net or unpkg.com), then activate it here. Classic/UMD builds only (e.g. …/dist/chart.umd.js, …/build/three.min.js); ES modules are refused. Give the global it defines. The user is asked first.",
      inputSchema: obj(
        {
          name: { type: "string", description: "Short name: letters, digits, _ or - (e.g. lodash)" },
          urls: { type: "array", items: { type: "string" }, description: "Script URLs, in load order" },
          global: { type: "string", description: "The global the script defines (e.g. _ for lodash, THREE)" },
          version: { type: "string" },
          description: { type: "string" },
          usage: { type: "string", description: "Short notes on how to use it" },
        },
        ["name", "urls"],
      ),
      run: async (args, ctx) => {
        const h = host(ctx);
        const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
        const m = await addModuleFromUrls({ name: String(args.name ?? ""), version: str(args.version), description: str(args.description), usage: str(args.usage), global: str(args.global) }, urls);
        setModuleActive(h.get(), moduleRef(m), true);
        h.commit();
        h.modulesChanged?.();
        return { ok: true, ...moduleBrief(m, activeModules(h.get())) };
      },
    },
    {
      name: "module_tool_write",
      group: "workflow",
      confirm: true,
      defaultEnabled: true,
      description:
        "Add or replace a task tool on a bank module (or delete one with delete: true). `code` is an async function body that gets `args`, `lib` (the module's global), fromBase64(s) and toBase64(bytes), and returns JSON or a canvas/Blob (sent back as a data: URL). The tool runs in a sandbox. The user is asked first; web sites get it only if the user enables the module for them.",
      inputSchema: obj(
        {
          module: { type: "string" },
          name: { type: "string", description: "Tool name: letters, digits, _ or -" },
          description: { type: "string" },
          parameters: { type: "object", description: "JSON Schema of the arguments" },
          code: { type: "string" },
          delete: { type: "boolean" },
        },
        ["module", "name"],
      ),
      run: async (args, ctx) => {
        const h = host(ctx);
        const name = String(args.name ?? "");
        const m = await updateModule(String(args.module ?? ""), (m) => {
          const rest = m.tools.filter((t) => t.name !== name);
          if (args.delete === true) return { ...m, tools: rest };
          const tool = { name, description: str(args.description) ?? "", parameters: (args.parameters && typeof args.parameters === "object" ? args.parameters : { type: "object", properties: {} }) as Record<string, unknown>, code: str(args.code) ?? "" };
          const err = validateTool(tool);
          if (err) throw new Error(err);
          return { ...m, tools: [...rest, tool] };
        });
        h.modulesChanged?.();
        return { ok: true, module: m.name, tools: m.tools.map((t) => t.name) };
      },
    },
  ];
}
