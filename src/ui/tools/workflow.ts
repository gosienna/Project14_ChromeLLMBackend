// Workflow tools: let the model build the open workflow (blocks, global and private components,
// variables and their I/O) and run, preview and stop its blocks. Registered with the other built-ins (group "workflow"), offered only on the
// workflow canvas, where the page binds ToolContext.workflow to the open workflow and the side
// panel's current scope.

import { checkPageConfig } from "../../shared/page-blocks";
import {
  addBlock,
  COMPONENT_KINDS,
  deleteComponent,
  GLOBAL,
  removeBlock,
  requireBlock,
  resolveComponent,
  runOrder,
  BLOCK_MODES,
  BLOCK_UIS,
  BLOCK_LOCATIONS,
  RUN_LOCATIONS,
  isRunLocation,
  blockLocation,
  isBlockLocation,
  type BlockLocation,
  blockEntry,
  blockMode,
  blockUi,
  type BlockMode,
  type Block,
  type BlockUi,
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
import { activeModules, setModuleActive } from "../workflow/model";
import { setLlmRoles, varDefinition, visibleLlmRoles } from "../workflow/model";
import type { TestOptions, TestReport } from "../workflow/testing";

type Args = Record<string, unknown>;

export interface WorkflowHost {
  /** The live workflow; tools edit it in place and then commit(). */
  get(): Workflow;
  /** The side panel's scope: "global" or a block id. */
  scope(): Scope;
  /** Save and redraw after an edit. */
  commit(): void;
  /**
   * Run a block: a once block to its output; a live block is started (the report says how its
   * start went). `where`: run it there (canvas, side panel, its own tab), moving it if it runs elsewhere.
   */
  runBlock(blockId: string, where?: BlockLocation): Promise<RunRecord & { report?: string }>;
  /** Where a block runs now, if it runs. */
  where?(blockId: string): { at: BlockLocation; elsewhere: boolean } | null;
  /** Errors a block running on this page reported (uncaught errors, failed api calls), newest last. */
  errors?(blockId: string): string[];
  /** Stop a running block (live, or a once block waiting for the user). */
  stopBlock(blockId: string): void;
  openTab(blockId: string, url: string): Promise<{ tabId: number; url: string }>;
  /** Show the block without running it; resolves "ok" or a description of what failed. */
  previewBlock(blockId: string): Promise<string>;
  /** Run *.test.js files (workflow/testing.ts) and report each test with mapped error locations. */
  runTests?(opts: TestOptions): Promise<TestReport>;
  /** Backend ids the user has configured ("local", "local:<id>", a provider, "<provider>:<model>"). */
  backends(): Promise<string[]>;
  /** The same, with labels and provider groups, for llm_backends. */
  backendChoices?(): Promise<Array<[id: string, label: string, group?: string]>>;
  /** A file's bytes (only file_info's image size reads them; the model never gets bytes). */
  fileBlob(fileId: string): Promise<Blob | undefined>;
  /** Delete a visible file (metadata and bytes) and commit. */
  deleteFile(scope: Scope, name: string): Promise<void>;
  /** The workflow's active modules changed: chat sessions pick up their tools. */
  modulesChanged?(): void;
  /**
   * Ask the user, in the extension's own dialog, to switch a page block on (Active on pages) and
   * grant access to its sites. Only the user's click there changes anything; never skipped by auto-run.
   */
  askPageAccess?(blockId: string, reason: string): Promise<"enabled" | "declined" | "no-access">;
}

function host(ctx: ToolContext): WorkflowHost {
  if (!ctx.workflow) throw new Error("Workflow tools work only on a workflow canvas (Workflows → open a workflow)");
  return ctx.workflow;
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** "global", "current" (or omitted: the panel's scope), or a block id, title or 1-based number. */
function scopeOf(h: WorkflowHost, v: unknown): Scope {
  const s = str(v)?.trim();
  if (!s || s === "current") return h.scope();
  if (s.toLowerCase() === GLOBAL) return GLOBAL;
  return requireBlock(h.get(), s).id;
}

/** A block: the given one, or the panel's current block. */
function blockOf(h: WorkflowHost, v: unknown) {
  const wf = h.get();
  const s = str(v)?.trim() || (h.scope() === GLOBAL ? undefined : h.scope());
  if (!s) throw new Error("Name the block (id, title or number); this chat is on the whole workflow");
  return requireBlock(wf, s);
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

const briefVars = (wf: Workflow, scope: Scope) =>
  scopeVars(wf, scope).map((v) => ({
    name: v.name,
    kind: v.kind,
    ...(v.io ? { io: v.io } : {}),
    ...(v.type ? { type: v.type } : {}),
    ...(v.options ? { options: v.options } : {}),
    value: previewValue(v.value, 120),
    ...(v.description ? { description: v.description } : {}),
  }));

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

export function describeWorkflow(wf: Workflow, current: Scope, where?: WorkflowHost["where"], errors?: WorkflowHost["errors"]) {
  let order: string[];
  try {
    order = runOrder(wf).map((s) => s.id);
  } catch {
    order = wf.blocks.map((s) => s.id);
  }
  return {
    name: wf.name,
    description: wf.description,
    currentScope: current === GLOBAL ? "global" : current,
    defaultBackend: wf.defaultBackend ?? null,
    ...(wf.llms ? { llms: wf.llms } : {}),
    blockLocation: wf.blockLocation ?? "panel",
    globals: brief(wf, GLOBAL),
    globalFiles: briefFiles(wf, GLOBAL),
    globalVars: briefVars(wf, GLOBAL),
    blocks: order.map((id, i) => {
      const s = wf.blocks.find((x) => x.id === id)!;
      return {
        number: i + 1,
        id: s.id,
        title: s.title,
        instruction: s.instruction,
        mode: blockMode(s),
        runs: blockEntry(s)?.name ?? null,
        ui: blockUi(s),
        location: blockLocation(wf, s),
        ...(where?.(s.id) ? { runningIn: where(s.id)!.at } : {}),
        backend: s.backend ?? null,
        ...(visibleLlmRoles(wf, s.id).length ? { llms: Object.fromEntries(visibleLlmRoles(wf, s.id).map((r) => [r.role, r.id])) } : {}),
        startUrl: s.startUrl ?? null,
        ...(s.page ? { page: { matches: s.page.matches, start: s.page.start ?? "button", ...(s.page.surface ? { surface: s.page.surface } : {}), activeOnPages: !!s.page.enabled } } : {}),
        ...(s.skills?.length ? { skills: s.skills } : {}),
        components: brief(wf, s.id),
        files: briefFiles(wf, s.id),
        vars: briefVars(wf, s.id),
        lastRun: s.lastRun ? lastRunBrief(s.lastRun) : null,
        ...(errors?.(s.id).length ? { errorsNow: errors(s.id).slice(-3) } : {}),
      };
    }),
    edges: wf.edges,
  };
}

/** A block's last run: its status, error, and the error lines of its log (failed api calls the block caught included). */
function lastRunBrief(r: RunRecord) {
  const lines = (r.logs ?? []).filter((l) => l.startsWith("error: ")).slice(-5);
  return { status: r.status, error: r.error, ...(lines.length ? { errorLogs: lines } : {}) };
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const SCOPE = { type: "string", description: '"global", "current" (default: the scope this chat is on), or a block id, title or number' };
const BLOCK = { type: "string", description: "Block id, title or 1-based number (default: the block this chat is on)" };
const LOCATION = { type: "string", enum: ["", ...BLOCK_LOCATIONS], description: 'Where it runs and shows its UI: "canvas" (under its node), "panel" (the side panel\'s App tab), "tab" (a browser tab of its own, for a block the user keeps open), "page" (in a frame on the web pages pageMatches names, every website when it names none: api.page reads and changes that page); "" = the workflow\'s default' };
const PAGE_ARGS = {
  pageMatches: { type: "array", items: { type: "string" }, description: 'Location "page": URL patterns of the pages it starts on, e.g. ["https://example.com/*", "https://*.shop.com/orders/*"]; [] (the default): every website, for general tools such as translate or summarize. Prefer patterns when the task is about particular sites. Changing them switches the block off until the user switches it on again (its settings: Active on pages, plus Grant access for the sites).' },
  pageStart: { type: "string", enum: ["button", "auto"], description: 'button (default): a small launcher on the page until the user clicks it; auto: starts as the page loads' },
  pageSurface: {
    type: "object",
    description: "Where its frame sits on the page (it is transparent and borderless: its index.html draws everything). place: fixed to the window {top,right,bottom,left,width,height} as CSS lengths (px, %, vh, vw); anchor: {selector, side: after|before|inline|overlay, offset} next to an element; drag: false to stop the user moving it; z; hidden. Default: bottom-right, 360px × 480px. Change it while running with api.page.surface.move().",
  },
};
const LLMS = {
  type: "object",
  additionalProperties: { type: "string" },
  description: 'LLM roles: { role: backend id } (ids from llm_backends, e.g. "anthropic:claude-opus-5-5"); "" removes a role. Code picks one with api.llm({ prompt, use: "role" }); the role "chat" is what this scope\'s chat runs on (from your next message). Role names: lowercase letters, digits, _ or -.',
};

/** Apply an `llms` argument to `scope`'s roles, checking each id is set up here. */
async function applyLlms(h: WorkflowHost, scope: Scope, v: unknown) {
  if (v === undefined) return;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error('llms is { role: backend id } ("" removes)');
  const ids = await h.backends();
  const changes: Record<string, string> = {};
  for (const [role, id] of Object.entries(v as Record<string, unknown>)) {
    if (typeof id !== "string") throw new Error(`llms.${role} is a backend id`);
    if (id && !ids.includes(id)) throw new Error(`Backend "${id}" is not set up; call llm_backends for the ids (e.g. ${ids.slice(0, 12).join(", ")})`);
    changes[role] = id;
  }
  setLlmRoles(h.get(), scope, changes);
}

const MODE = { type: "string", enum: [...BLOCK_MODES], description: "once (default): runs to an output (api.done, or main.js's return value), in run order; live: keeps running until stopped (listeners: timers, api.vars.watch)" };

/** pageMatches / pageStart / pageSurface from a tool call. New patterns switch the block off (the user switches it on). */
function applyPageArgs(block: Block, args: Record<string, unknown>) {
  // A page block always has page settings: no patterns means every website.
  if (args.pageMatches === undefined && args.pageStart === undefined && args.pageSurface === undefined) {
    if (block.location === "page" && !block.page) block.page = { matches: [] };
    return;
  }
  const cur = block.page ?? { matches: [] };
  const next = checkPageConfig({
    matches: args.pageMatches ?? cur.matches,
    ...((args.pageStart ?? cur.start) ? { start: args.pageStart ?? cur.start } : {}),
    ...((args.pageSurface ?? cur.surface) ? { surface: args.pageSurface ?? cur.surface } : {}),
  }, "page");
  const samePatterns = next.matches.length === cur.matches.length && next.matches.every((p) => cur.matches.includes(p));
  block.page = { ...next, ...(cur.enabled && samePatterns ? { enabled: true } : {}) };
}

/** Page blocks the user just declined to switch on (block id → time): no asking again in a loop. */
const declined = new Map<string, number>();

/** What the LLM should tell the user about a page block it wrote. */
const pageNote = (block: Block) =>
  block.location === "page" && block.page
    ? { page: { matches: block.page.matches, activeOnPages: !!block.page.enabled, ...(block.page.enabled ? {} : { note: "Off until the user switches it on: when it is ready, call page_block_activate to ask them (or they tick Active on pages in its settings)." }) } }
    : {};

export const WORKFLOW_TOOLS: BuiltinTool[] = [
  {
    name: "workflow_get",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Describe the open workflow: blocks in run order (mode, what each runs, what it shows (ui), where it runs (location) and runs now, backend, start URL, private components, variables with their I/O, last run with its error lines, errorsNow: errors a block running on this page reported) and the global components and variables.",
    inputSchema: obj({}),
    run: (_args, ctx) => {
      const h = host(ctx);
      return describeWorkflow(h.get(), h.scope(), h.where?.bind(h), h.errors?.bind(h));
    },
  },
  {
    name: "llm_backends",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: 'The backends and models set up here, as ids for block_update / workflow_update (backend, llms). "local:<id>" is a downloaded local model; a bare provider id ("anthropic") runs the model chosen in the user\'s settings; "<provider>:<model>" names one model.',
    inputSchema: obj({}),
    run: async (_args, ctx) => {
      const h = host(ctx);
      const choices = h.backendChoices ? await h.backendChoices() : (await h.backends()).map((id) => [id, id] as [string, string]);
      return { backends: choices.map(([id, label, group]) => ({ id, label, ...(group ? { provider: group } : {}) })) };
    },
  },
  {
    name: "workflow_update",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Change the workflow: name, description, where its blocks run unless a block says otherwise (blockLocation: canvas, panel or tab; default panel), and workflow-wide LLM roles (llms) that every block inherits unless it sets its own.",
    inputSchema: obj({
      llms: LLMS,
      name: { type: "string" },
      description: { type: "string" },
      blockLocation: { type: "string", enum: [...RUN_LOCATIONS], description: "canvas (under each node), panel (the side panel's App tab) or tab (each block in a browser tab of its own)" },
    }),
    run: async (args, ctx) => {
      const h = host(ctx);
      const wf = h.get();
      if (str(args.name) !== undefined) wf.name = str(args.name)!.trim() || wf.name;
      if (str(args.description) !== undefined) wf.description = str(args.description)!;
      if (args.blockLocation !== undefined) {
        if (!isRunLocation(args.blockLocation)) throw new Error("blockLocation is canvas, panel or tab");
        if (args.blockLocation === "panel") delete wf.blockLocation;
        else wf.blockLocation = args.blockLocation;
      }
      await applyLlms(h, GLOBAL, args.llms);
      h.commit();
      return { ok: true, name: wf.name, blockLocation: wf.blockLocation ?? "panel", ...(wf.llms ? { llms: wf.llms } : {}) };
    },
  },
  {
    name: "block_create",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Add a block to the workflow. It is connected to run after `after` (default: the last block). Then write its code: a private main.js (headless) or index.html (a UI), and its I/O variables (var_define with io).",
    inputSchema: obj(
      {
        title: { type: "string", description: "Short title, e.g. \"Log in to site A\", \"World clock\"" },
        instruction: { type: "string", description: "What the block does, in plain words" },
        after: { type: "string", description: "Block id, title or number to run after" },
        mode: MODE,
        location: LOCATION,
        ...PAGE_ARGS,
      },
      ["title"],
    ),
    run: (args, ctx) => {
      const h = host(ctx);
      const mode = str(args.mode);
      if (mode !== undefined && !BLOCK_MODES.includes(mode as BlockMode)) throw new Error("mode is once or live");
      const location = str(args.location);
      if (location && !isBlockLocation(location)) throw new Error("location is canvas, panel, tab or page");
      const block = addBlock(h.get(), { title: String(args.title ?? ""), instruction: str(args.instruction), after: str(args.after), ...(mode ? { mode: mode as BlockMode } : {}) });
      if (location) block.location = location as BlockLocation;
      applyPageArgs(block, args);
      h.commit();
      return { ok: true, id: block.id, title: block.title, mode: blockMode(block), location: blockLocation(h.get(), block), ...pageNote(block) };
    },
  },
  {
    name: "block_update",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description:
      "Change a block: title, instruction, mode (once/live), the backend its api.llm() calls use, its LLM roles (llms: a backend · model per role, for api.llm({ use }) and its chat), a start URL opened in a new tab before its code starts, whether to close its tabs afterwards, where it runs (location: canvas, panel, tab) and what it shows there (ui: card = generated from its I/O variables, custom = its own index.html). Pass an empty string to clear backend, startUrl or location.",
    inputSchema: obj({
      block: BLOCK,
      title: { type: "string" },
      instruction: { type: "string" },
      mode: MODE,
      backend: { type: "string", description: "Backend id (from llm_backends); empty = inherit the workflow default" },
      llms: LLMS,
      startUrl: { type: "string", description: "http(s) URL" },
      closeTabsAfter: { type: "boolean" },
      ui: { type: "string", enum: [...BLOCK_UIS], description: "card (inputs and outputs, the default without an index.html) or custom (its index.html, the default with one)" },
      location: LOCATION,
      ...PAGE_ARGS,
    }),
    run: async (args, ctx) => {
      const h = host(ctx);
      const wf = h.get();
      const block = blockOf(h, args.block);
      if (str(args.title) !== undefined) block.title = str(args.title)!;
      if (str(args.instruction) !== undefined) block.instruction = str(args.instruction)!;
      if (str(args.backend) !== undefined) {
        const b = str(args.backend)!;
        if (b && !(await h.backends()).includes(b)) throw new Error(`Backend "${b}" is not set up; available: ${(await h.backends()).join(", ")}`);
        if (b) block.backend = b;
        else delete block.backend;
      }
      if (str(args.mode) !== undefined) {
        const m = str(args.mode)!;
        if (!BLOCK_MODES.includes(m as BlockMode)) throw new Error("mode is once or live");
        if (m === "live") block.mode = "live";
        else delete block.mode;
      }
      if (str(args.ui) !== undefined) {
        const u = str(args.ui)!;
        if (!BLOCK_UIS.includes(u as BlockUi)) throw new Error("ui is card or custom");
        block.ui = u as BlockUi;
      }
      if (str(args.location) !== undefined) {
        const l = str(args.location)!;
        if (l && !isBlockLocation(l)) throw new Error("location is canvas, panel, tab or page");
        if (l) block.location = l as BlockLocation;
        else delete block.location;
      }
      if (str(args.startUrl) !== undefined) {
        const u = str(args.startUrl)!;
        if (u) block.startUrl = httpUrl(u);
        else delete block.startUrl;
      }
      if (typeof args.closeTabsAfter === "boolean") block.closeTabsAfter = args.closeTabsAfter;
      await applyLlms(h, block.id, args.llms);
      applyPageArgs(block, args);
      h.commit();
      return { ok: true, id: block.id, ...(block.llms ? { llms: block.llms } : {}), ...pageNote(block) };
    },
  },
  {
    name: "block_open_tab",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Open the block's start URL (or `url`) in a new browser tab and make it the block's current tab: browser tools called without tabId then act on it.",
    inputSchema: obj({ block: BLOCK, url: { type: "string", description: "http(s) URL; default: the block's startUrl" } }),
    run: (args, ctx) => {
      const h = host(ctx);
      const block = blockOf(h, args.block);
      const url = str(args.url) || block.startUrl;
      if (!url) throw new Error("Give a url, or set the block's startUrl first");
      return h.openTab(block.id, httpUrl(url));
    },
  },
  {
    name: "block_delete",
    group: "workflow",
    confirm: true,
    defaultEnabled: true,
    description: "Delete a block and its private components, files and variables.",
    inputSchema: obj({ block: BLOCK }, ["block"]),
    run: (args, ctx) => {
      const h = host(ctx);
      const block = blockOf(h, args.block);
      removeBlock(h.get(), block.id);
      h.commit();
      return { ok: true };
    },
  },
  {
    name: "component_list",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "List the components visible from a scope (a block sees its own, then the global ones), with kind, size and where each lives.",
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
    description: `Create or replace a component. Kinds: ${COMPONENT_KINDS.join(", ")}. Datasets are JSON. Write to "global" for things every block shares (styles, config, helper libraries for api.lib); otherwise it goes to the current block. What a block runs: its private index.html (html: a UI; <link href="x.css"> and <script src="x.js"> pull in other components by name), else its private main.js (script: headless code, the body of an async function).`,
    inputSchema: obj(
      {
        name: { type: "string", description: "e.g. main.js, index.html, app.js, style.css, articles" },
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
    name: "page_block_activate",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description:
      "Ask the user to switch a page block on (Active on pages) so it starts on the web pages its patterns match. Shows the extension's own dialog with the block, its URL patterns and the sites it needs; the user's click there grants Chrome's access to those sites and switches it on. You can't switch it on yourself. Call it once the block is written and its patterns are final (changing the patterns later switches it off again). If the user says no, don't ask again unless they ask you to; they can also switch it on in the block's settings.",
    inputSchema: obj({ block: BLOCK, reason: { type: "string", description: "One short sentence for the user: what the block will do on those pages" } }),
    run: async (args, ctx) => {
      const h = host(ctx);
      const wf = h.get();
      if (wf.untrusted) throw new Error("This workflow was imported: the user reviews its code and clicks Allow scripts first");
      const block = blockOf(h, args.block);
      if (block.location !== "page") throw new Error('This block doesn\'t run on web pages: set its location to "page" first (block_update)');
      if (!block.page) throw new Error('This block has no page settings: set its location to "page" (block_update)');
      if (!blockEntry(block)) throw new Error("This block has nothing to run yet: write its index.html or main.js first");
      if (!h.askPageAccess) throw new Error("Switching page blocks on needs the workflow page");
      const declinedAt = declined.get(block.id);
      if (declinedAt && Date.now() - declinedAt < 60_000) throw new Error("The user just declined: don't ask again unless they ask you to. They can switch it on in the block's settings (Active on pages).");
      const reason = (str(args.reason) ?? "").trim().slice(0, 300);
      const answer = await h.askPageAccess(block.id, reason);
      if (answer === "enabled") {
        declined.delete(block.id);
        return { ok: true, block: block.title, activeOnPages: true, matches: block.page.matches, note: "Switched on: it starts on matching pages (an open page needs a reload, or block_run starts it on the page in front)." };
      }
      declined.set(block.id, Date.now());
      return answer === "no-access"
        ? { ok: false, activeOnPages: false, note: "The user allowed it, but Chrome's access to those sites was not granted, so it stays off. Don't ask again unless they ask you to." }
        : { ok: false, activeOnPages: false, note: "The user said no; it stays off. Don't ask again unless they ask you to." };
    },
  },
  {
    name: "block_run",
    group: "workflow",
    confirm: true,
    defaultEnabled: true,
    description:
      "Run a block now (default: the block this chat is on). A once block opens its start URL, then runs its main.js or shows its index.html until it calls api.done; returns the status, output, logs and, on failure, the error with the component, line and source line, so you can fix it and run again. The logs have an \"error: …\" line for every uncaught error and every failed api call (\"error: api.llm: …\"), even one the block caught and only showed in its UI. A live block is (re)started and keeps running: returns \"ok\" or the errors it reported while starting; block_stop stops it. It runs where it runs now, else at its location; `in` runs it at another location this time (a running block moves there).",
    inputSchema: obj({ block: BLOCK, in: { type: "string", enum: [...RUN_LOCATIONS], description: "canvas, panel or tab: where to run it this time (default: where it runs now, else its location). A page block switched on starts on the open tab its patterns match that the user used last (in is ignored for it unless canvas or panel: there api.page fails)." } }),
    run: async (args, ctx) => {
      const h = host(ctx);
      const block = blockOf(h, args.block);
      if (args.in !== undefined && !isRunLocation(args.in)) throw new Error("in is canvas, panel or tab");
      const r = await h.runBlock(block.id, args.in as BlockLocation | undefined);
      // Error lines cut off with the earlier logs still count.
      const earlier = r.logs.slice(0, -50).filter((l) => l.startsWith("error: ")).slice(-5);
      const logs = { logs: r.logs.slice(-50), ...(earlier.length ? { earlierErrors: earlier } : {}) };
      if (blockMode(block) === "live") return { status: r.status, live: true, report: r.report ?? "ok", ...logs };
      return { status: r.status, input: r.input ?? null, output: r.output ?? null, error: r.error ?? null, ...logs, ms: r.ms };
    },
  },
  {
    name: "block_stop",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Stop a running block (a live block, or a once block waiting for the user).",
    inputSchema: obj({ block: BLOCK }),
    run: (args, ctx) => {
      const h = host(ctx);
      const block = blockOf(h, args.block);
      h.stopBlock(block.id);
      return { ok: true, id: block.id };
    },
  },
  {
    name: "block_preview",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description: "Show a block's UI (index.html with its CSS and scripts) in the App tab without running it (api.done, tools and tabs refuse in a preview). Returns \"ok\" or the errors it reported while loading, each with the component, line and source line. To check what it does (click, type, read the page), write a *.test.js and use run_tests.",
    inputSchema: obj({ block: BLOCK }),
    run: (args, ctx) => {
      const h = host(ctx);
      return h.previewBlock(blockOf(h, args.block).id);
    },
  },
  {
    name: "run_tests",
    group: "workflow",
    // Calls are faked unless a test asks for real ones, and those ask the user themselves.
    confirm: false,
    defaultEnabled: true,
    description:
      "Run workflow tests: the *.test.js script components of a scope (global: the global ones and every block's), or one file, or test code given inline. Tests run blocks off-screen (t.block, then t.click, t.type, t.waitFor, t.text, t.outline for a UI; t.setInput / t.output for its I/O; t.done for a once block's output) and modules (t.module, t.tool) with the api faked (writes thrown away, api.llm and tools answer only what the test mocks; a mocked api.llm still fails where the real one would before the model: a bad argument, an image it can't read, or images for a backend of the block that reads text only). Returns { passed, failed, total, results: [{ file, scope, name, status: pass|fail|error, ms, error, appErrors, logs }] }; each error says the component, line and source line where it happened, so fix that and run again; logs have an \"error: api.<method>: …\" line for every failed api call, even one the code caught.",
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
    name: "var_define",
    group: "workflow",
    confirm: false,
    defaultEnabled: true,
    description:
      "Create a variable, or change its definition. Variables are small named JSON values the workflow uses and the user watches live: key URLs, ids, counters, status. A block's I/O are its variables: io \"input\" (the user types it in the block's Work card, or another block sets it) and io \"output\" (the block writes it; the card shows it live). type says how the card shows and edits it: text, longtext, number, boolean, select (with options), json, image (a file name or data:image URL). kind \"dynamic\" (default) goes back to `initial` each time its block runs (global ones: each time the whole workflow runs); \"persistent\" keeps its value (use it for inputs the user sets once). Blocks read them with api.in / api.vars.get and write them with api.out / api.vars.set; live blocks react with api.vars.watch.",
    inputSchema: obj(
      {
        name: { type: "string", description: "e.g. timezone, text, suggestions, loginUrl, status" },
        kind: { type: "string", enum: [...VARIABLE_KINDS] },
        io: { type: "string", enum: ["input", "output", ""], description: "input or output of its block (\"\" = neither)" },
        type: { type: "string", enum: ["text", "longtext", "number", "boolean", "select", "json", "image"] },
        options: { type: "array", items: { type: "string" }, description: "The choices of a select" },
        initial: { description: "Starting value (JSON); default null" },
        description: { type: "string", description: "What it is, shown to the user (the card's label hint)" },
        scope: SCOPE,
      },
      ["name"],
    ),
    run: (args, ctx) => {
      const h = host(ctx);
      const scope = scopeOf(h, args.scope);
      const def = varDefinition({ ...args, ...(args.io === "" ? { io: null } : {}) });
      const v = defineVar(h.get(), scope, String(args.name ?? ""), def);
      h.commit();
      return { ok: true, name: v.name, kind: v.kind, ...(v.io ? { io: v.io } : {}), ...(v.type ? { type: v.type } : {}), value: v.value, scope: scopeLabel(h.get(), scope) };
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
      return visibleVars(h.get(), scopeOf(h, args.scope)).map(({ variable: v, scope: s }) => ({ name: v.name, kind: v.kind, ...(v.io ? { io: v.io } : {}), ...(v.type ? { type: v.type } : {}), ...(v.options ? { options: v.options } : {}), value: v.value, initial: v.initial, description: v.description, scope: s === GLOBAL ? "global" : "private" }));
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
    description: "List the files (images, audio, PDFs and other binary data) visible from a scope: name, type, size and where each lives. Blocks store them with api.files.save; the user uploads them in the Data tab. You see metadata only, never the bytes.",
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
        "The module bank: JavaScript libraries (three.js, PDF.js, Chart.js…) stored in the extension, and which ones this workflow has active. An active module's global (THREE, pdfjsLib…) is preloaded in every block (also: `await api.module(name)`), and its tools are offered to you and to api.tool().",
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
      description: "Use a module from the bank in this workflow: its global is preloaded in every block, and its tools become available (from your next message).",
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
