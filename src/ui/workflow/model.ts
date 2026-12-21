// Workflow data model: a workflow is one canvas of blocks; components (scripts, HTML, CSS,
// datasets, text) live either in the workflow's global scope or privately in one block.
// Pure helpers only (no DOM, no storage), so they are unit-tested directly.
//
// A block is code with an optional UI: its private index.html (a UI block) or its private main.js
// (a headless block), run in its own sandboxed frame with one `api`. A "once" block runs and ends
// (api.done / the script's return value); a "live" block keeps running until it is stopped. A
// block's interface is its variables: inputs the user (or another block) sets and outputs it
// writes, shown as its I/O card where it runs (canvas, side panel or its own tab).
//
// Blocks are stored flat. `parentId` is reserved for sub-blocks (not built yet): lookups already walk
// a scope chain, so a parent only makes the chain longer. Schema 1 (steps) converts with migrate().

import { effectiveMatches, type PageBlockEntry } from "../../shared/page-blocks";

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
 * Persistent ones keep their value across runs; dynamic ones go back to `initial` when their block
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
  /** A port of its block (or, global, of the workflow): an input the user sets, or an output the block writes. */
  io?: VarIo;
  /** How its I/O card shows and edits it (default: json). */
  type?: VarType;
  /** The choices of a "select" variable. */
  options?: string[];
}

export const VARIABLE_KINDS = ["persistent", "dynamic"] as const;
export type VariableKind = (typeof VARIABLE_KINDS)[number];
export const VAR_IOS = ["input", "output"] as const;
export type VarIo = (typeof VAR_IOS)[number];
export const VAR_TYPES = ["text", "longtext", "number", "boolean", "select", "json", "image"] as const;
export type VarType = (typeof VAR_TYPES)[number];

/** How a block runs: once (to an output) or live (until stopped). */
export const BLOCK_MODES = ["once", "live"] as const;
export type BlockMode = (typeof BLOCK_MODES)[number];
/** What a block shows where it runs: the generated I/O card, or the block's own index.html. */
export const BLOCK_UIS = ["card", "custom"] as const;
export type BlockUi = (typeof BLOCK_UIS)[number];
/**
 * Where a block runs and shows its UI: under its node on the canvas, in the side panel's App tab,
 * in a browser tab of its own, or on the web pages its URL patterns match (`Block.page`: it starts
 * there by itself, in a frame on the page). A running block is in one location only, except a page
 * block, which runs once on each matching tab.
 */
export const BLOCK_LOCATIONS = ["canvas", "panel", "tab", "page"] as const;
export type BlockLocation = (typeof BLOCK_LOCATIONS)[number];
export const isBlockLocation = (v: unknown): v is BlockLocation => (BLOCK_LOCATIONS as readonly unknown[]).includes(v);
export const LOCATION_LABEL: Record<BlockLocation, string> = { canvas: "Canvas", panel: "Side panel", tab: "Its own tab", page: "On web pages" };
/** Locations the workflow page can run a block in when asked (a page block starts on its pages). */
export const RUN_LOCATIONS = ["canvas", "panel", "tab"] as const;
export type RunLocation = (typeof RUN_LOCATIONS)[number];
export const isRunLocation = (v: unknown): v is RunLocation => (RUN_LOCATIONS as readonly unknown[]).includes(v);

/**
 * Where a page block's surface (its frame on the page) sits. Lengths are CSS lengths: px, %, vh, vw.
 * `place`: fixed to the window; `anchor`: next to the first element a selector finds, following it.
 */
export interface SurfaceGeometry {
  place?: { top?: string; right?: string; bottom?: string; left?: string; width?: string; height?: string };
  anchor?: { selector: string; side?: "after" | "before" | "inline" | "overlay"; offset?: number };
  /** false: the user can't drag it (the extension's handle stays). */
  drag?: boolean;
  z?: number;
  hidden?: boolean;
}

/** A page block's trigger and surface. */
export interface PageConfig {
  /** Chrome match patterns (http/https) of the pages it starts on. */
  matches: string[];
  /** "auto": starts when the page loads; "button" (default): a small launcher until clicked. */
  start?: "auto" | "button";
  surface?: SurfaceGeometry;
  /**
   * Switched on by the user in the block's settings, never by the LLM's tools or an import: until
   * then the block doesn't start anywhere. Changing its patterns through the tools turns it off.
   */
  enabled?: boolean;
}

export interface RunRecord {
  status: "ok" | "error" | "stopped";
  startedAt: number;
  ms: number;
  /** What the block received (api.input). */
  input?: unknown;
  output?: unknown;
  error?: string;
  logs: string[];
}

export interface Block {
  id: string;
  title: string;
  instruction: string;
  position: { x: number; y: number };
  /** Backend id for api.llm() and this block's chat; unset inherits the workflow default. */
  backend?: string;
  /** Named LLM roles: role -> backend id, for api.llm({ use: role }); "chat" is what its chat runs on. */
  llms?: LlmRoles;
  /** "once" (default): runs to an output; "live": keeps running until stopped. */
  mode?: BlockMode;
  /** What it shows: the I/O card or its own UI (default: custom when it has index.html). */
  ui?: BlockUi;
  /** Where it runs; unset: the workflow's blockLocation. */
  location?: BlockLocation;
  /** Size of its UI under its node on the canvas, in px. */
  uiSize?: UiSize;
  /** Opened in a new tab (and made the current tab) before the block's code starts. */
  startUrl?: string;
  /** Close the tabs this block opened when it finishes. */
  closeTabsAfter?: boolean;
  /** Skill-bank skills this block uses (its chat and its api.llm() calls), by name. Only the user sets them. */
  skills?: string[];
  /** Location "page": the pages it runs on and where its frame sits there. */
  page?: PageConfig;
  /** Reserved for sub-blocks. */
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

export interface UiSize {
  width: number;
  height: number;
}

export const UI_SIZE_LIMITS = { minWidth: 200, maxWidth: 1600, minHeight: 80, maxHeight: 2000 };
export const DEFAULT_UI_SIZE: UiSize = { width: 360, height: 280 };

/** A UI size within limits; missing parts from `base`. */
export function clampUiSize(size: { width?: unknown; height?: unknown }, base: UiSize = DEFAULT_UI_SIZE): UiSize {
  const fit = (v: unknown, min: number, max: number, dflt: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.round(n))) : dflt;
  };
  const L = UI_SIZE_LIMITS;
  return { width: fit(size.width, L.minWidth, L.maxWidth, base.width), height: fit(size.height, L.minHeight, L.maxHeight, base.height) };
}

