// An app as a folder on disk (`<workspace>/<app>/`), so it can be written in an IDE or by a coding
// agent and run in the extension (folder-sync.ts keeps the two in step). Pure: no DOM, no storage;
// unit-tested, and used by scripts/app-folder.mjs too.
//
//   app.json                 the app: format, version, id, name, description, backends, LLM roles,
//                            where blocks run, edges (by block folder), modules, app {icon, mainBlock},
//                            global variables (definitions), kinds (component kind overrides)
//   globals/<component>      global components; the file name is the component name
//   globals/files/<file>     global binary files
//   blocks/<dir>/block.json  a block: title, instruction, position, mode, ui, location, uiSize,
//                            startUrl, closeTabsAfter, skills, page (never its on/off switch), backend,
//                            llms, vars, kinds
//   blocks/<dir>/<component> its private components
//   blocks/<dir>/files/<f>   its private binary files
//   README.md                the generated summary; never read
//   .runs/                   what the extension reports (runs, tests, sync); never read
//
// A component's kind comes from its extension (.js script, .html html, .css css, .json dataset,
// anything else text) unless `kinds` names it. What an export never carries never goes to disk
// either: untrusted, auto-run, the Drive and folder links, a page block's switch, variable values,
// run records, keys and settings. Reading keeps ids stable: blocks by folder, the rest by name.

import { exportWorkflow, importApp, importWorkflow, summarize, FORMAT, VERSION, type FileData } from "./portable";
import { guessMime } from "./file-bytes";

// For scripts/app-folder.mjs.
export { guessMime, importApp, importWorkflow };
import { COMPONENT_KINDS, LIMITS, newId, validateName, type Block, type Component, type ComponentKind, type FileMeta, type Variable, type Workflow } from "./model";

export const APP_FOLDER_FORMAT = "agent-browser-toolkit/app-folder";
export const APP_FOLDER_VERSION = 1;
export const APP_JSON = "app.json";
export const BLOCK_JSON = "block.json";
export const README = "README.md";
export const RUNS_DIR = ".runs";
export const FILES_DIR = "files";

/** What toFolder writes at a path: text, or one of the app's binary files (its bytes are in the store). */
export type OutEntry = { text: string } | { file: FileMeta };

export interface FolderOut {
  entries: Map<string, OutEntry>;
  /** Block id → its folder name under blocks/. */
  slugs: Record<string, string>;
  warnings: string[];
}

/** What fromFolder reads: text files by path, and binary files (under a files/ folder) by path. */
export interface FolderIn {
  texts: Map<string, string>;
  binaries: Map<string, { size: number; mime: string; changed?: boolean }>;
}

export type FolderRead =
  | {
      ok: true;
      workflow: Workflow;
      slugs: Record<string, string>;
      /** The id app.json names (when it is one). */
      declaredId?: string;
      /** Binary files whose bytes must be stored: path → file id. */
      blobs: Array<{ path: string; fileId: string }>;
      warnings: string[];
    }
  | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** The kind a component name implies. */
export function kindFor(name: string): ComponentKind {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  if (ext === "js") return "script";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "css") return "css";
  if (ext === "json") return "dataset";
  return "text";
}

/** Extensions of files that are bytes, not text: they belong under files/, not as components. */
const BINARY_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|mp3|wav|ogg|m4a|flac|webm|mp4|mov|pdf|zip|gz|wasm|woff2?|ttf|otf)$/i;
export const isBinaryName = (name: string) => BINARY_EXT.test(name);

/** A folder name for a block title: lowercase letters, digits and dashes. */
export function slugify(title: string, fallback = "block"): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || fallback;
}

const SLUG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
export const isSlug = (s: unknown): s is string => typeof s === "string" && SLUG.test(s) && s !== "." && s !== "..";

