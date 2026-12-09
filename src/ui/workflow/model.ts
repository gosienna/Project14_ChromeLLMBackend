// Workflow data model: a workflow is one canvas of steps; components (scripts, HTML, CSS,
// datasets, text) live either in the workflow's global scope or privately in one step.
// Pure helpers only (no DOM, no storage), so they are unit-tested directly.
//
// Steps are stored flat. `parentId` is reserved for sub-steps (not built yet): lookups already walk
// a scope chain, so a parent only makes the chain longer.

export const COMPONENT_KINDS = ["script", "html", "css", "dataset", "text"] as const;
export type ComponentKind = (typeof COMPONENT_KINDS)[number];

export interface Component {
  id: string;
  name: string;
  kind: ComponentKind;
  /** Text; datasets hold JSON text. */
  content: string;
  updatedAt: number;
}

/**
 * A binary file (image, audio, PDF…) in a scope. Only this metadata lives in the workflow; the
 * bytes are a Blob in the `files` store (store.ts), keyed by workflow id and file id.
 */
export interface FileMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
  updatedAt: number;
}

/**
 * A named value the workflow uses and the user watches (a URL, an id, a counter, a status).
 * Persistent ones keep their value across runs; dynamic ones go back to `initial` when their step
 * starts (private) or when the whole workflow starts (global). Values are JSON.
 */
export interface Variable {
  id: string;
  name: string;
  kind: VariableKind;
  value: unknown;
  initial: unknown;
  description: string;
  updatedAt: number;
}

export const VARIABLE_KINDS = ["persistent", "dynamic"] as const;
export type VariableKind = (typeof VARIABLE_KINDS)[number];

export interface RunRecord {
  status: "ok" | "error" | "stopped";
  startedAt: number;
  ms: number;
  /** What the step received (api.input). */
  input?: unknown;
  output?: unknown;
  error?: string;
  logs: string[];
}

export interface Step {
  id: string;
  title: string;
  instruction: string;
  position: { x: number; y: number };
  /** Backend id for api.llm() and this step's chat; unset inherits the workflow default. */
  backend?: string;
  /** Name of the script component Run executes. */
  entry?: string;
  /** Opened in a new tab (and made the current tab) before the entry script runs. */
  startUrl?: string;
  /** Close the tabs this step opened when it finishes. */
  closeTabsAfter?: boolean;
  /** Where an app step's app opens when it runs (default "panel"). */
  appSize?: AppSize;
  /** Reserved for sub-steps. */
  parentId?: string;
  components: Component[];
  /** Private files. */
  files?: FileMeta[];
  /** Private variables. */
  vars?: Variable[];
  lastRun?: RunRecord;
}

/**
 * A module-bank module this workflow uses (its apps get the library, its scripts api.module(),
 * its chat the module's tools). Only the reference travels in exports: name, and where the code
 * came from so a recipient can add it to their own bank.
 */
export interface ModuleRef {
  name: string;
  version?: string;
  /** Download URLs, in load order; absent for uploaded modules. */
  urls?: string[];
}

export interface Edge {
  from: string;
  to: string;
}

export interface Workflow {
  id: string;
  name: string;
  description: string;
  schema: 1;
  createdAt: number;
  updatedAt: number;
  view: { x: number; y: number; zoom: number };
  defaultBackend?: string;
  globals: Component[];
  /** Global files. */
  files?: FileMeta[];
  /** Global variables. */
  vars?: Variable[];
  steps: Step[];
  edges: Edge[];
  /** Active module-bank modules. */
  modules?: ModuleRef[];
  /** Imported and not yet confirmed by the user: scripts don't run until they are. */
  untrusted?: boolean;
  /** Auto-run mode: tools its step scripts call, and the chat's step_run and non-workflow tools, run without asking. Never exported or imported. */
  autoRun?: boolean;
}

/** Whether tool prompts are skipped for this workflow: auto-run is on and its scripts are allowed. */
export const autoRuns = (wf: Workflow): boolean => !!wf.autoRun && !wf.untrusted;

/** Names of the modules active in a workflow. */
export const activeModules = (wf: Workflow): string[] => (wf.modules ?? []).map((m) => m.name);

