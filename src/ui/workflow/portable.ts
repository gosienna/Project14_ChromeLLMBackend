// The portable, shareable workflow file (`<name>.workflow.json`): the workflow's blocks,
// components and layout, a generated Markdown summary, and what it needs (backends, tools).
// Never keys or settings: backends are named by id only. Files (binary data) are left out; the
// summary lists them so the recipient knows what to add again. Variables travel as definitions
// (name, kind, I/O, type, initial value, description), never their current values. Import is
// strict and always yields an untrusted copy with fresh ids. A block file (`<title>.block.json`)
// carries one block plus the workflow's globals; importing it into a workflow locks that workflow
// again (see insertImportedBlocks). Version 1 files (steps) are read and converted (model.migrate).

import { checkPageConfig, describeMatches } from "../../shared/page-blocks";
import { checkLlmRoles, visibleLlmRoles, type LlmRoles } from "./model";
import { BLOCK_MODES, BLOCK_UIS, blockEntry, clampUiSize, isBlockLocation, isRunLocation, blockMode, checkVarValue, COMPONENT_KINDS, LIMITS, migrate, newId, runOrder, typeError, validateContent, validateName, VAR_IOS, VAR_TYPES, VARIABLE_KINDS, type Block, type BlockMode, type BlockUi, type Component, type ComponentKind, type Edge, type FileMeta, type ModuleRef, type Variable, type VariableKind, type VarIo, type VarType, type Workflow } from "./model";
import { MODULE_NAME } from "../../shared/modules";
import { skillRefs } from "../../shared/skills";
import { isAppIcon } from "./app-meta";

export const FORMAT = "agent-browser-toolkit/workflow";
export const VERSION = 2;
/** One block on its own (`<title>.block.json`), with the source workflow's globals it may rely on. */
export const BLOCK_FORMAT = "agent-browser-toolkit/workflow-block";
export const BLOCK_VERSION = 2;
/** Version 1 single-step files, still imported. */
export const STEP_FORMAT_V1 = "agent-browser-toolkit/workflow-step";

export interface WorkflowFile {
  format: typeof FORMAT;
  version: typeof VERSION;
  exportedAt: string;
  summary: string;
  requires: { backends: string[]; tools: string[] };
  workflow: PortableWorkflow;
}

export interface BlockFile {
  format: typeof BLOCK_FORMAT;
  version: typeof BLOCK_VERSION;
  exportedAt: string;
  summary: string;
  requires: { backends: string[]; tools: string[] };
  block: PortableBlock;
  globals: PortableComponent[];
  vars?: PortableVar[];
}

/**
 * A parsed block file: blocks with fresh ids (the caller places them) and the globals it carried.
 * One block, or two from a version 1 step with both a script and an app (connected by `edges`).
 */
export interface ImportedBlock {
  blocks: Block[];
  edges: Edge[];
  globals: Component[];
  vars: Variable[];
}

type PortableComponent = Omit<Component, "id" | "updatedAt">;
type PortableVar = Pick<Variable, "name" | "kind" | "initial" | "description" | "io" | "type" | "options">;
type PortableBlock = Omit<Block, "components" | "lastRun" | "parentId" | "files" | "vars"> & { components: PortableComponent[]; vars?: PortableVar[] };
type PortableWorkflow = Omit<Workflow, "id" | "untrusted" | "backendsReviewed" | "createdAt" | "updatedAt" | "blocks" | "globals" | "files" | "vars"> & { globals: PortableComponent[]; vars?: PortableVar[]; blocks: PortableBlock[] };

const portableComponent = ({ name, kind, content }: Component): PortableComponent => ({ name, kind, content });
const portableVars = (vs: Variable[] | undefined) =>
  vs?.length
    ? { vars: vs.map(({ name, kind, initial, description, io, type, options }): PortableVar => ({ name, kind, initial, description, ...(io ? { io } : {}), ...(type ? { type } : {}), ...(options?.length ? { options } : {}) })) }
    : {};