export interface Edge {
  from: string;
  to: string;
}

export interface Workflow {
  id: string;
  name: string;
  description: string;
  schema: 2;
  createdAt: number;
  updatedAt: number;
  view: { x: number; y: number; zoom: number };
  defaultBackend?: string;
  /** Workflow-wide LLM roles; a block's own roles shadow them. */
  llms?: LlmRoles;
  /** The user has been through the backend check after importing it. This browser only: never exported. */
  backendsReviewed?: true;
  globals: Component[];
  /** Global files. */
  files?: FileMeta[];
  /** Global variables. */
  vars?: Variable[];
  blocks: Block[];
  edges: Edge[];
  /** Where blocks run unless they say otherwise (default: the side panel). */
  blockLocation?: BlockLocation;
  /** Active module-bank modules. */
  modules?: ModuleRef[];
  /** Imported and not yet confirmed by the user: scripts don't run until they are. */
  untrusted?: boolean;
  /** Auto-run mode: tools its blocks call, and every tool its chat calls, run without asking. Never exported or imported. */
  autoRun?: boolean;
  /** The Google Drive file this workflow was last uploaded to or pulled from. This browser only: never exported. */
  drive?: DriveLink;
  /** How My apps shows it: an icon and the block it opens (app-meta.ts). Exported. */
  app?: { icon?: string; mainBlock?: string };
  /** The workspace folder it is kept in step with (folder-sync.ts). This browser only: never exported. */
  folder?: FolderLink;
}

/** An app linked to a folder of a linked workspace: `<workspace>/<dir>/`. */
export interface FolderLink {
  /** The workspace's id (store.ts `workspaces`). */
  workspace: string;
  /** Its folder's name in the workspace. */
  dir: string;
  /** The folder was deleted or moved out: the app is no longer kept in step. */
  missing?: true;
}

/** Where a workflow lives in Google Drive: the file, and its checksum when this browser last pushed or pulled it. */
export interface DriveLink {
  fileId: string;
  md5: string;
  /** The user's private folder, or a host repo. */
  where: "private" | "host";
  /** The folder it was uploaded to. */
  folderId?: string;
  /** Pulled from a host repo: its name, and the file's owner (the workflow's tag in the list). */
  repo?: string;
  owner?: string;
  /** Fingerprint of its content when last pulled or uploaded (library.contentHash): a mismatch means it was edited here. */
  localHash?: string;
}

/** Whether tool prompts are skipped for this workflow: auto-run is on and its scripts are allowed. */
export const autoRuns = (wf: Workflow): boolean => !!wf.autoRun && !wf.untrusted;

/** Skills a block uses, by name (none unless the user added them). */
export const blockSkills = (block: Block | undefined): string[] => block?.skills ?? [];

/** Add or remove a skill on a block. */
export function setBlockSkill(block: Block, name: string, on: boolean): void {
  const rest = (block.skills ?? []).filter((n) => n !== name);
  block.skills = on ? [...rest, name] : rest;
  if (!block.skills.length) delete block.skills;
}

/** Names of the modules active in a workflow. */
export const activeModules = (wf: Workflow): string[] => (wf.modules ?? []).map((m) => m.name);

/** Turn a module on (recording where it came from) or off for a workflow. */
export function setModuleActive(wf: Workflow, ref: ModuleRef, on: boolean): void {
  const rest = (wf.modules ?? []).filter((m) => m.name !== ref.name);
  wf.modules = on ? [...rest, ref] : rest;
  if (!wf.modules.length) delete wf.modules;
}

/** "global", or a block id. */
export type Scope = string;
export const GLOBAL = "global";

export const LIMITS = {
  componentBytes: 1_000_000,
  componentsPerScope: 200,
  blocks: 100,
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
  llmRoles: 12,
};

/** Role name -> backend id ("local", "local:<id>", a provider, or "<provider>:<model>"). */
export type LlmRoles = Record<string, string>;

/** LLM role names: lowercase, digits, `_`, `-`; "default" is taken (no `use` means the block's backend). */
export const LLM_ROLE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
/** The role a scope's chat runs on; unset: the scope's backend. */
export const CHAT_ROLE = "chat";
/** Backend ids: provider, then optionally ":" and a model id (which may hold ":" and "/"). */
export const BACKEND_ID = /^[A-Za-z0-9_][A-Za-z0-9_:.\-/]{0,199}$/;

/** Why `name` can't be an LLM role, or null. */
export function llmRoleError(name: string): string | null {
  if (!LLM_ROLE_NAME.test(name)) return `LLM role "${name}": use lowercase letters, digits, _ or -, starting with a letter (max 32)`;
  if (name === "default") return `"default" is not a role name: api.llm() without use already runs on the block's backend`;
  return null;
}