/** Turn a module on (recording where it came from) or off for a workflow. */
export function setModuleActive(wf: Workflow, ref: ModuleRef, on: boolean): void {
  const rest = (wf.modules ?? []).filter((m) => m.name !== ref.name);
  wf.modules = on ? [...rest, ref] : rest;
  if (!wf.modules.length) delete wf.modules;
}

/** "global", or a step id. */
export type Scope = string;
export const GLOBAL = "global";

export const LIMITS = {
  componentBytes: 1_000_000,
  componentsPerScope: 200,
  steps: 100,
  workflowBytes: 20_000_000,
  nameLength: 64,
  titleLength: 200,
  instructionLength: 8000,
  fileBytes: 25_000_000,
  filesPerScope: 200,
  workflowFileBytes: 250_000_000,
  varBytes: 64_000,
  varsPerScope: 100,
  varDescriptionLength: 500,
};

/** Component names: letters, digits, `_`, `-`, `.`; start with a letter or `_` (style.css, index.html, main). */
export const COMPONENT_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

export const newId = (prefix = "") => prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 12);

export function emptyWorkflow(name = "Untitled workflow"): Workflow {
  const now = Date.now();
  return { id: newId("wf_"), name, description: "", schema: 1, createdAt: now, updatedAt: now, view: { x: 0, y: 0, zoom: 1 }, globals: [], steps: [], edges: [] };
}

export function validateName(name: unknown): string | null {
  if (typeof name !== "string" || !COMPONENT_NAME.test(name)) return "Names are letters, digits, _, - or . (max 64), starting with a letter or _";
  return null;
}

/** A reason the component content is invalid, or null. */
export function validateContent(kind: ComponentKind, content: string): string | null {
  if (new TextEncoder().encode(content).length > LIMITS.componentBytes) return "A component is at most 1 MB";
  if (kind === "dataset" && content.trim()) {
    try {
      JSON.parse(content);
    } catch {
      return "A dataset must be JSON";
    }
  }
  return null;
}

export function findStep(wf: Workflow, ref: string | undefined): Step | undefined {
  if (!ref) return undefined;
  const r = ref.trim();
  return wf.steps.find((s) => s.id === r) ?? wf.steps.find((s) => s.title.toLowerCase() === r.toLowerCase()) ?? (/^\d+$/.test(r) ? wf.steps[Number(r) - 1] : undefined);
}

export function requireStep(wf: Workflow, ref: string | undefined): Step {
  const s = findStep(wf, ref);
  if (!s) throw new Error(`No step "${ref}"`);
  return s;
}

/** The components stored in one scope. */
export function scopeComponents(wf: Workflow, scope: Scope): Component[] {
  if (scope === GLOBAL) return wf.globals;
  return requireStep(wf, scope).components;
}

/** Scopes searched from `scope`, nearest first: the step, its ancestors, then global. */
export function scopeChain(wf: Workflow, scope: Scope): Scope[] {
  const chain: Scope[] = [];
  let step = scope === GLOBAL ? undefined : findStep(wf, scope);
  const seen = new Set<string>();
  while (step && !seen.has(step.id)) {
    seen.add(step.id);
    chain.push(step.id);
    step = step.parentId ? wf.steps.find((s) => s.id === step!.parentId) : undefined;
  }
  chain.push(GLOBAL);
  return chain;
}

/** A component visible from `scope` (private first), with the scope it was found in. */
export function resolveComponent(wf: Workflow, scope: Scope, name: string): { component: Component; scope: Scope } | undefined {
  for (const s of scopeChain(wf, scope)) {
    const component = scopeComponents(wf, s).find((c) => c.name === name);
    if (component) return { component, scope: s };
  }
  return undefined;
}

/** Where a running app step's app is shown: the side panel, the whole workflow page, or its own tab. */
export const APP_SIZES = ["panel", "full", "tab"] as const;
export type AppSize = (typeof APP_SIZES)[number];
export const isAppSize = (v: unknown): v is AppSize => (APP_SIZES as readonly unknown[]).includes(v);

/**
 * An app step has its own (private) html component named index.html: running it shows that app,
 * which does the step's work with the user and ends the step with workflowApi.step.done().
 */
export function isAppStep(wf: Workflow, step: Step): boolean {
  const found = resolveComponent(wf, step.id, "index.html");
  return !!found && found.scope === step.id && found.component.kind === "html";
}