/** Tool names a block calls through api.tool("name", …) or api.callTool("name", …). */
export function toolsUsed(wf: Workflow): string[] {
  const names = new Set<string>();
  const scripts = [...wf.globals, ...wf.blocks.flatMap((s) => s.components)].filter((c) => c.kind === "script" || c.kind === "html");
  for (const c of scripts) for (const m of c.content.matchAll(/api\.(?:tool|callTool)\(\s*["'`]([A-Za-z_][\w-]*)["'`]/g)) names.add(m[1]);
  if (wf.blocks.some((s) => s.startUrl)) names.add("open_tab");
  return [...names].sort();
}

/** Backend ids the workflow names, plus "default" when some block calls the LLM without one. */
export function backendsUsed(wf: Workflow): string[] {
  const ids = new Set<string>();
  if (wf.defaultBackend) ids.add(wf.defaultBackend);
  for (const id of Object.values(wf.llms ?? {})) ids.add(id);
  for (const s of wf.blocks) {
    if (s.backend) ids.add(s.backend);
    for (const id of Object.values(s.llms ?? {})) ids.add(id);
  }
  return [...ids].sort();
}

function usesLlm(components: Component[]) {
  return components.some((c) => /api\.llm\(/.test(c.content));
}

export function summarize(wf: Workflow): string {
  const lines: string[] = [`# ${wf.name}`, ""];
  if (wf.description) lines.push(wf.description, "");
  let order: Block[];
  try {
    order = runOrder(wf);
  } catch {
    order = wf.blocks;
  }
  const list = (cs: Component[]) => (cs.length ? cs.map((c) => `\`${c.name}\` (${c.kind}, ${c.content.length} chars)`).join(", ") : "none");
  const files = (fs: FileMeta[] | undefined) => (fs ?? []).map((f) => `\`${f.name}\` (${f.mime}, ${f.size} bytes)`).join(", ");
  lines.push(`**Global components:** ${list(wf.globals)}`, "");
  if (wf.files?.length) lines.push(`**Global files (not included in this file):** ${files(wf.files)}`, "");
  const vars = (vs: Variable[] | undefined) => (vs ?? []).map((v) => `\`${v.name}\` (${[v.io, v.type, v.kind].filter(Boolean).join(", ")}${v.description ? `: ${v.description}` : ""})`).join(", ");
  if (wf.vars?.length) lines.push(`**Global variables:** ${vars(wf.vars)}`, "");
  lines.push(`## Blocks (run order)`, "");
  order.forEach((s, i) => {
    lines.push(`### ${i + 1}. ${s.title}`);
    if (s.instruction) lines.push("", s.instruction);
    lines.push("");
    if (s.startUrl) lines.push(`- Opens ${s.startUrl} in a new tab`);
    if (s.location === "page" && s.page) lines.push(`- Runs on web pages: ${describeMatches(s.page.matches)}`);
    const entry = blockEntry(s);
    lines.push(`- ${blockMode(s) === "live" ? "Live (keeps running until stopped)" : "Runs once"}${entry ? `: ${entry.kind === "html" ? "shows" : "runs"} \`${entry.name}\`` : ""}`);
    if (s.backend || usesLlm(s.components)) lines.push(`- LLM backend: ${s.backend ?? wf.defaultBackend ?? "the user's default"}`);
    const roles = visibleLlmRoles(wf, s.id);
    if (roles.length) lines.push(`- LLM roles: ${roles.map((r) => `${r.role} → ${r.id}`).join(", ")}`);
    lines.push(`- Components: ${list(s.components)}`);
    if (s.skills?.length) lines.push(`- Skills: ${s.skills.join(", ")}`);
    if (s.files?.length) lines.push(`- Files (not included in this file): ${files(s.files)}`);
    if (s.vars?.length) lines.push(`- Variables: ${vars(s.vars)}`);
    lines.push("");
  });
  const tools = toolsUsed(wf);
  lines.push(`## Requirements`, "", `- Tools: ${tools.length ? tools.join(", ") : "none"}`, `- Backends: ${backendsUsed(wf).join(", ") || "the user's default"}`);
  const skills = [...new Set(wf.blocks.flatMap((b) => b.skills ?? []))];
  if (skills.length) lines.push(`- Skills (add them to your skill bank; not included): ${skills.join(", ")}`);
  if (wf.modules?.length) lines.push(`- Modules (add them to your module bank; code is not included): ${wf.modules.map((m) => `${m.name}${m.version ? ` ${m.version}` : ""}${m.urls?.length ? ` from ${m.urls.join(", ")}` : " (uploaded)"}`).join("; ")}`);
  lines.push("", "Import this file in Chrome LLM platform → Workflows → Import. Scripts run only after you review and allow them.");
  return lines.join("\n");
}

function portableBlock({ id, title, instruction, position, backend, llms, mode, ui, location, uiSize, startUrl, closeTabsAfter, skills, page, components, vars }: Block): PortableBlock {
  return {
    id,
    title,
    instruction,
    position,
    ...(backend ? { backend } : {}),
    ...(llms && Object.keys(llms).length ? { llms } : {}),
    ...(mode === "live" ? { mode } : {}),
    ...(ui ? { ui } : {}),
    ...(location ? { location } : {}),
    ...(uiSize ? { uiSize } : {}),
    ...(startUrl ? { startUrl } : {}),
    ...(closeTabsAfter ? { closeTabsAfter } : {}),
    ...(skills?.length ? { skills } : {}),
    // The user's "Active on pages" switch stays home, like auto-run.
    ...(page ? { page: { matches: page.matches, ...(page.start ? { start: page.start } : {}), ...(page.surface ? { surface: page.surface } : {}) } } : {}),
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
    ...(wf.llms && Object.keys(wf.llms).length ? { llms: wf.llms } : {}),
    ...(wf.blockLocation ? { blockLocation: wf.blockLocation } : {}),
    globals: wf.globals.map(portableComponent),
    ...portableVars(wf.vars),
    blocks: wf.blocks.map(portableBlock),
    edges: wf.edges,
    ...(wf.modules?.length ? { modules: wf.modules } : {}),
    ...(wf.app && (wf.app.icon || wf.app.mainBlock) ? { app: { ...(wf.app.icon ? { icon: wf.app.icon } : {}), ...(wf.app.mainBlock ? { mainBlock: wf.app.mainBlock } : {}) } } : {}),
  };
  return { format: FORMAT, version: VERSION, exportedAt: new Date().toISOString(), summary: summarize(wf), requires: { backends: backendsUsed(wf), tools: toolsUsed(wf) }, workflow };
}

/**
 * What a workflow's file says about it, as one string: the exported workflow without its canvas
 * view (panning isn't an edit). Equal strings mean nothing a file carries changed.
 */
export function contentKey(wf: Workflow): string {
  const { view: _view, ...rest } = exportWorkflow(wf).workflow;
  return JSON.stringify(rest);
}

/** One block, plus the workflow's global components and variables (the block's scripts may use them). */
export function exportBlock(wf: Workflow, blockId: string): BlockFile {
  const block = wf.blocks.find((s) => s.id === blockId);
  if (!block) throw new Error("No such block");
  // The workflow's roles it inherits travel with it, as its own (a block file has no workflow).
  const roles = visibleLlmRoles(wf, block.id);
  const own: Block = roles.length ? { ...block, llms: Object.fromEntries(roles.map((r) => [r.role, r.id])) } : block;
  // Summarize as a one-block workflow so tools, backends and globals are listed the same way.
  const alone: Workflow = { ...wf, name: block.title, description: "", llms: undefined, blocks: [own], edges: [] };
  const summary = summarize(alone).replace(
    "Import this file in Chrome LLM platform → Workflows → Import.",
    `A single block exported from the workflow "${wf.name}". Import it on a workflow canvas with Import block; globals are added only where the name is free.`,
  );
  return {
    format: BLOCK_FORMAT,
    version: BLOCK_VERSION,
    exportedAt: new Date().toISOString(),
    summary,
    requires: { backends: backendsUsed(alone), tools: toolsUsed(alone) },
    block: portableBlock(own),
    globals: wf.globals.map(portableComponent),
    ...portableVars(wf.vars),
  };
}

const slug = (name: string, fallback: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || fallback;

export function fileName(wf: Workflow): string {
  return `${slug(wf.name, "workflow")}.workflow.json`;
}

export function blockFileName(block: Block): string {
  return `${slug(block.title, "block")}.block.json`;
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
    only(x, ["name", "kind", "initial", "description", "io", "type", "options"], at);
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
    if (x.io !== undefined && !VAR_IOS.includes(x.io as VarIo)) throw new Error(`${at}.io must be input or output`);
    if (x.type !== undefined && !VAR_TYPES.includes(x.type as VarType)) throw new Error(`${at}.type is not a variable type`);
    let options: string[] | undefined;
    if (x.options !== undefined) {
      if (!Array.isArray(x.options) || x.options.length > 50 || x.options.some((o) => typeof o !== "string" || o.length > 200)) throw new Error(`${at}.options must be a list of texts`);
      options = x.options as string[];
    }
    const bad = typeError(initial, x.type as VarType | undefined, options);
    if (bad) throw new Error(`${at}: the initial value ${bad}`);
    return {
      id: newId("v_"),
      name,
      kind: x.kind as VariableKind,
      value: structuredClone(initial),
      initial,
      description,
      updatedAt: Date.now(),
      ...(x.io ? { io: x.io as VarIo } : {}),
      ...(x.type ? { type: x.type as VarType } : {}),
      ...(options?.length ? { options } : {}),
    };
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

/** LLM roles: names and backend ids only. */
function llmRoles(v: unknown, where: string): LlmRoles | undefined {
  if (v === undefined) return undefined;
  const roles = checkLlmRoles(v, where);
  for (const [name, id] of Object.entries(roles)) backendId(id, `${where}.${name}`);
  return Object.keys(roles).length ? roles : undefined;
}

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

/** Fields of a block in a file, by format version (version 1 steps had entry and appSize). */
const BLOCK_FIELDS: Record<1 | 2, string[]> = {
  1: ["id", "title", "instruction", "position", "backend", "entry", "startUrl", "closeTabsAfter", "appSize", "components", "vars"],
  // hideInWork and tile (Work mode, now gone) are read and dropped.
  2: ["id", "title", "instruction", "position", "backend", "llms", "mode", "ui", "location", "uiSize", "hideInWork", "tile", "startUrl", "closeTabsAfter", "skills", "page", "components", "vars"],
};

/**
 * One block from a file, with a fresh id. Strict: unknown fields are refused. A version 1 step
 * keeps `entry` (checked against its components) for migrate() to convert.
 */
function parseBlock(s: unknown, at: string, index: number, version: 1 | 2): { oldId: string; block: Block & { entry?: string } } {
  if (!isObj(s)) throw new Error(`${at} must be an object`);
  only(s, BLOCK_FIELDS[version], at);
  const oldId = str(s.id, `${at}.id`, 64)!;
  const position = isObj(s.position) ? { x: num(s.position.x, `${at}.position.x`), y: num(s.position.y, `${at}.position.y`) } : { x: 360 + index * 320, y: 80 };
  const comps = components(s.components ?? [], `${at}.components`);
  const blockVars = variables(s.vars, `${at}.vars`);
  if (s.closeTabsAfter !== undefined && typeof s.closeTabsAfter !== "boolean") throw new Error(`${at}.closeTabsAfter must be true or false`);
  const backend = backendId(s.backend, `${at}.backend`);
  const startUrl = httpUrl(str(s.startUrl, `${at}.startUrl`, 2048, true), `${at}.startUrl`);
  const block: Block & { entry?: string } = {
    id: newId("s_"),
    title: str(s.title, `${at}.title`, LIMITS.titleLength)!,
    instruction: str(s.instruction ?? "", `${at}.instruction`, LIMITS.instructionLength)!,
    position,
    ...(backend ? { backend } : {}),
    ...(startUrl ? { startUrl } : {}),
    ...(s.closeTabsAfter ? { closeTabsAfter: true } : {}),
    components: comps,
    ...(blockVars.length ? { vars: blockVars } : {}),
  };
  if (version === 1) {
    const entry = str(s.entry, `${at}.entry`, LIMITS.nameLength, true);
    if (entry !== undefined && !comps.some((c) => c.name === entry)) throw new Error(`${at}: entry "${entry}" is not one of its components`);
    if (entry) block.entry = entry;
    return { oldId, block };
  }
  if (s.mode !== undefined && !BLOCK_MODES.includes(s.mode as BlockMode)) throw new Error(`${at}.mode must be once or live`);
  if (s.ui !== undefined && !BLOCK_UIS.includes(s.ui as BlockUi)) throw new Error(`${at}.ui must be card or custom`);
  if (s.location !== undefined && !isBlockLocation(s.location)) throw new Error(`${at}.location must be canvas, panel, tab or page`);
  if (s.page !== undefined) block.page = checkPageConfig(s.page, `${at}.page`);
  if (s.mode === "live") block.mode = "live";
  const llms = llmRoles(s.llms, `${at}.llms`);
  if (llms) block.llms = llms;
  const skills = skillRefs(s.skills, `${at}.skills`);
  if (skills.length) block.skills = skills;
  if (s.ui) block.ui = s.ui as BlockUi;
  if (s.location) block.location = s.location as Block["location"];
  if (s.uiSize !== undefined) {
    if (!isObj(s.uiSize)) throw new Error(`${at}.uiSize must be an object`);
    only(s.uiSize, ["width", "height"], `${at}.uiSize`);
    block.uiSize = clampUiSize({ width: num(s.uiSize.width, `${at}.uiSize.width`), height: num(s.uiSize.height, `${at}.uiSize.height`) });
  } else if (isObj(s.tile) && s.tile.height !== undefined) {
    // A Work-mode tile's height becomes the canvas UI height.
    block.uiSize = clampUiSize({ height: num(s.tile.height, `${at}.tile.height`) });
  }
  return { oldId, block };
}

function parseJson(text: string): unknown {
  if (text.length > LIMITS.workflowBytes * 1.5) throw new Error("The file is larger than 20 MB");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The file is not JSON");
  }
}

/** Parse a block file (or a version 1 step file). Throws with a readable reason; the blocks have new ids and their code is untrusted. */
export function importBlock(text: string): ImportedBlock {
  const raw = parseJson(text);
  if (isObj(raw) && raw.format === FORMAT) throw new Error("This is a whole workflow file: import it from the Workflows list");
  const v1 = isObj(raw) && raw.format === STEP_FORMAT_V1;
  if (!isObj(raw) || (!v1 && raw.format !== BLOCK_FORMAT)) throw new Error("This is not a block file");
  if (v1 ? raw.version !== 1 : raw.version !== BLOCK_VERSION) throw new Error(`Block file version ${String(raw.version)} is not supported (expected ${BLOCK_VERSION})`);
  only(raw, ["format", "version", "exportedAt", "summary", "requires", v1 ? "step" : "block", "globals", "vars"], "the file");
  const { block } = parseBlock(v1 ? raw.step : raw.block, v1 ? "step" : "block", 0, v1 ? 1 : 2);
  const globals = components(raw.globals ?? [], "globals");
  const vars = variables(raw.vars, "vars");
  if (!v1) return { blocks: [block], edges: [], globals, vars };
  // Convert the step as a one-step workflow: it may become a script block and a UI block.
  const { entry, ...rest } = block;
  const wf = migrate({ id: "", name: "", description: "", schema: 1, createdAt: 0, updatedAt: 0, view: { x: 0, y: 0, zoom: 1 }, globals, steps: [{ ...rest, ...(entry ? { entry } : {}) }], edges: [] });
  return { blocks: wf.blocks, edges: wf.edges, globals: wf.globals, vars };
}

/** Parse a workflow file. Throws with a readable reason; the result is untrusted with new ids. */
/** workflow.app: an icon and the block My apps opens (its id in the file, mapped to the new id). */
function appMeta(v: unknown, ids: Map<string, string>): Workflow["app"] | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) throw new Error("workflow.app must be an object");
  only(v, ["icon", "mainBlock"], "workflow.app");
  if (v.icon !== undefined && !isAppIcon(v.icon)) throw new Error("workflow.app.icon must be 1 to 4 characters (an emoji or letters)");
  let mainBlock: string | undefined;
  if (v.mainBlock !== undefined) {
    mainBlock = ids.get(String(v.mainBlock));
    if (!mainBlock) throw new Error("workflow.app.mainBlock names a block that isn't in the file");
  }
  const out = { ...(v.icon !== undefined ? { icon: v.icon as string } : {}), ...(mainBlock ? { mainBlock } : {}) };
  return Object.keys(out).length ? out : undefined;
}

export function importWorkflow(text: string): Workflow {
  const raw = parseJson(text);
  if (isObj(raw) && (raw.format === BLOCK_FORMAT || raw.format === STEP_FORMAT_V1)) throw new Error("This is a block file: open a workflow and use Import block");
  if (!isObj(raw) || raw.format !== FORMAT) throw new Error("This is not a workflow file");
  if (raw.version !== 1 && raw.version !== VERSION) throw new Error(`Workflow file version ${String(raw.version)} is not supported (expected ${VERSION})`);
  const version = raw.version as 1 | 2;
  only(raw, ["format", "version", "exportedAt", "summary", "requires", "workflow"], "the file");
  const w = raw.workflow;
  if (!isObj(w)) throw new Error("The file has no workflow");
  const list = version === 1 ? "steps" : "blocks";
  only(w, ["name", "description", "schema", "view", "defaultBackend", "llms", "blockLocation", "globals", "vars", list, "edges", "modules", ...(version === 2 ? ["app"] : [])], "workflow");
  if (w.blockLocation !== undefined && !isRunLocation(w.blockLocation)) throw new Error("workflow.blockLocation must be canvas, panel or tab");
  if (w.schema !== version) throw new Error("Unsupported workflow schema");

  const view = isObj(w.view) ? { x: num(w.view.x, "view.x"), y: num(w.view.y, "view.y"), zoom: Math.min(4, Math.max(0.1, num(w.view.zoom, "view.zoom"))) } : { x: 0, y: 0, zoom: 1 };
  const items = w[list];
  if (!Array.isArray(items)) throw new Error(`workflow.${list} must be a list`);
  if (items.length > LIMITS.blocks) throw new Error(`Too many ${list}`);

  const ids = new Map<string, string>();
  const blocks = items.map((s, i) => {
    const at = `${list}[${i}]`;
    const { oldId, block } = parseBlock(s, at, i, version);
    if (ids.has(oldId)) throw new Error(`${at}: duplicate id`);
    ids.set(oldId, block.id);
    return block;
  });

  if (!Array.isArray(w.edges)) throw new Error("workflow.edges must be a list");
  const edges = w.edges.map((e, i) => {
    if (!isObj(e)) throw new Error(`edges[${i}] must be an object`);
    only(e, ["from", "to"], `edges[${i}]`);
    const from = ids.get(String(e.from));
    const to = ids.get(String(e.to));
    if (!from || !to) throw new Error(`edges[${i}] names a block that isn't in the file`);
    return { from, to };
  });

  const now = Date.now();
  const defaultBackend = backendId(w.defaultBackend, "workflow.defaultBackend");
  const wfLlms = version === 2 ? llmRoles(w.llms, "workflow.llms") : undefined;
  const vs = variables(w.vars, "vars");
  const mods = moduleRefs(w.modules);
  const app = appMeta(w.app, ids);
  const base = {
    id: newId("wf_"),
    name: str(w.name, "workflow.name", LIMITS.titleLength)! || "Imported workflow",
    description: str(w.description ?? "", "workflow.description", LIMITS.instructionLength)!,
    createdAt: now,
    updatedAt: now,
    view,
    ...(defaultBackend ? { defaultBackend } : {}),
    ...(wfLlms ? { llms: wfLlms } : {}),
    ...(isRunLocation(w.blockLocation) && w.blockLocation !== "panel" ? { blockLocation: w.blockLocation } : {}),
    globals: components(w.globals ?? [], "globals"),
    ...(vs.length ? { vars: vs } : {}),
    edges,
    ...(mods.length ? { modules: mods } : {}),
    ...(app ? { app } : {}),
    untrusted: true,
  };
  const wf: Workflow = version === 1 ? migrate({ ...base, schema: 1, steps: blocks }) : { ...base, schema: 2, blocks };
  runOrder(wf); // refuses loops
  return wf;
}