/** Check a roles map; returns a clean copy, or throws. */
export function checkLlmRoles(v: unknown, where = "llms"): LlmRoles {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} is { role: backend id }`);
  const out: LlmRoles = {};
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > LIMITS.llmRoles) throw new Error(`${where}: at most ${LIMITS.llmRoles} roles`);
  for (const [name, id] of entries) {
    const err = llmRoleError(name);
    if (err) throw new Error(`${where}: ${err}`);
    if (typeof id !== "string" || !BACKEND_ID.test(id)) throw new Error(`${where}.${name} is not a backend id`);
    out[name] = id;
  }
  return out;
}

/**
 * Set or clear roles in `scope` (GLOBAL: the workflow's): `{ role: id }` sets, `{ role: "" }` clears.
 * Returns the scope's roles after the change.
 */
export function setLlmRoles(wf: Workflow, scope: Scope, changes: Record<string, string>): LlmRoles {
  const owner: { llms?: LlmRoles } | undefined = scope === GLOBAL ? wf : findBlock(wf, scope);
  if (!owner) throw new Error(`No block ${scope}`);
  const next: LlmRoles = { ...(owner.llms ?? {}) };
  for (const [name, id] of Object.entries(changes)) {
    if (id === "") delete next[name];
    else next[name] = id;
  }
  const clean = checkLlmRoles(next);
  if (Object.keys(clean).length) owner.llms = clean;
  else delete owner.llms;
  return clean;
}

/** Component names: letters, digits, `_`, `-`, `.`; start with a letter or `_` (style.css, index.html, main). */
export const COMPONENT_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

export const newId = (prefix = "") => prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 12);

export function emptyWorkflow(name = "Untitled app"): Workflow {
  const now = Date.now();
  return { id: newId("wf_"), name, description: "", schema: 2, createdAt: now, updatedAt: now, view: { x: 0, y: 0, zoom: 1 }, globals: [], blocks: [], edges: [] };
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

export function findBlock(wf: Workflow, ref: string | undefined): Block | undefined {
  if (!ref) return undefined;
  const r = ref.trim();
  return wf.blocks.find((s) => s.id === r) ?? wf.blocks.find((s) => s.title.toLowerCase() === r.toLowerCase()) ?? (/^\d+$/.test(r) ? wf.blocks[Number(r) - 1] : undefined);
}

export function requireBlock(wf: Workflow, ref: string | undefined): Block {
  const s = findBlock(wf, ref);
  if (!s) throw new Error(`No block "${ref}"`);
  return s;
}

/** The components stored in one scope. */
export function scopeComponents(wf: Workflow, scope: Scope): Component[] {
  if (scope === GLOBAL) return wf.globals;
  return requireBlock(wf, scope).components;
}

/** Scopes searched from `scope`, nearest first: the block, its ancestors, then global. */
export function scopeChain(wf: Workflow, scope: Scope): Scope[] {
  const chain: Scope[] = [];
  let block = scope === GLOBAL ? undefined : findBlock(wf, scope);
  const seen = new Set<string>();
  while (block && !seen.has(block.id)) {
    seen.add(block.id);
    chain.push(block.id);
    block = block.parentId ? wf.blocks.find((s) => s.id === block!.parentId) : undefined;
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

/** Workflow test files (testing.ts): script components named *.test.js. Never a block's code. */
export const isTestName = (name: string) => /\.test\.js$/i.test(name);

/** The file names a block's code starts from. */
export const UI_ENTRY = "index.html";
export const SCRIPT_ENTRY = "main.js";

/**
 * What a block runs: its private index.html (a UI block), else its private main.js (headless),
 * else nothing. Only the block's own components count, so a global index.html is not every block's UI.
 */
export function blockEntry(block: Block): { kind: "html" | "script"; name: string } | null {
  if (block.components.some((c) => c.name === UI_ENTRY && c.kind === "html")) return { kind: "html", name: UI_ENTRY };
  if (block.components.some((c) => c.name === SCRIPT_ENTRY && c.kind === "script")) return { kind: "script", name: SCRIPT_ENTRY };
  return null;
}

export const hasUi = (block: Block) => blockEntry(block)?.kind === "html";
export const blockMode = (block: Block): BlockMode => block.mode ?? "once";
/** What the block shows: its own UI only when it has one and doesn't ask for the card. */
export const blockUi = (block: Block): BlockUi => (hasUi(block) && block.ui !== "card" ? "custom" : "card");
/** Where the block runs: its own location, else the workflow's, else the side panel. */
export const blockLocation = (wf: Workflow, block: Block): BlockLocation => block.location ?? wf.blockLocation ?? "panel";

/** A page block: location "page" with at least one URL pattern. */
/** A block that runs on web pages (no URL patterns: every website). */
export const isPageBlock = (wf: Workflow, block: Block): boolean => blockLocation(wf, block) === "page" && !!block.page;

/**
 * The page blocks the service worker registers and matches (shared/page-blocks.ts): titles,
 * patterns and surfaces only. Imported workflows whose scripts aren't allowed have none, and
 * neither do blocks with nothing to run.
 */
export function pageBlockIndex(workflows: readonly Workflow[]): PageBlockEntry[] {
  const out: PageBlockEntry[] = [];
  for (const wf of workflows) {
    if (wf.untrusted) continue;
    for (const b of wf.blocks) {
      if (!isPageBlock(wf, b) || !b.page!.enabled || !blockEntry(b)) continue;
      out.push({ wf: wf.id, block: b.id, title: b.title, matches: effectiveMatches(b.page!.matches), start: b.page!.start ?? "button", ...(b.page!.surface ? { surface: b.page!.surface } : {}) });
    }
  }
  return out;
}

/** Every component visible from `scope`, nearer scopes shadowing farther ones. */
export function visibleComponents(wf: Workflow, scope: Scope): Array<{ component: Component; scope: Scope }> {
  const out = new Map<string, { component: Component; scope: Scope }>();
  for (const s of scopeChain(wf, scope)) for (const c of scopeComponents(wf, s)) if (!out.has(c.name)) out.set(c.name, { component: c, scope: s });
  return [...out.values()];
}

/** The backend a block uses: its own, an ancestor's, the workflow default, then `fallback`. */
export function resolveBackend(wf: Workflow, scope: Scope, fallback: string): string {
  for (const s of scopeChain(wf, scope)) {
    if (s === GLOBAL) break;
    const b = findBlock(wf, s)?.backend;
    if (b) return b;
  }
  return wf.defaultBackend || fallback;
}

/**
 * The backend an api.llm() call or a chat uses. No `role`: `resolveBackend`. A role: the nearest
 * scope that defines it (the block, its ancestors, then the workflow's roles). The chat role falls
 * back to the scope's backend; any other undefined role is an error.
 */
export function resolveLlm(wf: Workflow, scope: Scope, role: string | undefined, fallback: string): string {
  if (!role) return resolveBackend(wf, scope, fallback);
  for (const s of scopeChain(wf, scope)) {
    const id = (s === GLOBAL ? wf.llms : findBlock(wf, s)?.llms)?.[role];
    if (id) return id;
  }
  if (role === CHAT_ROLE) return resolveBackend(wf, scope, fallback);
  throw new Error(`No LLM role "${role}": add it in the block's settings (LLMs)`);
}