/** `base`, or `base-2`, `base-3`… when taken. */
export function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** Component names that can't be files of their scope's folder (they are the format's own). */
const reserved = (scope: "global" | "block", name: string) => name === FILES_DIR || (scope === "block" && name === BLOCK_JSON);

/** Folder names for every block: the ones they had (`prev`), new ones from their titles. */
export function blockSlugs(wf: Workflow, prev: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const taken = new Set<string>();
  for (const b of wf.blocks) {
    const p = prev[b.id];
    if (isSlug(p) && !taken.has(p)) {
      out[b.id] = p;
      taken.add(p);
    }
  }
  for (const b of wf.blocks) {
    if (out[b.id]) continue;
    const s = uniqueName(slugify(b.title), taken);
    out[b.id] = s;
    taken.add(s);
  }
  return out;
}

/** Kind overrides: components whose kind isn't the one their name implies. */
function kindsOf(cs: Component[]): Record<string, ComponentKind> | undefined {
  const k = Object.fromEntries(cs.filter((c) => c.kind !== kindFor(c.name)).map((c) => [c.name, c.kind]));
  return Object.keys(k).length ? k : undefined;
}

/** The app as folder entries, paths relative to the app's folder. */
export function toFolder(wf: Workflow, prevSlugs: Record<string, string> = {}): FolderOut {
  const slugs = blockSlugs(wf, prevSlugs);
  const entries = new Map<string, OutEntry>();
  const warnings: string[] = [];
  const pw = exportWorkflow(wf).workflow;
  const at = (id: string) => slugs[id];

  const globalKinds = kindsOf(wf.globals);
  const app = {
    format: APP_FOLDER_FORMAT,
    version: APP_FOLDER_VERSION,
    id: wf.id,
    name: pw.name,
    description: pw.description,
    ...(pw.defaultBackend ? { defaultBackend: pw.defaultBackend } : {}),
    ...(pw.llms ? { llms: pw.llms } : {}),
    ...(pw.blockLocation ? { blockLocation: pw.blockLocation } : {}),
    ...(pw.vars ? { vars: pw.vars } : {}),
    edges: pw.edges.map((e) => ({ from: at(e.from), to: at(e.to) })),
    ...(pw.modules ? { modules: pw.modules } : {}),
    ...(pw.app ? { app: { ...(pw.app.icon ? { icon: pw.app.icon } : {}), ...(pw.app.mainBlock && at(pw.app.mainBlock) ? { mainBlock: at(pw.app.mainBlock) } : {}) } } : {}),
    ...(globalKinds ? { kinds: globalKinds } : {}),
  };
  entries.set(APP_JSON, { text: json(app) });
  entries.set(README, { text: `${summarize(wf).replace(/\n\nImport this file in [^\n]*$/, "")}\n\n_Generated by the extension from this folder; edits here are overwritten._\n` });

  for (const c of wf.globals) {
    if (reserved("global", c.name)) warnings.push(`globals/${c.name}: this name can't be a file there; rename the component`);
    else entries.set(`globals/${c.name}`, { text: c.content });
  }
  for (const f of wf.files ?? []) entries.set(`globals/${FILES_DIR}/${f.name}`, { file: f });

  pw.blocks.forEach((pb, i) => {
    const block = wf.blocks[i];
    const dir = `blocks/${at(block.id)}`;
    const { id: _id, components: _components, ...rest } = pb;
    const kinds = kindsOf(block.components);
    entries.set(`${dir}/${BLOCK_JSON}`, { text: json({ ...rest, ...(kinds ? { kinds } : {}) }) });
    for (const c of block.components) {
      if (reserved("block", c.name)) warnings.push(`${dir}/${c.name}: this name can't be a file there; rename the component`);
      else entries.set(`${dir}/${c.name}`, { text: c.content });
    }
    for (const f of block.files ?? []) entries.set(`${dir}/${FILES_DIR}/${f.name}`, { file: f });
  });
  return { entries, slugs, warnings };
}

/** Whether a component of `scope` is written to disk (reserved names aren't, and so are kept as they are). */
const onDisk = (scope: "global" | "block", c: Component) => !reserved(scope, c.name);

/** Rewrite the import's positions ("blocks[2].components[1]") as folder paths. */
function pathify(message: string, dirs: string[], names: Map<string, string[]>, globals: string[]): string {
  return message
    .replace(/blocks\[(\d+)\]\.components\[(\d+)\]/g, (m, i, j) => {
      const dir = dirs[Number(i)];
      const name = names.get(dir)?.[Number(j)];
      return dir && name ? `blocks/${dir}/${name}` : m;
    })
    .replace(/blocks\[(\d+)\]/g, (m, i) => (dirs[Number(i)] ? `blocks/${dirs[Number(i)]}/${BLOCK_JSON}` : m))
    .replace(/globals\[(\d+)\]/g, (m, i) => (globals[Number(i)] ? `globals/${globals[Number(i)]}` : m))
    .replace(/^workflow\./, `${APP_JSON}: `);
}

const APP_FIELDS = ["format", "version", "id", "name", "description", "defaultBackend", "llms", "blockLocation", "vars", "edges", "modules", "app", "kinds"];

function readKinds(v: unknown, where: string, errors: string[]): Record<string, ComponentKind> {
  if (v === undefined) return {};
  if (!isObj(v)) {
    errors.push(`${where}: kinds must be an object of component name → kind`);
    return {};
  }
  const out: Record<string, ComponentKind> = {};
  for (const [name, kind] of Object.entries(v)) {
    if (!COMPONENT_KINDS.includes(kind as ComponentKind)) errors.push(`${where}: kinds.${name} must be one of ${COMPONENT_KINDS.join(", ")}`);
    else out[name] = kind as ComponentKind;
  }
  return out;
}

function parseJsonFile(text: string | undefined, path: string, errors: string[]): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const v = JSON.parse(text);
    if (!isObj(v)) {
      errors.push(`${path}: must be a JSON object`);
      return undefined;
    }
    return v;
  } catch (e) {
    errors.push(`${path}: not valid JSON (${(e as Error).message})`);
    return undefined;
  }
}