/** Script names the step's own html components load with <script src="…">: app code, not step scripts. */
function appScriptNames(step: Step): Set<string> {
  const names = new Set<string>();
  for (const c of step.components) {
    if (c.kind !== "html") continue;
    for (const m of c.content.matchAll(/<script\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1/gi)) names.add(m[2].replace(/^\.\//, ""));
  }
  return names;
}

/** Workflow test files (testing.ts): script components named *.test.js. Never an entry or app code. */
export const isTestName = (name: string) => /\.test\.js$/i.test(name);

/**
 * After `written` was saved in `step`: a step's first script becomes its entry, unless its own html
 * loads it as app code or it is a test file; and html that loads the entry script as app code takes
 * it back out.
 */
export function syncEntry(step: Step, written: Component): void {
  if (written.kind === "script" && !step.entry && !isTestName(written.name) && !appScriptNames(step).has(written.name)) step.entry = written.name;
  else if (written.kind === "html" && step.entry && appScriptNames(step).has(step.entry)) delete step.entry;
}

/** Every component visible from `scope`, nearer scopes shadowing farther ones. */
export function visibleComponents(wf: Workflow, scope: Scope): Array<{ component: Component; scope: Scope }> {
  const out = new Map<string, { component: Component; scope: Scope }>();
  for (const s of scopeChain(wf, scope)) for (const c of scopeComponents(wf, s)) if (!out.has(c.name)) out.set(c.name, { component: c, scope: s });
  return [...out.values()];
}

/** The backend a step uses: its own, an ancestor's, the workflow default, then `fallback`. */
export function resolveBackend(wf: Workflow, scope: Scope, fallback: string): string {
  for (const s of scopeChain(wf, scope)) {
    if (s === GLOBAL) break;
    const b = findStep(wf, s)?.backend;
    if (b) return b;
  }
  return wf.defaultBackend || fallback;
}

/** Create or replace a component in `scope`. Returns it. Throws on invalid input. */
export function writeComponent(wf: Workflow, scope: Scope, name: string, kind: ComponentKind, content: string): Component {
  const nameError = validateName(name);
  if (nameError) throw new Error(nameError);
  if (!COMPONENT_KINDS.includes(kind)) throw new Error(`Kind must be one of ${COMPONENT_KINDS.join(", ")}`);
  const contentError = validateContent(kind, content);
  if (contentError) throw new Error(contentError);
  const list = scopeComponents(wf, scope);
  const existing = list.find((c) => c.name === name);
  if (existing) {
    existing.kind = kind;
    existing.content = content;
    existing.updatedAt = Date.now();
    return existing;
  }
  if (list.length >= LIMITS.componentsPerScope) throw new Error(`A scope holds at most ${LIMITS.componentsPerScope} components`);
  const c: Component = { id: newId("c_"), name, kind, content, updatedAt: Date.now() };
  list.push(c);
  return c;
}

export function deleteComponent(wf: Workflow, scope: Scope, name: string): void {
  const list = scopeComponents(wf, scope);
  const i = list.findIndex((c) => c.name === name);
  if (i < 0) throw new Error(`No component "${name}" in ${scopeLabel(wf, scope)}`);
  list.splice(i, 1);
  if (scope !== GLOBAL) {
    const step = requireStep(wf, scope);
    if (step.entry === name) delete step.entry;
  }
}

export function renameComponent(wf: Workflow, scope: Scope, from: string, to: string): void {
  const nameError = validateName(to);
  if (nameError) throw new Error(nameError);
  const list = scopeComponents(wf, scope);
  const c = list.find((x) => x.name === from);
  if (!c) throw new Error(`No component "${from}"`);
  if (from === to) return;
  if (list.some((x) => x.name === to)) throw new Error(`"${to}" already exists here`);
  c.name = to;
  c.updatedAt = Date.now();
  if (scope !== GLOBAL) {
    const step = requireStep(wf, scope);
    if (step.entry === from) step.entry = to;
  }
}

/** Move a component between scopes (make global / make private). */
export function moveComponent(wf: Workflow, from: Scope, to: Scope, name: string): void {
  if (from === to) return;
  const src = scopeComponents(wf, from);
  const dst = scopeComponents(wf, to);
  const i = src.findIndex((c) => c.name === name);
  if (i < 0) throw new Error(`No component "${name}"`);
  if (dst.some((c) => c.name === name)) throw new Error(`"${name}" already exists in ${scopeLabel(wf, to)}`);
  if (dst.length >= LIMITS.componentsPerScope) throw new Error(`A scope holds at most ${LIMITS.componentsPerScope} components`);
  dst.push(src.splice(i, 1)[0]);
}

export function addStep(wf: Workflow, init: { title?: string; instruction?: string; after?: string; position?: { x: number; y: number } } = {}): Step {
  if (wf.steps.length >= LIMITS.steps) throw new Error(`A workflow holds at most ${LIMITS.steps} steps`);
  const after = init.after ? requireStep(wf, init.after) : wf.steps.at(-1);
  const position = init.position ?? (after ? { x: after.position.x + 320, y: after.position.y } : { x: 360, y: 80 });
  const step: Step = {
    id: newId("s_"),
    title: (init.title ?? `Step ${wf.steps.length + 1}`).slice(0, LIMITS.titleLength),
    instruction: (init.instruction ?? "").slice(0, LIMITS.instructionLength),
    position,
    components: [],
  };
  const at = after ? wf.steps.indexOf(after) + 1 : wf.steps.length;
  wf.steps.splice(at, 0, step);
  // Chain it after `after` when that was the end of a chain.
  if (after && !wf.edges.some((e) => e.from === after.id)) wf.edges.push({ from: after.id, to: step.id });
  return step;
}

/**
 * Adds a step from a step file: after the last step (not linked to it), plus the globals and
 * global variables it carried whose names are free; existing ones are kept. The imported scripts
 * haven't been reviewed, so the whole workflow is untrusted again until the user allows scripts.
 */
export function insertImportedStep(
  wf: Workflow,
  imported: { step: Step; globals: Component[]; vars: Variable[] },
  position?: { x: number; y: number },
): { step: Step; addedGlobals: string[]; skippedGlobals: string[]; addedVars: string[]; skippedVars: string[] } {
  if (wf.steps.length >= LIMITS.steps) throw new Error(`A workflow holds at most ${LIMITS.steps} steps`);
  const last = wf.steps.at(-1);
  const step: Step = { ...imported.step, position: position ?? (last ? { x: last.position.x + 320, y: last.position.y } : { x: 360, y: 80 }) };
  const addedGlobals: string[] = [];
  const skippedGlobals: string[] = [];
  for (const c of imported.globals) {
    if (wf.globals.some((g) => g.name === c.name) || wf.globals.length >= LIMITS.componentsPerScope) skippedGlobals.push(c.name);
    else {
      wf.globals.push(c);
      addedGlobals.push(c.name);
    }
  }
  const addedVars: string[] = [];
  const skippedVars: string[] = [];
  for (const v of imported.vars) {
    const vars = (wf.vars ??= []);
    if (vars.some((x) => x.name === v.name) || vars.length >= LIMITS.varsPerScope) skippedVars.push(v.name);
    else {
      vars.push(v);
      addedVars.push(v.name);
    }
  }
  if (wf.vars && !wf.vars.length) delete wf.vars;
  wf.steps.push(step);
  wf.untrusted = true;
  return { step, addedGlobals, skippedGlobals, addedVars, skippedVars };
}

export function removeStep(wf: Workflow, id: string): void {
  const step = requireStep(wf, id);
  // Keep the chain connected through the removed step.
  const ins = wf.edges.filter((e) => e.to === step.id).map((e) => e.from);
  const outs = wf.edges.filter((e) => e.from === step.id).map((e) => e.to);
  wf.edges = wf.edges.filter((e) => e.from !== step.id && e.to !== step.id);
  for (const a of ins) for (const b of outs) addEdge(wf, a, b, true);
  wf.steps = wf.steps.filter((s) => s.id !== step.id);
  for (const s of wf.steps) if (s.parentId === step.id) delete s.parentId;
}

/** Add `from → to`. Refuses self-loops, duplicates and cycles (unless `quiet`, which just skips them). */
export function addEdge(wf: Workflow, from: string, to: string, quiet = false): boolean {
  const fail = (msg: string) => {
    if (quiet) return false;
    throw new Error(msg);
  };
  if (from === to) return fail("A step can't run after itself");
  if (wf.edges.some((e) => e.from === from && e.to === to)) return fail("Those steps are already connected");
  if (reaches(wf, to, from)) return fail("That would make a loop");
  wf.edges.push({ from, to });
  return true;
}

export function removeEdge(wf: Workflow, from: string, to: string): void {
  wf.edges = wf.edges.filter((e) => !(e.from === from && e.to === to));
}

function reaches(wf: Workflow, start: string, target: string): boolean {
  const stack = [start];
  const seen = new Set<string>();
  while (stack.length) {
    const n = stack.pop()!;
    if (n === target) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const e of wf.edges) if (e.from === n) stack.push(e.to);
  }
  return false;
}

/** Steps in run order: a topological order over the edges, ties broken by list order. Throws on a cycle. */
export function runOrder(wf: Workflow): Step[] {
  const indeg = new Map(wf.steps.map((s) => [s.id, 0]));
  const edges = wf.edges.filter((e) => indeg.has(e.from) && indeg.has(e.to));
  for (const e of edges) indeg.set(e.to, indeg.get(e.to)! + 1);
  const order: Step[] = [];
  const ready = wf.steps.filter((s) => indeg.get(s.id) === 0);
  while (ready.length) {
    const s = ready.shift()!;
    order.push(s);
    for (const e of edges) {
      if (e.from !== s.id) continue;
      const d = indeg.get(e.to)! - 1;
      indeg.set(e.to, d);
      if (d === 0) {
        // Keep list order among the steps that become ready.
        const next = wf.steps.find((x) => x.id === e.to)!;
        const at = ready.findIndex((r) => wf.steps.indexOf(r) > wf.steps.indexOf(next));
        ready.splice(at < 0 ? ready.length : at, 0, next);
      }
    }
  }
  if (order.length !== wf.steps.length) throw new Error("The steps' connections form a loop");
  return order;
}

/** The steps whose output feeds `stepId` (direct predecessors), in list order. */
export function predecessors(wf: Workflow, stepId: string): Step[] {
  const ids = new Set(wf.edges.filter((e) => e.to === stepId).map((e) => e.from));
  return wf.steps.filter((s) => ids.has(s.id));
}

export function scopeLabel(wf: Workflow, scope: Scope): string {
  if (scope === GLOBAL) return "global";
  const s = findStep(wf, scope);
  return s ? `step "${s.title}"` : `step ${scope}`;
}

export function workflowBytes(wf: Workflow): number {
  return new TextEncoder().encode(JSON.stringify(wf)).length;
}

export function checkSize(wf: Workflow): void {
  if (workflowBytes(wf) > LIMITS.workflowBytes) throw new Error("The workflow is larger than 20 MB");
}

// ---- Files ----------------------------------------------------------------------

/** The files stored in one scope (the list is created on first use). */
export function scopeFiles(wf: Workflow, scope: Scope): FileMeta[] {
  if (scope === GLOBAL) return (wf.files ??= []);
  const step = requireStep(wf, scope);
  return (step.files ??= []);
}

/** Every file in the workflow, with its scope. */
export function allFiles(wf: Workflow): Array<{ file: FileMeta; scope: Scope }> {
  return [...(wf.files ?? []).map((file) => ({ file, scope: GLOBAL })), ...wf.steps.flatMap((s) => (s.files ?? []).map((file) => ({ file, scope: s.id })))];
}

/** A file visible from `scope` (private first), with the scope it was found in. */
export function resolveFile(wf: Workflow, scope: Scope, name: string): { file: FileMeta; scope: Scope } | undefined {
  for (const s of scopeChain(wf, scope)) {
    const file = (s === GLOBAL ? wf.files : findStep(wf, s)?.files)?.find((f) => f.name === name);
    if (file) return { file, scope: s };
  }
  return undefined;
}

/** Every file visible from `scope`, nearer scopes shadowing farther ones. */
export function visibleFiles(wf: Workflow, scope: Scope): Array<{ file: FileMeta; scope: Scope }> {
  const out = new Map<string, { file: FileMeta; scope: Scope }>();
  for (const s of scopeChain(wf, scope)) for (const f of (s === GLOBAL ? wf.files : findStep(wf, s)?.files) ?? []) if (!out.has(f.name)) out.set(f.name, { file: f, scope: s });
  return [...out.values()];
}

export function totalFileBytes(wf: Workflow): number {
  return allFiles(wf).reduce((n, { file }) => n + file.size, 0);
}

/**
 * Create or replace a file's metadata in `scope` (the caller stores the bytes under the returned
 * id). Throws on a bad name or a size/count limit.
 */
export function upsertFileMeta(wf: Workflow, scope: Scope, name: string, mime: string, size: number): FileMeta {
  const nameError = validateName(name);
  if (nameError) throw new Error(nameError);
  if (size > LIMITS.fileBytes) throw new Error(`A file is at most ${LIMITS.fileBytes / 1_000_000} MB`);
  const list = scopeFiles(wf, scope);
  const existing = list.find((f) => f.name === name);
  if (totalFileBytes(wf) - (existing?.size ?? 0) + size > LIMITS.workflowFileBytes) throw new Error(`A workflow's files are at most ${LIMITS.workflowFileBytes / 1_000_000} MB in all`);
  if (existing) {
    Object.assign(existing, { mime, size, updatedAt: Date.now() });
    return existing;
  }
  if (list.length >= LIMITS.filesPerScope) throw new Error(`A scope holds at most ${LIMITS.filesPerScope} files`);
  const f: FileMeta = { id: newId("f_"), name, mime, size, updatedAt: Date.now() };
  list.push(f);
  return f;
}

/** Remove a file's metadata; returns it so the caller can delete the bytes. */
export function removeFileMeta(wf: Workflow, scope: Scope, name: string): FileMeta {
  const list = scopeFiles(wf, scope);
  const i = list.findIndex((f) => f.name === name);
  if (i < 0) throw new Error(`No file "${name}" in ${scopeLabel(wf, scope)}`);
  return list.splice(i, 1)[0];
}

export function renameFile(wf: Workflow, scope: Scope, from: string, to: string): void {
  const nameError = validateName(to);
  if (nameError) throw new Error(nameError);
  const list = scopeFiles(wf, scope);
  const f = list.find((x) => x.name === from);
  if (!f) throw new Error(`No file "${from}"`);
  if (from === to) return;
  if (list.some((x) => x.name === to)) throw new Error(`"${to}" already exists here`);
  f.name = to;
  f.updatedAt = Date.now();
}

/** Move a file between scopes (make global / make private). The bytes stay under the same id. */
export function moveFile(wf: Workflow, from: Scope, to: Scope, name: string): void {
  if (from === to) return;
  const src = scopeFiles(wf, from);
  const dst = scopeFiles(wf, to);
  const i = src.findIndex((f) => f.name === name);
  if (i < 0) throw new Error(`No file "${name}"`);
  if (dst.some((f) => f.name === name)) throw new Error(`"${name}" already exists in ${scopeLabel(wf, to)}`);
  if (dst.length >= LIMITS.filesPerScope) throw new Error(`A scope holds at most ${LIMITS.filesPerScope} files`);
  dst.push(src.splice(i, 1)[0]);
}

// ---- Variables ------------------------------------------------------------------

export function scopeVars(wf: Workflow, scope: Scope): Variable[] {
  if (scope === GLOBAL) return (wf.vars ??= []);
  const step = requireStep(wf, scope);
  return (step.vars ??= []);
}

const varsIn = (wf: Workflow, scope: Scope) => (scope === GLOBAL ? wf.vars : findStep(wf, scope)?.vars) ?? [];

/** A variable visible from `scope` (private first), with the scope it was found in. */
export function resolveVar(wf: Workflow, scope: Scope, name: string): { variable: Variable; scope: Scope } | undefined {
  for (const s of scopeChain(wf, scope)) {
    const variable = varsIn(wf, s).find((v) => v.name === name);
    if (variable) return { variable, scope: s };
  }
  return undefined;
}

/** Every variable visible from `scope`, nearer scopes shadowing farther ones. */
export function visibleVars(wf: Workflow, scope: Scope): Array<{ variable: Variable; scope: Scope }> {
  const out = new Map<string, { variable: Variable; scope: Scope }>();
  for (const s of scopeChain(wf, scope)) for (const v of varsIn(wf, s)) if (!out.has(v.name)) out.set(v.name, { variable: v, scope: s });
  return [...out.values()];
}

/** The value as JSON, checked for size. Throws for values JSON can't hold (functions, cycles, undefined). */
export function checkVarValue(value: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new Error("A variable holds JSON: text, numbers, true/false, null, lists and objects");
  }
  if (text === undefined) throw new Error("A variable holds JSON: text, numbers, true/false, null, lists and objects");
  if (new TextEncoder().encode(text).length > LIMITS.varBytes) throw new Error(`A variable's value is at most ${LIMITS.varBytes / 1000} KB (use a dataset or a file for more)`);
  // Store the JSON form, so what's stored is what scripts and the export see.
  return JSON.parse(text);
}