/** One place a backend id is written: the workflow default, a role, a block's backend. */
export interface BackendUse {
  id: string;
  /** Readable, e.g. `Block "Extract" · role extract`. */
  where: string;
}

/** Every backend id the workflow writes down, where; `blocks` limits it to those blocks (and leaves the workflow's out). */
export function backendUses(wf: Workflow, blocks?: Set<string>): BackendUse[] {
  const out: BackendUse[] = [];
  if (!blocks) {
    if (wf.defaultBackend) out.push({ id: wf.defaultBackend, where: "App default" });
    for (const [role, id] of Object.entries(wf.llms ?? {})) out.push({ id, where: `App · role ${role}` });
  }
  for (const b of wf.blocks) {
    if (blocks && !blocks.has(b.id)) continue;
    if (b.backend) out.push({ id: b.backend, where: `Block "${b.title}" · backend` });
    for (const [role, id] of Object.entries(b.llms ?? {})) out.push({ id, where: `Block "${b.title}" · role ${role}` });
  }
  return out;
}

/**
 * Write `to` wherever `from` is used (in `blocks` only, when given). With `to` undefined, backend
 * fields are cleared (they inherit, down to the user's default) and roles get `fallback`, so
 * api.llm({ use }) still has a backend.
 */
export function replaceBackend(wf: Workflow, from: string, to: string | undefined, fallback: string, blocks?: Set<string>): void {
  const roles = (r: LlmRoles | undefined) => {
    if (r) for (const k of Object.keys(r)) if (r[k] === from) r[k] = to ?? fallback;
  };
  if (!blocks) {
    if (wf.defaultBackend === from) {
      if (to) wf.defaultBackend = to;
      else delete wf.defaultBackend;
    }
    roles(wf.llms);
  }
  for (const b of wf.blocks) {
    if (blocks && !blocks.has(b.id)) continue;
    if (b.backend === from) {
      if (to) b.backend = to;
      else delete b.backend;
    }
    roles(b.llms);
  }
}