/**
 * Read an app folder. Strict like an import (portable.ts), and all or nothing: any error and
 * nothing is read. `current` is the app as stored (ids, run records, variable values, files and
 * local-only fields carry over from it); `prevSlugs` its blocks' folder names.
 */
export function fromFolder(input: FolderIn, current?: Workflow, prevSlugs: Record<string, string> = {}): FolderRead {
  const errors: string[] = [];
  const warnings: string[] = [];
  const now = Date.now();
  const appRaw = parseJsonFile(input.texts.get(APP_JSON), APP_JSON, errors);
  if (!input.texts.has(APP_JSON)) errors.push(`${APP_JSON} is missing`);
  if (!appRaw) return { ok: false, errors };
  if (appRaw.format !== APP_FOLDER_FORMAT) errors.push(`${APP_JSON}: format must be "${APP_FOLDER_FORMAT}"`);
  if (appRaw.version !== APP_FOLDER_VERSION) errors.push(`${APP_JSON}: version ${String(appRaw.version)} is not supported (expected ${APP_FOLDER_VERSION})`);
  const extra = Object.keys(appRaw).filter((k) => !APP_FIELDS.includes(k));
  if (extra.length) errors.push(`${APP_JSON}: unknown field ${extra.map((k) => `"${k}"`).join(", ")}`);
  const globalKinds = readKinds(appRaw.kinds, APP_JSON, errors);

  // Sort what is on disk into scopes.
  const globals: Array<{ name: string; content: string }> = [];
  const blockDirs = new Map<string, { json?: string; comps: Array<{ name: string; content: string }> }>();
  const fileEntries: Array<{ scope: string | null; name: string; path: string; size: number; mime: string; changed?: boolean }> = [];
  const dirOf = (d: string) => {
    let e = blockDirs.get(d);
    if (!e) blockDirs.set(d, (e = { comps: [] }));
    return e;
  };
  for (const [path, content] of input.texts) {
    const parts = path.split("/");
    if (parts[0] === RUNS_DIR || path === README || path === APP_JSON || parts.length === 1) continue;
    if (parts[0] === "globals" && parts.length === 2) {
      globals.push({ name: parts[1], content });
    } else if (parts[0] === "blocks" && parts.length === 3) {
      if (!isSlug(parts[1])) {
        warnings.push(`${path}: "${parts[1]}" isn't a usable block folder name (letters, digits, _ - .); ignored`);
        continue;
      }
      const d = dirOf(parts[1]);
      if (parts[2] === BLOCK_JSON) d.json = content;
      else d.comps.push({ name: parts[2], content });
    } else warnings.push(`${path}: not part of the app format; ignored`);
  }
  for (const [path, meta] of input.binaries) {
    const parts = path.split("/");
    if (parts[0] === RUNS_DIR) continue;
    if (parts[0] === "globals" && parts.length === 3 && parts[1] === FILES_DIR) fileEntries.push({ scope: null, name: parts[2], path, ...meta });
    else if (parts[0] === "blocks" && parts.length === 4 && parts[2] === FILES_DIR && isSlug(parts[1])) {
      dirOf(parts[1]);
      fileEntries.push({ scope: parts[1], name: parts[3], path, ...meta });
    } else warnings.push(`${path}: not part of the app format; ignored`);
  }

  // Components: text files only. A binary at the top of a scope belongs under files/.
  const asComponents = (list: Array<{ name: string; content: string }>, kinds: Record<string, ComponentKind>, dir: string) =>
    list
      .filter(({ name }) => {
        if (validateName(name)) {
          warnings.push(`${dir}/${name}: ${validateName(name)}; ignored`);
          return false;
        }
        if (isBinaryName(name)) {
          warnings.push(`${dir}/${name}: binary files go in ${dir}/${FILES_DIR}/; ignored`);
          return false;
        }
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, content }) => ({ name, kind: kinds[name] ?? kindFor(name), content }));

  // Blocks: the ones the app has keep their order; new folders follow, by name.
  const bySlug = new Map<string, Block>();
  if (current) for (const b of current.blocks) if (prevSlugs[b.id]) bySlug.set(prevSlugs[b.id], b);
  const known = current ? current.blocks.map((b) => prevSlugs[b.id]).filter((s): s is string => !!s && blockDirs.has(s)) : [];
  const dirs = [...known, ...[...blockDirs.keys()].filter((d) => !known.includes(d)).sort()];
  const names = new Map<string, string[]>();
  const blocks = dirs.map((dir) => {
    const d = blockDirs.get(dir)!;
    const where = `blocks/${dir}/${BLOCK_JSON}`;
    const raw = d.json === undefined ? { title: bySlug.get(dir)?.title ?? dir } : parseJsonFile(d.json, where, errors) ?? {};
    const { kinds, ...meta } = raw as Record<string, unknown> & { kinds?: unknown };
    if (isObj(meta.page) && "enabled" in meta.page) warnings.push(`${where}: page.enabled is ignored; only you switch a page block on, in the extension`);
    if ("id" in meta || "components" in meta) errors.push(`${where}: "id" and "components" aren't block.json fields (components are the folder's files)`);
    const comps = asComponents(d.comps, readKinds(kinds, where, errors), `blocks/${dir}`);
    names.set(dir, comps.map((c) => c.name));
    return { ...meta, id: dir, title: typeof meta.title === "string" ? meta.title : dir, components: comps };
  });
  const globalComps = asComponents(globals, globalKinds, "globals");
  const mainBlock = isObj(appRaw.app) ? appRaw.app.mainBlock : undefined;
  if (mainBlock !== undefined && !blockDirs.has(String(mainBlock))) errors.push(`${APP_JSON}: app.mainBlock "${String(mainBlock)}" is not a folder under blocks/`);
  if (errors.length) return { ok: false, errors };

  // The strict import does the checking (limits, names, kinds, pages, roles, loops).
  const file = {
    format: FORMAT,
    version: VERSION,
    workflow: {
      name: appRaw.name,
      description: appRaw.description ?? "",
      schema: 2,
      ...(current ? { view: current.view } : {}),
      ...(appRaw.defaultBackend !== undefined ? { defaultBackend: appRaw.defaultBackend } : {}),
      ...(appRaw.llms !== undefined ? { llms: appRaw.llms } : {}),
      ...(appRaw.blockLocation !== undefined ? { blockLocation: appRaw.blockLocation } : {}),
      globals: globalComps,
      ...(appRaw.vars !== undefined ? { vars: appRaw.vars } : {}),
      blocks,
      edges: appRaw.edges ?? [],
      ...(appRaw.modules !== undefined ? { modules: appRaw.modules } : {}),
      ...(appRaw.app !== undefined ? { app: appRaw.app } : {}),
    },
  };
  let parsed: Workflow;
  try {
    if (typeof appRaw.name !== "string") throw new Error(`${APP_JSON}: name must be text`);
    parsed = importWorkflow(JSON.stringify(file));
  } catch (e) {
    return { ok: false, errors: [pathify((e as Error).message, dirs, names, globalComps.map((c) => c.name))] };
  }

  // Stable ids: blocks by folder, components, variables and files by name.
  const idOf = new Map<string, string>(); // import id → kept id
  const slugs: Record<string, string> = {};
  const outBlocks = parsed.blocks.map((b, i) => {
    const dir = dirs[i];
    const cur = bySlug.get(dir);
    const id = cur?.id ?? b.id;
    idOf.set(b.id, id);
    slugs[id] = dir;
    const out: Block = { ...b, id, components: keepComponents(b.components, cur?.components, now) };
    const vars = keepVars(b.vars, cur?.vars, now);
    if (vars) out.vars = vars;
    else delete out.vars;
    // Kept from what is stored: the run record, the page switch while the patterns stay the same, and
    // components whose names can't be files.
    if (cur?.lastRun) out.lastRun = cur.lastRun;
    if (cur?.parentId) out.parentId = cur.parentId;
    if (out.page && cur?.page?.enabled && JSON.stringify(cur.page.matches) === JSON.stringify(out.page.matches)) out.page.enabled = true;
    if (cur) out.components.push(...cur.components.filter((c) => !onDisk("block", c)));
    return out;
  });

  const blobs: Array<{ path: string; fileId: string }> = [];
  const files = (scope: string | null, curFiles: FileMeta[] | undefined): FileMeta[] | undefined => {
    const list = fileEntries.filter((f) => f.scope === scope).sort((a, b) => a.name.localeCompare(b.name));
    const out: FileMeta[] = [];
    for (const f of list) {
      const nameError = validateName(f.name);
      if (nameError) {
        warnings.push(`${f.path}: ${nameError}; ignored`);
        continue;
      }
      if (f.size > LIMITS.fileBytes) {
        warnings.push(`${f.path}: a file is at most ${LIMITS.fileBytes / 1_000_000} MB; ignored`);
        continue;
      }
      if (out.length >= LIMITS.filesPerScope) {
        warnings.push(`${f.path}: at most ${LIMITS.filesPerScope} files in a folder; ignored`);
        continue;
      }
      const cur = curFiles?.find((x) => x.name === f.name);
      if (cur && f.changed === false && cur.size === f.size) {
        out.push(cur);
        continue;
      }
      const meta: FileMeta = { id: cur?.id ?? newId("f_"), name: f.name, mime: f.mime, size: f.size, updatedAt: now };
      out.push(meta);
      blobs.push({ path: f.path, fileId: meta.id });
    }
    return out.length ? out : undefined;
  };
  const gFiles = files(null, current?.files);
  outBlocks.forEach((b, i) => {
    const f = files(dirs[i], bySlug.get(dirs[i])?.files);
    if (f) b.files = f;
    else delete b.files;
  });

  const wf: Workflow = {
    ...parsed,
    id: current?.id ?? parsed.id,
    createdAt: current?.createdAt ?? now,
    updatedAt: current?.updatedAt ?? now,
    view: current?.view ?? parsed.view,
    globals: [...keepComponents(parsed.globals, current?.globals, now), ...(current?.globals.filter((c) => !onDisk("global", c)) ?? [])],
    blocks: outBlocks,
    edges: parsed.edges.map((e) => ({ from: idOf.get(e.from) ?? e.from, to: idOf.get(e.to) ?? e.to })),
  };
  delete wf.untrusted;
  const vars = keepVars(parsed.vars, current?.vars, now);
  if (vars) wf.vars = vars;
  else delete wf.vars;
  if (gFiles) wf.files = gFiles;
  else delete wf.files;
  if (wf.app?.mainBlock) wf.app = { ...wf.app, mainBlock: idOf.get(wf.app.mainBlock) ?? wf.app.mainBlock };
  // Local only: carried over from what is stored, never read from disk.
  for (const k of ["untrusted", "autoRun", "backendsReviewed", "drive", "folder"] as const) {
    if (current?.[k] !== undefined) (wf as unknown as Record<string, unknown>)[k] = current[k];
  }
  const declaredId = typeof appRaw.id === "string" && /^wf_[\w-]{1,60}$/.test(appRaw.id) ? appRaw.id : undefined;
  return { ok: true, workflow: wf, slugs, ...(declaredId ? { declaredId } : {}), blobs, warnings };
}