/**
 * Create a variable in `scope`, or change an existing one's definition (kind, initial value,
 * description; unset options keep theirs). A new variable starts at its initial value.
 */
export function defineVar(wf: Workflow, scope: Scope, name: string, opts: { kind?: VariableKind; initial?: unknown; description?: string } = {}): Variable {
  const nameError = validateName(name);
  if (nameError) throw new Error(nameError);
  if (opts.kind !== undefined && !VARIABLE_KINDS.includes(opts.kind)) throw new Error(`Kind must be ${VARIABLE_KINDS.join(" or ")}`);
  const initial = opts.initial === undefined ? undefined : checkVarValue(opts.initial);
  const description = opts.description === undefined ? undefined : String(opts.description).slice(0, LIMITS.varDescriptionLength);
  const list = scopeVars(wf, scope);
  const existing = list.find((v) => v.name === name);
  if (existing) {
    if (opts.kind) existing.kind = opts.kind;
    if (initial !== undefined) existing.initial = initial;
    if (description !== undefined) existing.description = description;
    existing.updatedAt = Date.now();
    return existing;
  }
  if (list.length >= LIMITS.varsPerScope) throw new Error(`A scope holds at most ${LIMITS.varsPerScope} variables`);
  const v: Variable = { id: newId("v_"), name, kind: opts.kind ?? "dynamic", value: initial ?? null, initial: initial ?? null, description: description ?? "", updatedAt: Date.now() };
  list.push(v);
  return v;
}