/** Every role `scope` resolves, nearest first, with the scope that defines it. */
export function visibleLlmRoles(wf: Workflow, scope: Scope): Array<{ role: string; id: string; scope: Scope }> {
  const out = new Map<string, { role: string; id: string; scope: Scope }>();
  for (const s of scopeChain(wf, scope)) {
    for (const [role, id] of Object.entries((s === GLOBAL ? wf.llms : findBlock(wf, s)?.llms) ?? {})) if (!out.has(role)) out.set(role, { role, id, scope: s });
  }
  return [...out.values()];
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

export function addBlock(wf: Workflow, init: { title?: string; instruction?: string; after?: string; position?: { x: number; y: number }; mode?: BlockMode } = {}): Block {
  if (wf.blocks.length >= LIMITS.blocks) throw new Error(`An app holds at most ${LIMITS.blocks} blocks`);
  const after = init.after ? requireBlock(wf, init.after) : wf.blocks.at(-1);
  const position = init.position ?? (after ? { x: after.position.x + 320, y: after.position.y } : { x: 360, y: 80 });
  const block: Block = {
    id: newId("s_"),
    title: (init.title ?? `Block ${wf.blocks.length + 1}`).slice(0, LIMITS.titleLength),
    instruction: (init.instruction ?? "").slice(0, LIMITS.instructionLength),
    position,
    ...(init.mode === "live" ? { mode: "live" as const } : {}),
    components: [],
  };
  const at = after ? wf.blocks.indexOf(after) + 1 : wf.blocks.length;
  wf.blocks.splice(at, 0, block);
  // Chain it after `after` when that was the end of a chain.
  if (after && !wf.edges.some((e) => e.from === after.id)) wf.edges.push({ from: after.id, to: block.id });
  return block;
}

/**
 * Adds the blocks of a block file: after the last block (not linked to it), plus the globals and
 * global variables and files it carried whose names are free; existing ones are kept. The imported code
 * hasn't been reviewed, so the whole workflow is untrusted again until the user allows scripts.
 */
export function insertImportedBlocks(
  wf: Workflow,
  imported: { blocks: Block[]; edges: Edge[]; globals: Component[]; vars: Variable[]; files?: FileMeta[] },
  position?: { x: number; y: number },
): { blocks: Block[]; addedGlobals: string[]; skippedGlobals: string[]; addedVars: string[]; skippedVars: string[]; addedFiles: FileMeta[]; skippedFiles: FileMeta[] } {
  if (wf.blocks.length + imported.blocks.length > LIMITS.blocks) throw new Error(`An app holds at most ${LIMITS.blocks} blocks`);
  // Global files whose names are free; the limit is checked before anything changes.
  const addedFiles: FileMeta[] = [];
  const skippedFiles: FileMeta[] = [];
  for (const f of imported.files ?? []) {
    const taken = (wf.files ?? []).some((x) => x.name === f.name) || (wf.files?.length ?? 0) + addedFiles.length >= LIMITS.filesPerScope;
    (taken ? skippedFiles : addedFiles).push(f);
  }
  const newBytes = [...addedFiles, ...imported.blocks.flatMap((b) => b.files ?? [])].reduce((n, f) => n + f.size, 0);
  if (newBytes && totalFileBytes(wf) + newBytes > LIMITS.workflowFileBytes) throw new Error(`An app's files are at most ${LIMITS.workflowFileBytes / 1_000_000} MB in all`);
  const last = wf.blocks.at(-1);
  const origin = position ?? (last ? { x: last.position.x + 320, y: last.position.y } : { x: 360, y: 80 });
  // Keep the imported blocks' layout relative to the first one.
  const first = imported.blocks[0]?.position ?? { x: 0, y: 0 };
  const blocks = imported.blocks.map((b) => ({ ...b, position: { x: origin.x + b.position.x - first.x, y: origin.y + b.position.y - first.y } }));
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
  if (addedFiles.length) (wf.files ??= []).push(...addedFiles);
  wf.blocks.push(...blocks);
  wf.edges.push(...imported.edges);
  wf.untrusted = true;
  return { blocks, addedGlobals, skippedGlobals, addedVars, skippedVars, addedFiles, skippedFiles };
}

export function removeBlock(wf: Workflow, id: string): void {
  const block = requireBlock(wf, id);
  // Keep the chain connected through the removed block.
  const ins = wf.edges.filter((e) => e.to === block.id).map((e) => e.from);
  const outs = wf.edges.filter((e) => e.from === block.id).map((e) => e.to);
  wf.edges = wf.edges.filter((e) => e.from !== block.id && e.to !== block.id);
  for (const a of ins) for (const b of outs) addEdge(wf, a, b, true);
  wf.blocks = wf.blocks.filter((s) => s.id !== block.id);
  for (const s of wf.blocks) if (s.parentId === block.id) delete s.parentId;
}

/** Add `from → to`. Refuses self-loops, duplicates and cycles (unless `quiet`, which just skips them). */
export function addEdge(wf: Workflow, from: string, to: string, quiet = false): boolean {
  const fail = (msg: string) => {
    if (quiet) return false;
    throw new Error(msg);
  };
  if (from === to) return fail("A block can't run after itself");
  if (wf.edges.some((e) => e.from === from && e.to === to)) return fail("Those blocks are already connected");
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

/** Blocks in run order: a topological order over the edges, ties broken by list order. Throws on a cycle. */
export function runOrder(wf: Workflow): Block[] {
  const indeg = new Map(wf.blocks.map((s) => [s.id, 0]));
  const edges = wf.edges.filter((e) => indeg.has(e.from) && indeg.has(e.to));
  for (const e of edges) indeg.set(e.to, indeg.get(e.to)! + 1);
  const order: Block[] = [];
  const ready = wf.blocks.filter((s) => indeg.get(s.id) === 0);
  while (ready.length) {
    const s = ready.shift()!;
    order.push(s);
    for (const e of edges) {
      if (e.from !== s.id) continue;
      const d = indeg.get(e.to)! - 1;
      indeg.set(e.to, d);
      if (d === 0) {
        // Keep list order among the blocks that become ready.
        const next = wf.blocks.find((x) => x.id === e.to)!;
        const at = ready.findIndex((r) => wf.blocks.indexOf(r) > wf.blocks.indexOf(next));
        ready.splice(at < 0 ? ready.length : at, 0, next);
      }
    }
  }
  if (order.length !== wf.blocks.length) throw new Error("The blocks' connections form a loop");
  return order;
}

/**
 * Step numbers for blocks that run in sequence: each group of blocks joined by edges is numbered
 * 1, 2, 3… in run order. A block with no edges gets no number; neither does any block while the
 * edges form a loop.
 */
export function sequenceNumbers(wf: Workflow): Map<string, number> {
  const out = new Map<string, number>();
  let order: Block[];
  try {
    order = runOrder(wf);
  } catch {
    return out;
  }
  const ids = new Set(wf.blocks.map((b) => b.id));
  const edges = wf.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  // Union-find over the edges: one group per connected chain.
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const r = find(p);
    parent.set(x, r);
    return r;
  };
  for (const e of edges) parent.set(find(e.from), find(e.to));
  const linked = new Set(edges.flatMap((e) => [e.from, e.to]));
  const next = new Map<string, number>();
  for (const b of order) {
    if (!linked.has(b.id)) continue;
    const g = find(b.id);
    const n = (next.get(g) ?? 0) + 1;
    next.set(g, n);
    out.set(b.id, n);
  }
  return out;
}

/** The blocks whose output feeds `blockId` (direct predecessors), in list order. */
export function predecessors(wf: Workflow, blockId: string): Block[] {
  const ids = new Set(wf.edges.filter((e) => e.to === blockId).map((e) => e.from));
  return wf.blocks.filter((s) => ids.has(s.id));
}

export function scopeLabel(wf: Workflow, scope: Scope): string {
  if (scope === GLOBAL) return "global";
  const s = findBlock(wf, scope);
  return s ? `block "${s.title}"` : `block ${scope}`;
}

export function workflowBytes(wf: Workflow): number {
  return new TextEncoder().encode(JSON.stringify(wf)).length;
}

export function checkSize(wf: Workflow): void {
  if (workflowBytes(wf) > LIMITS.workflowBytes) throw new Error("The app is larger than 20 MB");
}

// ---- Files ----------------------------------------------------------------------

/** The files stored in one scope (the list is created on first use). */
export function scopeFiles(wf: Workflow, scope: Scope): FileMeta[] {
  if (scope === GLOBAL) return (wf.files ??= []);
  const block = requireBlock(wf, scope);
  return (block.files ??= []);
}

/** Every file in the workflow, with its scope. */
export function allFiles(wf: Workflow): Array<{ file: FileMeta; scope: Scope }> {
  return [...(wf.files ?? []).map((file) => ({ file, scope: GLOBAL })), ...wf.blocks.flatMap((s) => (s.files ?? []).map((file) => ({ file, scope: s.id })))];
}

/** A file visible from `scope` (private first), with the scope it was found in. */
export function resolveFile(wf: Workflow, scope: Scope, name: string): { file: FileMeta; scope: Scope } | undefined {
  for (const s of scopeChain(wf, scope)) {
    const file = (s === GLOBAL ? wf.files : findBlock(wf, s)?.files)?.find((f) => f.name === name);
    if (file) return { file, scope: s };
  }
  return undefined;
}

/** Every file visible from `scope`, nearer scopes shadowing farther ones. */
export function visibleFiles(wf: Workflow, scope: Scope): Array<{ file: FileMeta; scope: Scope }> {
  const out = new Map<string, { file: FileMeta; scope: Scope }>();
  for (const s of scopeChain(wf, scope)) for (const f of (s === GLOBAL ? wf.files : findBlock(wf, s)?.files) ?? []) if (!out.has(f.name)) out.set(f.name, { file: f, scope: s });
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
  if (totalFileBytes(wf) - (existing?.size ?? 0) + size > LIMITS.workflowFileBytes) throw new Error(`An app's files are at most ${LIMITS.workflowFileBytes / 1_000_000} MB in all`);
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
  const block = requireBlock(wf, scope);
  return (block.vars ??= []);
}

const varsIn = (wf: Workflow, scope: Scope) => (scope === GLOBAL ? wf.vars : findBlock(wf, scope)?.vars) ?? [];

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

/** Why `value` doesn't fit a variable of this type, or null. null always fits (no value yet). */
export function typeError(value: unknown, type: VarType | undefined, options?: string[]): string | null {
  if (value === null || type === undefined || type === "json") return null;
  switch (type) {
    case "text":
    case "longtext":
      return typeof value === "string" ? null : "is text";
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : "is a number";
    case "boolean":
      return typeof value === "boolean" ? null : "is true or false";
    case "select":
      return typeof value === "string" && (!options?.length || options.includes(value)) ? null : `is one of ${(options ?? []).map((o) => JSON.stringify(o)).join(", ") || "its options"}`;
    case "image":
      return typeof value === "string" && (value.startsWith("data:image/") || !validateName(value)) ? null : "is an image: a file name (api.files) or a data:image/… URL";
  }
}

/** The options of a select variable: up to 50 distinct short texts. */
function checkOptions(v: unknown): string[] {
  if (!Array.isArray(v) || v.some((o) => typeof o !== "string" || !o || o.length > 200)) throw new Error("options is a list of texts");
  return [...new Set(v as string[])].slice(0, 50);
}

export interface VarDefinition {
  kind?: VariableKind;
  initial?: unknown;
  description?: string;
  /** null clears it. */
  io?: VarIo | null;
  type?: VarType | null;
  options?: string[] | null;
}

/**
 * Create a variable in `scope`, or change an existing one's definition (kind, initial value,
 * description, io, type, options; unset options keep theirs). A new variable starts at its initial value.
 */
export function defineVar(wf: Workflow, scope: Scope, name: string, opts: VarDefinition = {}): Variable {
  const nameError = validateName(name);
  if (nameError) throw new Error(nameError);
  if (opts.kind !== undefined && !VARIABLE_KINDS.includes(opts.kind)) throw new Error(`Kind must be ${VARIABLE_KINDS.join(" or ")}`);
  if (opts.io != null && !VAR_IOS.includes(opts.io)) throw new Error(`io must be ${VAR_IOS.join(" or ")}`);
  if (opts.type != null && !VAR_TYPES.includes(opts.type)) throw new Error(`type must be one of ${VAR_TYPES.join(", ")}`);
  const initial = opts.initial === undefined ? undefined : checkVarValue(opts.initial);
  const description = opts.description === undefined ? undefined : String(opts.description).slice(0, LIMITS.varDescriptionLength);
  const options = opts.options == null ? opts.options : checkOptions(opts.options);
  const list = scopeVars(wf, scope);
  const existing = list.find((v) => v.name === name);
  // An input the user sets keeps its value across runs unless asked otherwise.
  const v: Variable = existing ?? { id: newId("v_"), name, kind: opts.kind ?? (opts.io === "input" ? "persistent" : "dynamic"), value: null, initial: null, description: "", updatedAt: Date.now() };
  if (!existing && list.length >= LIMITS.varsPerScope) throw new Error(`A scope holds at most ${LIMITS.varsPerScope} variables`);
  // The definition as it will be, checked before anything changes.
  const type = opts.type === undefined ? v.type : (opts.type ?? undefined);
  const opt = options === undefined ? v.options : (options ?? undefined);
  const start = initial === undefined ? v.initial : initial;
  const err = typeError(start, type, opt);
  if (err) throw new Error(`The initial value of ${name} ${err}`);
  if (opts.kind) v.kind = opts.kind;
  if (initial !== undefined) v.initial = initial;
  if (description !== undefined) v.description = description;
  if (opts.io !== undefined) {
    if (opts.io) v.io = opts.io;
    else delete v.io;
  }
  if (type) v.type = type;
  else delete v.type;
  if (opt?.length) v.options = opt;
  else delete v.options;
  v.updatedAt = Date.now();
  if (!existing) {
    v.value = structuredClone(v.initial);
    list.push(v);
  } else if (typeError(v.value, v.type, v.options)) {
    // A value that no longer fits the new type starts over.
    v.value = structuredClone(v.initial);
  }
  return v;
}

/** api.vars.define's options as a definition (unknown fields are ignored, bad values refused). */
export function varDefinition(o: unknown): VarDefinition {
  const d = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
  if (d.kind !== undefined && !VARIABLE_KINDS.includes(d.kind as VariableKind)) throw new Error('kind is "persistent" or "dynamic"');
  if (d.io !== undefined && d.io !== null && !VAR_IOS.includes(d.io as never)) throw new Error('io is "input" or "output"');
  if (d.type !== undefined && d.type !== null && !VAR_TYPES.includes(d.type as never)) throw new Error(`type is one of ${VAR_TYPES.join(", ")}`);
  return {
    ...(d.kind ? { kind: d.kind as VariableKind } : {}),
    ...(d.initial !== undefined ? { initial: d.initial } : {}),
    ...(typeof d.description === "string" ? { description: d.description } : {}),
    ...(d.io !== undefined ? { io: (d.io as VarIo | null) ?? null } : {}),
    ...(d.type !== undefined ? { type: (d.type as VarType | null) ?? null } : {}),
    ...(d.options !== undefined ? { options: (d.options as string[] | null) ?? null } : {}),
  };
}

/**
 * Set a variable's value where its name resolves from `scope` (private first); an unknown name
 * becomes a new dynamic variable in `scope`.
 */
export function setVar(wf: Workflow, scope: Scope, name: string, value: unknown): { variable: Variable; scope: Scope; created: boolean } {
  const checked = checkVarValue(value);
  const found = resolveVar(wf, scope, name);
  if (found) {
    const err = typeError(checked, found.variable.type, found.variable.options);
    if (err) throw new Error(`${name} ${err}`);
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

// ---- Schema 1 (steps) → 2 (blocks) ----------------------------------------------------

/** What app code of schema 1 called (window.workflowApi), as the block api names it. */
export function migrateAppCode(code: string): string {
  return code
    .replace(/(?:window\.)?workflowApi\.step\.done\(/g, "api.done(")
    .replace(/(?:window\.)?workflowApi\.step\.fail\(/g, "api.fail(")
    .replace(/(?:window\.)?workflowApi\.step\.current\(\)/g, "api.current()")
    .replace(/(?:window\.)?workflowApi\.step\.resize\(/g, "api.ui.resize(")
    .replace(/(?:window\.)?workflowApi\./g, "api.")
    .replace(/(?:window\.)?workflowApi\b/g, "api");
}

/** A free component name in `list` based on `name` (main.js, main-2.js…). */
function freeName(list: Component[], name: string): string {
  if (!list.some((c) => c.name === name)) return name;
  const [base, ext] = /^(.*?)(\.[^.]*)?$/.exec(name)!.slice(1);
  for (let i = 2; ; i++) if (!list.some((c) => c.name === `${base}-${i}${ext ?? ""}`)) return `${base}-${i}${ext ?? ""}`;
}

interface StepV1 extends Omit<Block, "mode" | "ui" | "location" | "uiSize"> {
  entry?: string;
  appSize?: string;
}

/**
 * A stored or imported workflow in the current schema. Schema 1 had steps: a step ran its entry
 * script (any script name, possibly global) and then, if it had a private index.html, its app with
 * the script's output as input. Now:
 * - a step with an entry script and no app → a headless block whose main.js is that script (a global
 *   entry is loaded with api.lib);
 * - a step with an app → a UI block; with an entry script too, it is split in two: a headless block
 *   running the script (and opening the start URL), connected to the UI block;
 * - app code's workflowApi calls become api calls; appSize is dropped.
 * Schema 2 workflows lose the Work-mode fields (hideInWork, tile; a tile's height becomes the
 * canvas UI height); others are returned as they are.
 */
export function migrate(raw: Workflow | (Omit<Workflow, "schema" | "blocks"> & { schema: 1; steps: StepV1[] })): Workflow {
  if (raw.schema !== 1) return dropWorkMode(raw as Workflow);
  const { steps, ...rest } = raw as Omit<Workflow, "schema" | "blocks"> & { schema: 1; steps: StepV1[] };
  const blocks: Block[] = [];
  let edges = [...(rest.edges ?? [])];
  const fixApp = (c: Component): Component => (c.kind === "html" || c.kind === "script" ? { ...c, content: migrateAppCode(c.content) } : c);
  for (const old of steps ?? []) {
    const { entry, appSize: _appSize, ...base } = old;
    const block: Block = { ...base, components: old.components.map((c) => ({ ...c })) };
    const isApp = block.components.some((c) => c.name === UI_ENTRY && c.kind === "html");
    const own = entry ? block.components.find((c) => c.name === entry && c.kind === "script") : undefined;
    const global = entry && !own ? rest.globals.find((c) => c.name === entry && c.kind === "script") : undefined;
    if (!entry || (!own && !global)) {
      block.components = block.components.map(fixApp);
      blocks.push(block);
      continue;
    }
    if (!isApp) {
      // The entry script becomes main.js (a global entry is loaded from main.js).
      if (own) {
        if (own.name !== SCRIPT_ENTRY) {
          const clash = block.components.find((c) => c.name === SCRIPT_ENTRY);
          if (clash) clash.name = freeName(block.components, "main-old.js");
          own.name = SCRIPT_ENTRY;
        }
      } else block.components.push({ id: newId("c_"), name: freeName(block.components, SCRIPT_ENTRY), kind: "script", content: `return await api.lib(${JSON.stringify(entry)});`, updatedAt: Date.now() });
      blocks.push(block);
      continue;
    }
    // App and entry script: the script runs in its own block first.
    const script: Block = {
      id: newId("s_"),
      title: `${block.title} (script)`.slice(0, LIMITS.titleLength),
      instruction: "",
      position: { x: block.position.x, y: block.position.y + 300 },
      ...(block.backend ? { backend: block.backend } : {}),
      ...(block.startUrl ? { startUrl: block.startUrl } : {}),
      components: [],
    };
    delete block.startUrl;
    if (own) {
      block.components = block.components.filter((c) => c !== own);
      script.components.push({ ...own, name: SCRIPT_ENTRY });
    } else script.components.push({ id: newId("c_"), name: SCRIPT_ENTRY, kind: "script", content: `return await api.lib(${JSON.stringify(entry)});`, updatedAt: Date.now() });
    block.components = block.components.map(fixApp);
    edges = [...edges.map((e) => (e.to === block.id ? { ...e, to: script.id } : e)), { from: script.id, to: block.id }];
    blocks.push(script, block);
  }
  return { ...rest, globals: rest.globals.map(fixApp), schema: 2, blocks, edges };
}

/** Work mode is gone: a block's hideInWork and tile go (a tile's height becomes its uiSize). */
function dropWorkMode(wf: Workflow): Workflow {
  type Old = Block & { hideInWork?: unknown; tile?: { height?: unknown } };
  if (!wf.blocks?.some((b) => "hideInWork" in b || "tile" in b)) return wf;
  return {
    ...wf,
    blocks: wf.blocks.map((b) => {
      const { hideInWork: _hide, tile, ...rest } = b as Old;
      const height = Number(tile?.height);
      return !rest.uiSize && Number.isFinite(height) && height > 0 ? { ...rest, uiSize: clampUiSize({ height }) } : rest;
    }),
  };
}

// ---- Merging saves from several pages ------------------------------------------------

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Per id: what `stored` changed since `base` (added, changed, removed) applied onto `local`'s list. */
function mergeList<T>(base: T[] | undefined, local: T[] | undefined, stored: T[] | undefined, key: (x: T) => string, merge: (b: T | undefined, l: T, s: T) => T): T[] | undefined {
  const B = new Map((base ?? []).map((x) => [key(x), x]));
  const S = new Map((stored ?? []).map((x) => [key(x), x]));
  const out: T[] = [];
  for (const l of local ?? []) {
    const k = key(l);
    const s = S.get(k);
    const b = B.get(k);
    // Removed elsewhere and unchanged here: gone.
    if (!s) {
      if (b && same(b, l)) continue;
      out.push(l);
      continue;
    }
    out.push(merge(b, l, s));
  }
  const L = new Set((local ?? []).map(key));
  // Added elsewhere (not known here before): added.
  for (const [k, s] of S) if (!L.has(k) && !B.has(k)) out.push(s);
  return out.length || local ? out : undefined;
}

/** A field: this page's value when it changed it since `base`, else the stored one. */
const pick = <T>(b: T | undefined, l: T, s: T): T => (same(l, b) ? s : l);

const mergeVar = (b: Variable | undefined, l: Variable, s: Variable): Variable => (b && same(l, b) ? s : b && !same(l.value, b.value) ? l : { ...l, value: pick(b?.value, l.value, s.value) });
const mergeComponent = (b: Component | undefined, l: Component, s: Component): Component => pick(b, l, s);
const mergeFile = (b: FileMeta | undefined, l: FileMeta, s: FileMeta): FileMeta => pick(b, l, s);

/**
 * Three-way merge of a workflow edited in several pages (the workflow tab, a block running in its
 * own tab, the workflow open twice): `base` is what this page last read or wrote, `local` what it
 * has now, `stored` what is saved now. Whatever this page changed since `base` wins; whatever it
 * didn't change takes the stored value, so a block writing its outputs in another tab and edits on
 * the canvas don't overwrite each other. Merged per block, variable, component, file and run
 * record; blocks added elsewhere are added, blocks removed elsewhere that this page didn't touch go.
 */
export function mergeWorkflow(base: Workflow, local: Workflow, stored: Workflow): Workflow {
  const out: Workflow = { ...local };
  for (const k of ["name", "description", "defaultBackend", "llms", "backendsReviewed", "blockLocation", "modules", "untrusted", "autoRun", "drive", "folder", "edges", "app"] as const) {
    const v = pick(base[k], local[k], stored[k]);
    if (v === undefined) delete out[k];
    else (out as unknown as Record<string, unknown>)[k] = v;
  }
  out.vars = mergeList(base.vars, local.vars, stored.vars, (v) => v.id, mergeVar);
  out.globals = mergeList(base.globals, local.globals, stored.globals, (c) => c.id, mergeComponent) ?? [];
  out.files = mergeList(base.files, local.files, stored.files, (f) => f.id, mergeFile);
  if (!out.vars) delete out.vars;
  if (!out.files) delete out.files;
  out.blocks =
    mergeList(base.blocks, local.blocks, stored.blocks, (b) => b.id, (b, l, s) => {
      const m: Block = { ...l };
      for (const k of ["title", "instruction", "position", "backend", "llms", "mode", "ui", "location", "uiSize", "startUrl", "closeTabsAfter", "skills", "page", "lastRun"] as const) {
        const v = pick(b?.[k], l[k], s[k]);
        if (v === undefined) delete m[k];
        else (m as unknown as Record<string, unknown>)[k] = v;
      }
      m.components = mergeList(b?.components, l.components, s.components, (c) => c.id, mergeComponent) ?? [];
      m.vars = mergeList(b?.vars, l.vars, s.vars, (v) => v.id, mergeVar);
      m.files = mergeList(b?.files, l.files, s.files, (f) => f.id, mergeFile);
      if (!m.vars) delete m.vars;
      if (!m.files) delete m.files;
      return m;
    }) ?? [];
  const ids = new Set(out.blocks.map((b) => b.id));
  out.edges = out.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  out.updatedAt = Math.max(local.updatedAt, stored.updatedAt);
  return out;
}

/**
 * Copy `src` into `target` in place, keeping the objects that didn't change (a block being dragged
 * or edited keeps its identity): top-level fields, then each block's fields by id.
 */
export function adoptWorkflow(target: Workflow, src: Workflow): boolean {
  let changed = false;
  const assign = (t: Record<string, unknown>, s: Record<string, unknown>, skip: string[] = []) => {
    for (const k of new Set([...Object.keys(t), ...Object.keys(s)])) {
      if (skip.includes(k) || same(t[k], s[k])) continue;
      changed = true;
      if (s[k] === undefined) delete t[k];
      else t[k] = s[k];
    }
  };
  assign(target as unknown as Record<string, unknown>, src as unknown as Record<string, unknown>, ["blocks", "updatedAt"]);
  target.updatedAt = src.updatedAt;
  const have = new Map(target.blocks.map((b) => [b.id, b]));
  const blocks = src.blocks.map((b) => {
    const t = have.get(b.id);
    if (!t) {
      changed = true;
      return b;
    }
    assign(t as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>);
    return t;
  });
  if (blocks.length !== target.blocks.length || blocks.some((b, i) => b !== target.blocks[i])) changed = true;
  target.blocks = blocks;
  return changed;
}