/** Components as read, keeping the stored ones' ids (and times, when unchanged). */
function keepComponents(read: Component[], cur: Component[] | undefined, now: number): Component[] {
  // The stored order first (disk has none), new ones after by name.
  const at = (c: Component) => {
    const i = cur?.findIndex((x) => x.name === c.name) ?? -1;
    return i < 0 ? Infinity : i;
  };
  const sorted = [...read].sort((a, b) => at(a) - at(b) || a.name.localeCompare(b.name));
  return sorted.map((c) => {
    const old = cur?.find((x) => x.name === c.name);
    if (!old) return { ...c, updatedAt: now };
    if (old.kind === c.kind && old.content === c.content) return old;
    return { ...c, id: old.id, updatedAt: now };
  });
}

/** Variables as read, keeping the stored ones' ids and values. */
function keepVars(read: Variable[] | undefined, cur: Variable[] | undefined, now: number): Variable[] | undefined {
  if (!read?.length) return undefined;
  const def = (v: Variable) => JSON.stringify([v.kind, v.initial, v.description, v.io, v.type, v.options]);
  return read.map((v) => {
    const old = cur?.find((x) => x.name === v.name);
    if (!old) return { ...v, updatedAt: now };
    if (def(old) === def(v)) return old;
    return { ...v, id: old.id, value: old.value, updatedAt: now };
  });
}

