// One app as files, for a local agent (workflow/chat-tab.ts). The files are those of a workspace folder
// (workflow/folder-format.ts), but they exist only here: read from the app in IndexedDB, and
// written back to it. Nothing touches the computer's disk. The first part is pure; AppFs at the
// end reads and saves through the store.

import { APP_JSON, README, RUNS_DIR, FILES_DIR, fromFolder, isSlug, toFolder, type FolderIn } from "../workflow/folder-format";
import type { Block, Workflow } from "../workflow/model";

export type Change = { path: string; content: string } | { path: string; delete: true };

export interface Edited {
  path: string;
  before?: string;
  after?: string;
}

export interface Applied {
  wf: Workflow;
  slugs: Record<string, string>;
  edited: Edited[];
  /** Titles of blocks that ran on websites and were switched off, because their code changed. */
  switchedOff: string[];
}

/** An app path as the tools take it. Throws for anything that isn't a plain path inside the app. */
export function appPath(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw new Error("path must be a file path inside the app, such as blocks/main/index.html");
  const path = v.trim().replace(/^(\.\/)+/, "");
  if (path.length > 300 || /^[/~]|^[A-Za-z]:|\\|\0/.test(path) || path.split("/").some((p) => !p || p === "." || p === "..")) {
    throw new Error(`"${v}" is not a path inside the app. Use paths such as app.json, globals/style.css or blocks/main/index.html`);
  }
  return path;
}

/** Why the agent can't write `path`, or null. */
function refused(path: string): string | null {
  const parts = path.split("/");
  if (path === README) return `${README} is generated; it can't be changed`;
  if (parts[0] === RUNS_DIR) return `${RUNS_DIR} doesn't exist here: run_app and run_tests return their results`;
  if (path === APP_JSON) return null;
  if (parts.includes(FILES_DIR) && parts.length > 2) return `${path}: binary files can't be changed from here; ask the user to add or remove them`;
  if (parts[0] === "globals" && parts.length === 2) return null;
  if (parts[0] === "blocks" && parts.length === 3 && isSlug(parts[1])) return null;
  return `${path}: files go in globals/<name> or blocks/<block>/<name> (or are app.json)`;
}

export interface AppFiles extends FolderIn {
  slugs: Record<string, string>;
}

export function filesOf(wf: Workflow, prevSlugs: Record<string, string> = {}): AppFiles {
  const out = toFolder(wf, prevSlugs);
  const texts = new Map<string, string>();
  const binaries: AppFiles["binaries"] = new Map();
  for (const [path, e] of out.entries) {
    if ("text" in e) texts.set(path, e.text);
    else binaries.set(path, { size: e.file.size, mime: e.file.mime, changed: false });
  }
  return { texts, binaries, slugs: out.slugs };
}

const code = (b: Block) => JSON.stringify([b.components.map((c) => [c.name, c.kind, c.content]), b.mode, b.page?.matches, b.page?.start]);
const shared = (wf: Workflow) => JSON.stringify(wf.globals.map((c) => [c.name, c.kind, c.content]));
const listed = (v: readonly unknown[] | undefined) => new Set((v ?? []).map((x) => JSON.stringify(x)));

/** The app after `changes`, all or nothing: throws with what is wrong, and then nothing changed. */
export function applyChanges(wf: Workflow, prevSlugs: Record<string, string>, changes: Change[]): Applied {
  if (!changes.length) throw new Error("No files to write");
  const files = filesOf(wf, prevSlugs);
  const edited: Edited[] = [];
  for (const c of changes) {
    const path = appPath(c.path);
    const no = refused(path);
    if (no) throw new Error(no);
    if (edited.some((e) => e.path === path)) throw new Error(`${path} is listed twice`);
    const before = files.texts.get(path);
    if ("delete" in c) {
      if (path === APP_JSON) throw new Error(`${APP_JSON} can't be deleted`);
      if (before === undefined) throw new Error(`${path} doesn't exist`);
      files.texts.delete(path);
      edited.push({ path, before });
    } else {
      if (typeof c.content !== "string") throw new Error(`${path}: content must be text`);
      files.texts.set(path, c.content);
      edited.push({ path, ...(before === undefined ? {} : { before }), after: c.content });
    }
  }
  const read = fromFolder(files, wf, files.slugs);
  if (!read.ok) throw new Error(`Nothing was saved. ${read.errors.join("\n")}`);
  // A name the format ignores would vanish without a word: say so instead.
  const ignored = read.warnings.filter((w) => edited.some((e) => w.startsWith(`${e.path}:`)));
  if (ignored.length) throw new Error(`Nothing was saved. ${ignored.join("\n")}`);
  const next = read.workflow;

  // What only the user decides.
  const modules = listed(wf.modules);
  if ((next.modules ?? []).some((m) => !modules.has(JSON.stringify(m)))) throw new Error("Nothing was saved. Only the user adds modules to an app: ask them to do it in the app's Modules tab");
  for (const b of next.blocks) {
    const had = listed(wf.blocks.find((x) => x.id === b.id)?.skills);
    if ((b.skills ?? []).some((s) => !had.has(JSON.stringify(s)))) throw new Error(`Nothing was saved. Only the user adds skills to a block (${b.title})`);
  }

  // A block switched on for websites never runs code the user hasn't switched on.
  const switchedOff: string[] = [];
  const globalsChanged = shared(wf) !== shared(next);
  for (const b of next.blocks) {
    const old = wf.blocks.find((x) => x.id === b.id);
    if (old?.page?.enabled && (globalsChanged || code(old) !== code(b))) {
      if (b.page) b.page = { ...b.page, enabled: false };
      switchedOff.push(b.title);
    }
  }
  return { wf: next, slugs: read.slugs, edited, switchedOff };
}

