// The portable, shareable workflow file (`<name>.workflow.json`): the workflow's steps,
// components and layout, a generated Markdown summary, and what it needs (backends, tools).
// Never keys or settings: backends are named by id only. Files (binary data) are left out; the
// summary lists them so the recipient knows what to add again. Variables travel as definitions
// (name, kind, initial value, description), never their current values. Import is strict and always yields an
// untrusted copy with fresh ids. A step file (`<title>.step.json`) carries one step plus the
// workflow's globals; importing it into a workflow locks that workflow again (see insertImportedStep).

import { checkVarValue, COMPONENT_KINDS, isAppSize, LIMITS, newId, runOrder, validateContent, validateName, VARIABLE_KINDS, type Component, type ComponentKind, type FileMeta, type Step, type ModuleRef, type Variable, type VariableKind, type Workflow } from "./model";
import { MODULE_NAME } from "../../shared/modules";

export const FORMAT = "agent-browser-toolkit/workflow";
export const VERSION = 1;
/** One step on its own (`<title>.step.json`), with the source workflow's globals it may rely on. */
export const STEP_FORMAT = "agent-browser-toolkit/workflow-step";
export const STEP_VERSION = 1;

export interface WorkflowFile {
  format: typeof FORMAT;
  version: typeof VERSION;
  exportedAt: string;
  summary: string;
  requires: { backends: string[]; tools: string[] };
  workflow: PortableWorkflow;
}

export interface StepFile {
  format: typeof STEP_FORMAT;
  version: typeof STEP_VERSION;
  exportedAt: string;
  summary: string;
  requires: { backends: string[]; tools: string[] };
  step: PortableStep;
  globals: PortableComponent[];
  vars?: PortableVar[];
}

/** A parsed step file: a step with a fresh id (the caller places it) and the globals it carried. */
export interface ImportedStep {
  step: Step;
  globals: Component[];
  vars: Variable[];
}

type PortableComponent = Omit<Component, "id" | "updatedAt">;
type PortableVar = Pick<Variable, "name" | "kind" | "initial" | "description">;
type PortableStep = Omit<Step, "components" | "lastRun" | "parentId" | "files" | "vars"> & { components: PortableComponent[]; vars?: PortableVar[] };
type PortableWorkflow = Omit<Workflow, "id" | "untrusted" | "createdAt" | "updatedAt" | "steps" | "globals" | "files" | "vars"> & { globals: PortableComponent[]; vars?: PortableVar[]; steps: PortableStep[] };

const portableComponent = ({ name, kind, content }: Component): PortableComponent => ({ name, kind, content });
const portableVars = (vs: Variable[] | undefined) => (vs?.length ? { vars: vs.map(({ name, kind, initial, description }): PortableVar => ({ name, kind, initial, description })) } : {});