/** The app folder's id as app.json says, without reading the rest (the workspace scan). */
export function appJsonId(text: string): string | undefined {
  try {
    const v = JSON.parse(text);
    return isObj(v) && typeof v.id === "string" && /^wf_[\w-]{1,60}$/.test(v.id) ? v.id : undefined;
  } catch {
    return undefined;
  }
}

/** app.json with another id (a copied folder that became an app of its own). */
export function withAppJsonId(text: string, id: string): string {
  const v = JSON.parse(text) as Record<string, unknown>;
  const { format, version, id: _old, ...rest } = v;
  return json({ format, version, id, ...rest });
}

/**
 * An app file from a folder (the CLI's pack): an exportable copy with no id of its own. `read` gives
 * a binary file's bytes in base64, by path; without it files are left out.
 */
export function folderToExport(input: FolderIn, read?: (path: string) => string): ReturnType<typeof exportWorkflow> {
  const r = fromFolder(input);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  const files: FileData | undefined = read && new Map(r.blobs.map((b) => [b.fileId, read(b.path)]));
  return exportWorkflow(r.workflow, files);
}

/** The starter app a new workspace gets: one UI block that calls the model. */
export function exampleApp(): Workflow {
  const now = Date.now();
  const blockId = newId("s_");
  const c = (name: string, content: string): Component => ({ id: newId("c_"), name, kind: kindFor(name), content, updatedAt: now });
  return {
    id: newId("wf_"),
    name: "Hello app",
    description: "A starter app: edit blocks/hello/index.html and app.js, then run it in the extension.",
    schema: 2,
    createdAt: now,
    updatedAt: now,
    view: { x: 0, y: 0, zoom: 1 },
    globals: [],
    blocks: [
      {
        id: blockId,
        title: "Hello",
        instruction: "Ask the model something and show the answer.",
        position: { x: 120, y: 80 },
        components: [
          c("index.html", `<!doctype html>\n<link rel="stylesheet" href="style.css">\n<h1>Hello</h1>\n<form id="ask"><input id="q" placeholder="Ask the model…" autofocus> <button>Ask</button></form>\n<pre id="out"></pre>\n<script src="app.js"></script>\n`),
          c("app.js", `document.getElementById("ask").addEventListener("submit", async (e) => {\n  e.preventDefault();\n  const out = document.getElementById("out");\n  out.textContent = "…";\n  try {\n    out.textContent = await api.llm(document.getElementById("q").value);\n  } catch (err) {\n    out.textContent = String(err);\n  }\n});\n`),
          c("style.css", `body { font: 15px system-ui, sans-serif; margin: 16px; }\ninput { width: 70%; }\npre { white-space: pre-wrap; }\n`),
        ],
      },
    ],
    edges: [],
    app: { mainBlock: blockId },
  };
}