/** `old` replaced by `text`; it must be there exactly once. */
export function replaceOnce(content: string, old: string, text: string, path: string): string {
  if (!old) throw new Error("old_text is empty: give the exact text to replace");
  const at = content.indexOf(old);
  if (at < 0) throw new Error(`${path}: old_text isn't in the file. Read the file again and copy the text exactly, spaces and line breaks included`);
  if (content.indexOf(old, at + 1) >= 0) throw new Error(`${path}: old_text is in the file more than once. Include more of the lines around it`);
  return content.slice(0, at) + text + content.slice(at + old.length);
}

const READ_LINES = 1500;
const READ_CHARS = 60_000;

/** Lines of a file, saying what was left out. */
export function readLines(content: string, from = 1, count = READ_LINES): string {
  const lines = content.split("\n");
  const start = Math.max(1, Math.floor(from));
  if (start > lines.length) throw new Error(`The file has ${lines.length} lines`);
  let end = Math.min(lines.length, start - 1 + Math.max(1, Math.min(READ_LINES, Math.floor(count))));
  let text = lines.slice(start - 1, end).join("\n");
  while (text.length > READ_CHARS && end > start) {
    end = start - 1 + Math.max(1, Math.floor((end - start + 1) / 2));
    text = lines.slice(start - 1, end).join("\n");
  }
  if (text.length > READ_CHARS) text = `${text.slice(0, READ_CHARS)}\n[line cut: ${text.length} characters]`;
  return start === 1 && end === lines.length ? text : `${text}\n[lines ${start}-${end} of ${lines.length}]`;
}

const HITS = 100;

/** Lines that contain `query` (any case), as path:line: text. */
export function searchFiles(files: AppFiles, query: unknown): string {
  if (typeof query !== "string" || !query) throw new Error("query must be the text to look for");
  const q = query.toLowerCase();
  const out: string[] = [];
  for (const [path, text] of files.texts) {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].toLowerCase().includes(q)) continue;
      if (out.length >= HITS) return `${out.join("\n")}\n[more than ${HITS} matches: search for something more specific]`;
      out.push(`${path}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
    }
  }
  return out.join("\n") || "No matches";
}

export function listFiles(files: AppFiles): string {
  return [
    ...[...files.texts].map(([p, t]) => `${p} (${t.length} characters)`),
    ...[...files.binaries].map(([p, b]) => `${p} (${b.mime}, ${b.size} bytes, binary: can't be read here)`),
  ].sort().join("\n");
}

/** What changed, for the chat's card: the lines between the first and last difference. */
export function diffText(e: Edited): string {
  const a = e.before?.split("\n") ?? [];
  const b = e.after?.split("\n") ?? [];
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let end = 0;
  while (end < a.length - s && end < b.length - s && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const part = (sign: string, lines: string[]) => {
    const shown = lines.slice(0, 80).map((l) => `${sign} ${l}`);
    return lines.length > 80 ? [...shown, `${sign} … ${lines.length - 80} more lines`] : shown;
  };
  const what = e.before === undefined ? "new file" : e.after === undefined ? "deleted" : `line ${s + 1}`;
  return [`${e.path} (${what})`, ...part("-", a.slice(s, a.length - end)), ...part("+", b.slice(s, b.length - end))].join("\n");
}

// ---- Reading and saving ------------------------------------------------------------

export interface AppStore {
  get(id: string): Promise<Workflow | undefined>;
  saveMerged(base: Workflow, local: Workflow): Promise<Workflow>;
}

/** The files of one app, always as stored now: the user and other pages may be editing it too. */
export class AppFs {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly id: string,
    private store: AppStore,
    /** Block id → folder name: stays the same while the agent works. */
    private slugs: Record<string, string> = {},
    /** Around every save: the app before it, and as saved. */
    private saved: (before: Workflow, after: Workflow, a: Applied) => void | Promise<void> = () => {},
  ) {}

  private async app(): Promise<Workflow> {
    const wf = await this.store.get(this.id);
    if (!wf) throw new Error("This app was deleted");
    if (wf.untrusted) throw new Error("This app was imported: the user has to allow its scripts first");
    return wf;
  }

  async files(): Promise<AppFiles> {
    const files = filesOf(await this.app(), this.slugs);
    this.slugs = files.slugs;
    return files;
  }

  async read(path: unknown, from?: number, count?: number): Promise<string> {
    const p = appPath(path);
    const files = await this.files();
    const text = files.texts.get(p);
    if (text === undefined) throw new Error(files.binaries.has(p) ? `${p} is a binary file: it can't be read here` : `${p} doesn't exist. list_files shows the app's files`);
    return readLines(text, from, count);
  }

  /** `make` gets the files as they are now, so an edit never works on an old copy. */
  write(make: (files: AppFiles) => Change[]): Promise<Applied> {
    const next = this.queue.then(async () => {
      const wf = await this.app();
      const applied = applyChanges(wf, this.slugs, make(filesOf(wf, this.slugs)));
      const after = await this.store.saveMerged(wf, applied.wf);
      this.slugs = applied.slugs;
      await this.saved(wf, after, applied);
      return applied;
    });
    this.queue = next.catch(() => {});
    return next;
  }

  /** The block a folder name (or title, or id) means, as its id. */
  async blockId(ref: string): Promise<string> {
    await this.files();
    return Object.entries(this.slugs).find(([, dir]) => dir === ref.replace(/^blocks\//, "").replace(/\/$/, ""))?.[0] ?? ref;
  }
}