/** Tool names a script calls through api.tool("name", …) or api.callTool("name", …). */
export function toolsUsed(wf: Workflow): string[] {
  const names = new Set<string>();
  const scripts = [...wf.globals, ...wf.steps.flatMap((s) => s.components)].filter((c) => c.kind === "script" || c.kind === "html");
  for (const c of scripts) for (const m of c.content.matchAll(/api\.(?:tool|callTool)\(\s*["'`]([A-Za-z_][\w-]*)["'`]/g)) names.add(m[1]);
  if (wf.steps.some((s) => s.startUrl)) names.add("open_tab");
  return [...names].sort();
}

/** Backend ids the workflow names, plus "default" when some step calls the LLM without one. */
export function backendsUsed(wf: Workflow): string[] {
  const ids = new Set<string>();
  if (wf.defaultBackend) ids.add(wf.defaultBackend);
  for (const s of wf.steps) if (s.backend) ids.add(s.backend);
  return [...ids].sort();
}

function usesLlm(components: Component[]) {
  return components.some((c) => /api\.llm\(|workflowApi\.llm\(/.test(c.content));
}

export function summarize(wf: Workflow): string {
  const lines: string[] = [`# ${wf.name}`, ""];
  if (wf.description) lines.push(wf.description, "");
  let order: Step[];
  try {
    order = runOrder(wf);
  } catch {
    order = wf.steps;
  }
  const list = (cs: Component[]) => (cs.length ? cs.map((c) => `\`${c.name}\` (${c.kind}, ${c.content.length} chars)`).join(", ") : "none");
  const files = (fs: FileMeta[] | undefined) => (fs ?? []).map((f) => `\`${f.name}\` (${f.mime}, ${f.size} bytes)`).join(", ");
  lines.push(`**Global components:** ${list(wf.globals)}`, "");
  if (wf.files?.length) lines.push(`**Global files (not included in this file):** ${files(wf.files)}`, "");
  const vars = (vs: Variable[] | undefined) => (vs ?? []).map((v) => `\`${v.name}\` (${v.kind}${v.description ? `: ${v.description}` : ""})`).join(", ");
  if (wf.vars?.length) lines.push(`**Global variables:** ${vars(wf.vars)}`, "");
  lines.push(`## Steps (run order)`, "");
  order.forEach((s, i) => {
    lines.push(`### ${i + 1}. ${s.title}`);
    if (s.instruction) lines.push("", s.instruction);
    lines.push("");
    if (s.startUrl) lines.push(`- Opens ${s.startUrl} in a new tab`);
    if (s.entry) lines.push(`- Runs \`${s.entry}\``);
    if (s.backend || usesLlm(s.components)) lines.push(`- LLM backend: ${s.backend ?? wf.defaultBackend ?? "the user's default"}`);
    lines.push(`- Components: ${list(s.components)}`);
    if (s.files?.length) lines.push(`- Files (not included in this file): ${files(s.files)}`);
    if (s.vars?.length) lines.push(`- Variables: ${vars(s.vars)}`);
    lines.push("");
  });
  const tools = toolsUsed(wf);
  lines.push(`## Requirements`, "", `- Tools: ${tools.length ? tools.join(", ") : "none"}`, `- Backends: ${backendsUsed(wf).join(", ") || "the user's default"}`);
  if (wf.modules?.length) lines.push(`- Modules (add them to your module bank; code is not included): ${wf.modules.map((m) => `${m.name}${m.version ? ` ${m.version}` : ""}${m.urls?.length ? ` from ${m.urls.join(", ")}` : " (uploaded)"}`).join("; ")}`);
  lines.push("", "Import this file in Agent Browser ToolKit → Workflows → Import. Scripts run only after you review and allow them.");
  return lines.join("\n");
}

function portableStep({ id, title, instruction, position, backend, entry, startUrl, closeTabsAfter, appSize, components, vars }: Step): PortableStep {
  return {
    id,
    title,
    instruction,
    position,
    ...(backend ? { backend } : {}),
    ...(entry ? { entry } : {}),
    ...(startUrl ? { startUrl } : {}),
    ...(closeTabsAfter ? { closeTabsAfter } : {}),
    ...(appSize && appSize !== "panel" ? { appSize } : {}),
    components: components.map(portableComponent),
    ...portableVars(vars),
  };
}

export function exportWorkflow(wf: Workflow): WorkflowFile {
  const workflow: PortableWorkflow = {
    name: wf.name,
    description: wf.description,
    schema: wf.schema,
    view: wf.view,
    ...(wf.defaultBackend ? { defaultBackend: wf.defaultBackend } : {}),
    globals: wf.globals.map(portableComponent),
    ...portableVars(wf.vars),
    steps: wf.steps.map(portableStep),
    edges: wf.edges,
    ...(wf.modules?.length ? { modules: wf.modules } : {}),
  };
  return { format: FORMAT, version: VERSION, exportedAt: new Date().toISOString(), summary: summarize(wf), requires: { backends: backendsUsed(wf), tools: toolsUsed(wf) }, workflow };
}

/** One step, plus the workflow's global components and variables (the step's scripts may use them). */
export function exportStep(wf: Workflow, stepId: string): StepFile {
  const step = wf.steps.find((s) => s.id === stepId);
  if (!step) throw new Error("No such step");
  // Summarize as a one-step workflow so tools, backends and globals are listed the same way.
  const alone: Workflow = { ...wf, name: step.title, description: "", steps: [step], edges: [] };
  const summary = summarize(alone).replace(
    "Import this file in Agent Browser ToolKit → Workflows → Import.",
    `A single step exported from the workflow "${wf.name}". Import it on a workflow canvas with Import step; globals are added only where the name is free.`,
  );
  return {
    format: STEP_FORMAT,
    version: STEP_VERSION,
    exportedAt: new Date().toISOString(),
    summary,
    requires: { backends: backendsUsed(alone), tools: toolsUsed(alone) },
    step: portableStep(step),
    globals: wf.globals.map(portableComponent),
    ...portableVars(wf.vars),
  };
}

const slug = (name: string, fallback: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || fallback;

export function fileName(wf: Workflow): string {
  return `${slug(wf.name, "workflow")}.workflow.json`;
}

export function stepFileName(step: Step): string {
  return `${slug(step.title, "step")}.step.json`;
}

// ---- Import ---------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function only(o: Record<string, unknown>, keys: string[], where: string) {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error(`Unknown field ${extra.map((k) => `"${k}"`).join(", ")} in ${where}`);
}

function str(v: unknown, where: string, max: number, optional = false): string | undefined {
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string") throw new Error(`${where} must be text`);
  if (v.length > max) throw new Error(`${where} is too long`);
  return v;
}

function num(v: unknown, where: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${where} must be a number`);
  return v;
}

function components(v: unknown, where: string): Component[] {
  if (!Array.isArray(v)) throw new Error(`${where} must be a list`);
  if (v.length > LIMITS.componentsPerScope) throw new Error(`${where} has too many components`);
  const seen = new Set<string>();
  return v.map((c, i) => {
    const at = `${where}[${i}]`;
    if (!isObj(c)) throw new Error(`${at} must be an object`);
    only(c, ["name", "kind", "content"], at);
    const nameError = validateName(c.name);
    if (nameError) throw new Error(`${at}: ${nameError}`);
    const name = c.name as string;
    if (seen.has(name)) throw new Error(`${at}: "${name}" appears twice`);
    seen.add(name);
    if (!COMPONENT_KINDS.includes(c.kind as ComponentKind)) throw new Error(`${at}: unknown kind`);
    const content = str(c.content, `${at}.content`, LIMITS.componentBytes)!;
    const contentError = validateContent(c.kind as ComponentKind, content);
    if (contentError) throw new Error(`${at}: ${contentError}`);
    return { id: newId("c_"), name, kind: c.kind as ComponentKind, content, updatedAt: Date.now() };
  });
}

function variables(v: unknown, where: string): Variable[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${where} must be a list`);
  if (v.length > LIMITS.varsPerScope) throw new Error(`${where} has too many variables`);
  const seen = new Set<string>();
  return v.map((x, i) => {
    const at = `${where}[${i}]`;
    if (!isObj(x)) throw new Error(`${at} must be an object`);
    only(x, ["name", "kind", "initial", "description"], at);
    const nameError = validateName(x.name);
    if (nameError) throw new Error(`${at}: ${nameError}`);
    const name = x.name as string;
    if (seen.has(name)) throw new Error(`${at}: "${name}" appears twice`);
    seen.add(name);
    if (!VARIABLE_KINDS.includes(x.kind as VariableKind)) throw new Error(`${at}: kind must be persistent or dynamic`);
    let initial: unknown;
    try {
      initial = checkVarValue(x.initial ?? null);
    } catch (e) {
      throw new Error(`${at}: ${(e as Error).message}`);
    }
    const description = str(x.description ?? "", `${at}.description`, LIMITS.varDescriptionLength)!;
    return { id: newId("v_"), name, kind: x.kind as VariableKind, value: structuredClone(initial), initial, description, updatedAt: Date.now() };
  });
}

const httpUrl = (v: string | undefined, where: string) => {
  if (v === undefined) return undefined;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${where} is not a URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${where} must be an http(s) URL`);
  return v;
};

const backendId = (v: unknown, where: string) => {
  const s = str(v, where, 128, true);
  if (s !== undefined && !/^[A-Za-z0-9_:.\-/]+$/.test(s)) throw new Error(`${where} is not a backend id`);
  return s;
};

/** Module references: names plus where the code came from (https URLs), never code. */
function moduleRefs(v: unknown): ModuleRef[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 50) throw new Error("workflow.modules must be a list of at most 50");
  const seen = new Set<string>();
  return v.map((m, i) => {
    const at = `modules[${i}]`;
    if (!isObj(m)) throw new Error(`${at} must be an object`);
    only(m, ["name", "version", "urls"], at);
    if (typeof m.name !== "string" || !MODULE_NAME.test(m.name)) throw new Error(`${at}.name is not a module name`);
    if (seen.has(m.name)) throw new Error(`${at}: "${m.name}" appears twice`);
    seen.add(m.name);
    const version = str(m.version, `${at}.version`, 64, true);
    let urls: string[] | undefined;
    if (m.urls !== undefined) {
      if (!Array.isArray(m.urls) || m.urls.length > 8) throw new Error(`${at}.urls must be a list of at most 8`);
      urls = m.urls.map((u, j) => {
        const url = httpUrl(str(u, `${at}.urls[${j}]`, 2048), `${at}.urls[${j}]`)!;
        if (!url.startsWith("https:")) throw new Error(`${at}.urls[${j}] must be https`);
        return url;
      });
    }
    return { name: m.name, ...(version ? { version } : {}), ...(urls?.length ? { urls } : {}) };
  });
}

/** One step from a file, with a fresh id. Strict: unknown fields are refused. */
function parseStep(s: unknown, at: string, index: number): { oldId: string; step: Step } {
  if (!isObj(s)) throw new Error(`${at} must be an object`);
  only(s, ["id", "title", "instruction", "position", "backend", "entry", "startUrl", "closeTabsAfter", "appSize", "components", "vars"], at);
  const oldId = str(s.id, `${at}.id`, 64)!;
  const position = isObj(s.position) ? { x: num(s.position.x, `${at}.position.x`), y: num(s.position.y, `${at}.position.y`) } : { x: 360 + index * 320, y: 80 };
  const comps = components(s.components ?? [], `${at}.components`);
  const stepVars = variables(s.vars, `${at}.vars`);
  const entry = str(s.entry, `${at}.entry`, LIMITS.nameLength, true);
  if (entry !== undefined && !comps.some((c) => c.name === entry)) throw new Error(`${at}: entry "${entry}" is not one of its components`);
  if (s.closeTabsAfter !== undefined && typeof s.closeTabsAfter !== "boolean") throw new Error(`${at}.closeTabsAfter must be true or false`);
  if (s.appSize !== undefined && !isAppSize(s.appSize)) throw new Error(`${at}.appSize must be panel, full or tab`);
  const backend = backendId(s.backend, `${at}.backend`);
  const startUrl = httpUrl(str(s.startUrl, `${at}.startUrl`, 2048, true), `${at}.startUrl`);
  return {
    oldId,
    step: {
      id: newId("s_"),
      title: str(s.title, `${at}.title`, LIMITS.titleLength)!,
      instruction: str(s.instruction ?? "", `${at}.instruction`, LIMITS.instructionLength)!,
      position,
      ...(backend ? { backend } : {}),
      ...(entry ? { entry } : {}),
      ...(startUrl ? { startUrl } : {}),
      ...(s.closeTabsAfter ? { closeTabsAfter: true } : {}),
      ...(isAppSize(s.appSize) && s.appSize !== "panel" ? { appSize: s.appSize } : {}),
      components: comps,
      ...(stepVars.length ? { vars: stepVars } : {}),
    },
  };
}

function parseJson(text: string): unknown {
  if (text.length > LIMITS.workflowBytes * 1.5) throw new Error("The file is larger than 20 MB");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The file is not JSON");
  }
}

/** Parse a step file. Throws with a readable reason; the step has a new id and its scripts are untrusted. */
export function importStep(text: string): ImportedStep {
  const raw = parseJson(text);
  if (isObj(raw) && raw.format === FORMAT) throw new Error("This is a whole workflow file: import it from the Workflows list");
  if (!isObj(raw) || raw.format !== STEP_FORMAT) throw new Error("This is not a step file");
  if (raw.version !== STEP_VERSION) throw new Error(`Step file version ${String(raw.version)} is not supported (expected ${STEP_VERSION})`);
  only(raw, ["format", "version", "exportedAt", "summary", "requires", "step", "globals", "vars"], "the file");
  const { step } = parseStep(raw.step, "step", 0);
  return { step, globals: components(raw.globals ?? [], "globals"), vars: variables(raw.vars, "vars") };
}

/** Parse a workflow file. Throws with a readable reason; the result is untrusted with new ids. */
export function importWorkflow(text: string): Workflow {
  const raw = parseJson(text);
  if (isObj(raw) && raw.format === STEP_FORMAT) throw new Error("This is a step file: open a workflow and use Import step");
  if (!isObj(raw) || raw.format !== FORMAT) throw new Error("This is not a workflow file");
  if (raw.version !== VERSION) throw new Error(`Workflow file version ${String(raw.version)} is not supported (expected ${VERSION})`);
  only(raw, ["format", "version", "exportedAt", "summary", "requires", "workflow"], "the file");
  const w = raw.workflow;
  if (!isObj(w)) throw new Error("The file has no workflow");
  only(w, ["name", "description", "schema", "view", "defaultBackend", "globals", "vars", "steps", "edges", "modules"], "workflow");
  if (w.schema !== 1) throw new Error("Unsupported workflow schema");

  const view = isObj(w.view) ? { x: num(w.view.x, "view.x"), y: num(w.view.y, "view.y"), zoom: Math.min(4, Math.max(0.1, num(w.view.zoom, "view.zoom"))) } : { x: 0, y: 0, zoom: 1 };
  if (!Array.isArray(w.steps)) throw new Error("workflow.steps must be a list");
  if (w.steps.length > LIMITS.steps) throw new Error("Too many steps");

  const ids = new Map<string, string>();
  const steps: Step[] = w.steps.map((s, i) => {
    const at = `steps[${i}]`;
    const { oldId, step } = parseStep(s, at, i);
    if (ids.has(oldId)) throw new Error(`${at}: duplicate id`);
    ids.set(oldId, step.id);
    return step;
  });

  if (!Array.isArray(w.edges)) throw new Error("workflow.edges must be a list");
  const edges = w.edges.map((e, i) => {
    if (!isObj(e)) throw new Error(`edges[${i}] must be an object`);
    only(e, ["from", "to"], `edges[${i}]`);
    const from = ids.get(String(e.from));
    const to = ids.get(String(e.to));
    if (!from || !to) throw new Error(`edges[${i}] names a step that isn't in the file`);
    return { from, to };
  });

  const now = Date.now();
  const defaultBackend = backendId(w.defaultBackend, "workflow.defaultBackend");
  const wf: Workflow = {
    id: newId("wf_"),
    name: str(w.name, "workflow.name", LIMITS.titleLength)! || "Imported workflow",
    description: str(w.description ?? "", "workflow.description", LIMITS.instructionLength)!,
    schema: 1,
    createdAt: now,
    updatedAt: now,
    view,
    ...(defaultBackend ? { defaultBackend } : {}),
    globals: components(w.globals ?? [], "globals"),
    ...(() => {
      const vs = variables(w.vars, "vars");
      return vs.length ? { vars: vs } : {};
    })(),
    steps,
    edges,
    ...(() => {
      const mods = moduleRefs(w.modules);
      return mods.length ? { modules: mods } : {};
    })(),
    untrusted: true,
  };
  runOrder(wf); // refuses loops
  return wf;
}