/**
 * Set a variable's value where its name resolves from `scope` (private first); an unknown name
 * becomes a new dynamic variable in `scope`.
 */
export function setVar(wf: Workflow, scope: Scope, name: string, value: unknown): { variable: Variable; scope: Scope; created: boolean } {
  const checked = checkVarValue(value);
  const found = resolveVar(wf, scope, name);
  if (found) {
    found.variable.value = checked;
    found.variable.updatedAt = Date.now();
    return { ...found, created: false };
  }
  const variable = defineVar(wf, scope, name, { kind: "dynamic" });
  variable.value = checked;
  return { variable, scope, created: true };
}

export function deleteVar(wf: Workflow, scope: Scope, name: string): Variable {
  const list = scopeVars(wf, scope);
  const i = list.findIndex((v) => v.name === name);
  if (i < 0) throw new Error(`No variable "${name}" in ${scopeLabel(wf, scope)}`);
  return list.splice(i, 1)[0];
}

export function moveVar(wf: Workflow, from: Scope, to: Scope, name: string): void {
  if (from === to) return;
  const src = scopeVars(wf, from);
  const dst = scopeVars(wf, to);
  const i = src.findIndex((v) => v.name === name);
  if (i < 0) throw new Error(`No variable "${name}"`);
  if (dst.some((v) => v.name === name)) throw new Error(`"${name}" already exists in ${scopeLabel(wf, to)}`);
  if (dst.length >= LIMITS.varsPerScope) throw new Error(`A scope holds at most ${LIMITS.varsPerScope} variables`);
  dst.push(src.splice(i, 1)[0]);
}

/** Put a scope's dynamic variables back to their initial values. Returns how many changed. */
export function resetVars(wf: Workflow, scope: Scope): number {
  let n = 0;
  for (const v of varsIn(wf, scope)) {
    if (v.kind !== "dynamic") continue;
    if (JSON.stringify(v.value) === JSON.stringify(v.initial)) continue;
    v.value = structuredClone(v.initial);
    v.updatedAt = Date.now();
    n++;
  }
  return n;
}

/** A short one-line preview of a value, for cards, tables and the model's overview. */
export function previewValue(value: unknown, max = 80): string {
  const text = typeof value === "string" ? JSON.stringify(value) : (JSON.stringify(value) ?? "null");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
