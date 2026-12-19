// Workspace folders: apps kept in step with folders on disk, so they can be written in an IDE or by
// a coding agent and run here. The user links a folder (Build → Link workspace folder…, a click
// and the extension's own confirmation, which counts as Allow scripts for every app in it, those
// added later included); each subfolder with an app.json is an app (folder-format.ts).
//
// One extension page syncs a workspace at a time (a Web Lock per workspace): Build, an app's canvas
// or a block's tab, in a tab or the side panel. Each pass:
//   - finds the app folders: new ones become apps (trusted by the link), a renamed one relinks by
//     the id in its app.json, a copied one with an id in use becomes an app of its own, a gone one
//     marks its app "folder missing" and unlinks it; a folder whose app was deleted here is left alone;
//   - disk → app: when an app's files changed, reads them (all or nothing) and merges them in with
//     saveMerged against what was last synced, so what changed on disk wins and the rest stays;
//   - app → disk: writes the files whose content differs from what was last synced, and removes the
//     ones it wrote that the app no longer has (never any other file);
//   - writes .runs/: the sync's errors, each block's last run (errors with folder paths), tests.
// The `workflow-folders` channel carries state between extension pages (status, "these blocks
// changed on disk", test reports): never code, and block frames can't join it.

import { newId, type Block, type FileMeta, type Workflow } from "./model";
import { appJsonId, APP_JSON, exampleApp, FILES_DIR, fromFolder, isBinaryName, README, RUNS_DIR, slugify, toFolder, uniqueName, withAppJsonId, type FolderIn } from "./folder-format";
import { hashText, pickFolder, readPath, removePath, rootFrom, walk, writePath, type Dir, type FsFile, type Root } from "./folder-fs";
import { agentsGuide } from "./block-api";
import { folders, getFileBlob, getWorkflow, listWorkflows, putFileBlob, saveMerged, saveWorkflow, workspaces, onAnyWorkflowChange, type FolderRecord, type PathState, type WorkspaceRecord } from "./store";
import type { TestReport } from "./testing";

const AGENTS_MD = "AGENTS.md";
const POLL_MS = 1000;
const POLL_WATCHED_MS = 5000;
const SETTLE_MS = 150;

// ---- Messages between extension pages -------------------------------------------

export interface WorkspaceStatus {
  workspace: string;
  state: "synced" | "reconnect" | "error" | "starting";
  message?: string;
  at: number;
  /** Apps by workflow id: their folder, and the last read's error. */
  apps: Record<string, { dir: string; error?: string }>;
}

type FolderMsg =
  | { type: "status"; status: WorkspaceStatus }
  | { type: "status?" }
  | { type: "linked" | "unlinked" | "poke"; workspace: string }
  | { type: "changed"; wf: string; blocks: string[]; hotReload: boolean; runTests: boolean }
  | { type: "tests"; wf: string; report: TestReport | { error: string } };

const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("workflow-folders");
const listeners = new Set<(m: FolderMsg) => void>();
channel?.addEventListener("message", (ev: MessageEvent<FolderMsg>) => {
  for (const l of listeners) l(ev.data);
});
/** Send to the other pages and to this one (a BroadcastChannel doesn't deliver to its sender). */
function post(m: FolderMsg) {
  channel?.postMessage(m);
  for (const l of listeners) l(m);
}
const on = (l: (m: FolderMsg) => void) => listeners.add(l);

const statuses = new Map<string, WorkspaceStatus>();
const statusListeners = new Set<() => void>();
on((m) => {
  if (m.type !== "status") return;
  statuses.set(m.status.workspace, m.status);
  for (const l of statusListeners) l();
});

/** The last status each workspace's syncer reported. */
export function workspaceStatus(id: string): WorkspaceStatus | undefined {
  return statuses.get(id);
}

/** Call `cb` when a workspace's status changes; asks the syncers to report now. */
export function onWorkspaceStatus(cb: () => void) {
  statusListeners.add(cb);
  post({ type: "status?" });
}

/** Blocks of app `wfId` changed on disk: `cb` restarts the ones running here (hot reload), runs tests if asked. */
export function onFolderChange(wfId: string, cb: (blocks: string[], o: { hotReload: boolean; runTests: boolean }) => void) {
  on((m) => {
    if (m.type === "changed" && m.wf === wfId) cb(m.blocks, { hotReload: m.hotReload, runTests: m.runTests });
  });
}

/** Any app's files were read from disk (lists redraw). */
export function onAnyFolderChange(cb: () => void) {
  on((m) => {
    if (m.type === "changed") cb();
  });
}

/** A test run's report, for the app's .runs/ (when it is in a workspace). */
export function reportTests(wf: Workflow, report: TestReport | { error: string }) {
  if (wf.folder && !wf.folder.missing) post({ type: "tests", wf: wf.id, report });
}

// ---- Linking ---------------------------------------------------------------------

/** The folder a workspace names, if this page may use it now (`ask`: from a click, asks the user). */
async function rootOf(ws: WorkspaceRecord, ask = false): Promise<Root | null> {
  const root = rootFrom(ws.handle);
  if (!root) return null;
  return (await root.permission(ask)) === "granted" ? root : null;
}

/** App folders in a workspace: subfolders with an app.json. */
async function appDirs(root: Root): Promise<Map<string, { dir: Dir; appJson: FsFile }>> {
  const out = new Map<string, { dir: Dir; appJson: FsFile }>();
  for (const e of await root.entries()) {
    if (e.kind !== "directory" || e.name.startsWith(".")) continue;
    const dir = await root.dir(e.name);
    const appJson = dir && (await dir.file(APP_JSON));
    if (dir && appJson) out.set(e.name, { dir, appJson });
  }
  return out;
}

/**
 * Step one of linking: the user picks a folder (call from a click). Resolves with it, or null when
 * they cancel or it is already linked. Step two, after the user confirmed: `linkWorkspace`.
 */
export async function pickWorkspace(): Promise<{ root: Root; apps: number } | { already: string } | null> {
  const root = await pickFolder();
  if (!root) return null;
  for (const ws of await workspaces.all()) {
    const h = ws.handle as { isSameEntry?: (o: unknown) => Promise<boolean>; fake?: string };
    const st = root.stored as { fake?: string };
    if ((h.fake && h.fake === st.fake) || (h.isSameEntry && (await h.isSameEntry(root.stored).catch(() => false)))) return { already: ws.name };
  }
  return { root, apps: (await appDirs(root)).size };
}

/** Apps that linking a folder would write into it: every app not kept in a workspace folder now. */
export async function unlinkedApps(): Promise<Workflow[]> {
  return (await listWorkflows()).filter((w) => !w.folder || w.folder.missing);
}

/**
 * Link a picked folder (the user confirmed): AGENTS.md, and the user's apps that aren't in a
 * workspace yet, each as a new subfolder kept in step (`exportApps`; apps whose folder is already
 * there, by the id in its app.json, are left to the scan, which relinks them). A folder that ends up
 * with no app gets a starter app. Resolves with the workspace and how many apps were written.
 */
export async function linkWorkspace(root: Root, opts: { exportApps?: boolean } = {}): Promise<WorkspaceRecord & { exported: number }> {
  if ((await root.permission(true)) !== "granted") throw new Error("Chrome didn't allow the extension to edit that folder");
  const ws: WorkspaceRecord = { id: newId("ws_"), name: root.name, handle: root.stored, settings: { hotReload: true, runTestsOnChange: false }, createdAt: Date.now() };
  if (!(await root.file(AGENTS_MD))) await root.write(AGENTS_MD, agentsGuide());
  await workspaces.put(ws);
  const existing = await appDirs(root);
  const there = new Set<string>();
  for (const { appJson } of existing.values()) {
    const id = appJsonId(await appJson.text());
    if (id) there.add(id);
  }
  let exported = 0;
  if (opts.exportApps) {
    for (const wf of await unlinkedApps()) {
      if (there.has(wf.id)) continue;
      await writeApp(ws, root, wf);
      exported++;
    }
  }
  if (!existing.size && !exported) {
    const wf = await saveWorkflow(exampleApp());
    await writeApp(ws, root, wf);
  }
  post({ type: "linked", workspace: ws.id });
  return { ...ws, exported };
}

/** Unlink a workspace: its apps stay as they are, no longer kept in step; its folder is untouched. */
export async function unlinkWorkspace(id: string): Promise<void> {
  await workspaces.delete(id);
  for (const rec of await folders.all()) if (rec.workspace === id) await folders.delete(rec.id);
  for (const wf of await listWorkflows()) {
    if (wf.folder?.workspace !== id) continue;
    const next = structuredClone(wf);
    delete next.folder;
    await saveMerged(wf, next);
  }
  statuses.delete(id);
  post({ type: "unlinked", workspace: id });
}

/** Ask Chrome for the folder again (after a restart; from a click). */
export async function reconnectWorkspace(id: string): Promise<boolean> {
  const ws = await workspaces.get(id);
  if (!ws) return false;
  const ok = !!(await rootOf(ws, true));
  if (ok) post({ type: "poke", workspace: id });
  return ok;
}

export async function setWorkspaceSettings(id: string, settings: Partial<WorkspaceRecord["settings"]>): Promise<void> {
  const ws = await workspaces.get(id);
  if (!ws) return;
  ws.settings = { ...ws.settings, ...settings };
  await workspaces.put(ws);
  post({ type: "poke", workspace: id });
}

/** Save an app as a new folder of a workspace and keep it in step (from a click). */
export async function saveToWorkspace(wfId: string, wsId: string): Promise<string> {
  const ws = await workspaces.get(wsId);
  if (!ws) throw new Error("That workspace folder is no longer linked");
  const root = await rootOf(ws, true);
  if (!root) throw new Error(`Chrome didn't allow the extension to edit "${ws.name}"`);
  const wf = await getWorkflow(wfId);
  if (!wf) throw new Error("That app no longer exists");
  if (wf.folder && !wf.folder.missing) throw new Error("This app is already in a workspace folder");
  const dir = await writeApp(ws, root, wf);
  post({ type: "poke", workspace: ws.id });
  return `${ws.name}/${dir}`;
}

/** Write an app into a new folder of the workspace, record the link, and mark the app linked. */
async function writeApp(ws: WorkspaceRecord, root: Root, wf: Workflow): Promise<string> {
  const taken = new Set((await root.entries()).map((e) => e.name));
  const dir = uniqueName(slugify(wf.name, "app"), taken);
  const appDir = (await root.dir(dir, true))!;
  const linked: Workflow = { ...structuredClone(wf), folder: { workspace: ws.id, dir } };
  const rec: FolderRecord = { id: wf.id, workspace: ws.id, dir, slugs: {}, paths: {}, base: null };
  await writeOut(rec, appDir, linked);
  rec.base = await saveMerged(wf, linked);
  await folders.put(rec);
  return dir;
}

// ---- Syncing ---------------------------------------------------------------------

/** The hash of what the app writes at a path: its text, or which file version it is. */
const fileKey = (f: FileMeta) => `f:${f.id}:${f.size}:${f.updatedAt}`;

/** Write the app's files that differ from what was last synced; remove the ones it no longer has. Returns the paths written. */
async function writeOut(rec: FolderRecord, appDir: Dir, wf: Workflow): Promise<string[]> {
  const out = toFolder(wf, rec.slugs);
  rec.slugs = out.slugs;
  const wrote: string[] = [];
  for (const [path, entry] of out.entries) {
    const hash = "text" in entry ? hashText(entry.text) : fileKey(entry.file);
    if (rec.paths[path]?.hash === hash) continue;
    let data: string | Blob;
    if ("text" in entry) data = entry.text;
    else {
      const blob = await getFileBlob(wf.id, entry.file.id);
      if (!blob) continue;
      data = blob;
    }
    await writePath(appDir, path, data);
    const f = await readPath(appDir, path);
    rec.paths[path] = { size: f?.size ?? 0, lastModified: f?.lastModified ?? 0, hash };
    wrote.push(path);
  }
  for (const [path, st] of Object.entries(rec.paths)) {
    if (st.hash === undefined || out.entries.has(path)) continue;
    await removePath(appDir, path);
    delete rec.paths[path];
    wrote.push(path);
  }
  return wrote;
}

/** What is on disk under an app's folder (without .runs/), as size and time by path. */
const stateOf = (files: Map<string, FsFile>) => new Map([...files].map(([p, f]) => [p, { size: f.size, lastModified: f.lastModified }]));

function diskChanged(rec: FolderRecord, now: Map<string, { size: number; lastModified: number }>): boolean {
  const known = Object.keys(rec.paths);
  if (known.length !== now.size) return true;
  for (const p of known) {
    const a = rec.paths[p];
    const b = now.get(p);
    if (!b || a.size !== b.size || a.lastModified !== b.lastModified) return true;
  }
  return false;
}

const fingerprint = (now: Map<string, { size: number; lastModified: number }>) => JSON.stringify([...now].sort(([a], [b]) => a.localeCompare(b)));

/** Is it a binary file (under a files/ folder) rather than a component? */
const isFilePath = (p: string) => p.split("/").slice(-2, -1)[0] === FILES_DIR;

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", pdf: "application/pdf", json: "application/json", csv: "text/csv", txt: "text/plain", md: "text/markdown" };
const mimeOf = (name: string, type: string) => type || MIME[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""] || "application/octet-stream";

/** Read an app folder's files for fromFolder; `prev` says which binaries changed. */
async function readIn(files: Map<string, FsFile>, prev: Record<string, PathState>): Promise<FolderIn> {
  const texts = new Map<string, string>();
  const binaries = new Map<string, { size: number; mime: string; changed?: boolean }>();
  for (const [path, f] of files) {
    if (isFilePath(path)) {
      const p = prev[path];
      binaries.set(path, { size: f.size, mime: mimeOf(path, f.type), changed: !p || p.size !== f.size || p.lastModified !== f.lastModified });
    } else if (!isBinaryName(path) || path.split("/").length < 3) {
      if (f.size > 2_000_000) continue; // over a component's limit: fromFolder can't use it anyway
      texts.set(path, await f.text());
    } else texts.set(path, ""); // a binary where a component would be: fromFolder warns
  }
  return { texts, binaries };
}

/** Which blocks' code differs between two versions (all of them when a global component changed). */
function changedBlocks(a: Workflow, b: Workflow): string[] {
  const code = (cs: { name: string; kind: string; content: string }[]) => JSON.stringify(cs.map((c) => [c.name, c.kind, c.content]).sort());
  if (code(a.globals) !== code(b.globals)) return b.blocks.map((x) => x.id);
  const before = new Map(a.blocks.map((x) => [x.id, x]));
  return b.blocks.filter((x) => {
    const o = before.get(x.id);
    return !o || code(o.components) !== code(x.components) || o.mode !== x.mode || JSON.stringify(o.page?.matches) !== JSON.stringify(x.page?.matches);
  }).map((x) => x.id);
}

/** A block's last run for .runs/, its error's locations as folder paths. */
function runReport(wf: Workflow, block: Block, slugs: Record<string, string>) {
  const run = block.lastRun!;
  const locations: string[] = [];
  for (const m of (run.error ?? "").matchAll(/at ([\w.-]+) line (\d+):(\d+)/g)) {
    const own = block.components.some((c) => c.name === m[1]);
    const global = wf.globals.some((c) => c.name === m[1]);
    if (own || global) locations.push(`${own ? `blocks/${slugs[block.id]}` : "globals"}/${m[1]}:${m[2]}:${m[3]}`);
  }
  return { block: block.title, folder: `blocks/${slugs[block.id]}`, at: new Date(run.startedAt).toISOString(), ...run, ...(locations.length ? { locations } : {}) };
}

function testsMarkdown(report: TestReport | { error: string }): string {
  if ("error" in report) return `# Tests\n\nThe tests didn't run: ${report.error}\n`;
  const lines = [`# Tests: ${report.passed} passed, ${report.failed} failed (${report.total})`, ""];
  for (const r of report.results) {
    lines.push(`- ${r.status === "pass" ? "✓" : "✗"} ${r.file} › ${r.name} (${r.ms} ms)`);
    if (r.status !== "pass" && r.error) lines.push("", "```", r.error, ...(r.appErrors ?? []), "```", "");
  }
  return `${lines.join("\n")}\n`;
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** One workspace, synced by the page holding its lock. */
class WorkspaceSync {
  private stopped = false;
  private wake: (() => void) | null = null;
  private dirty = true;
  private status: WorkspaceStatus;
  private pendingTests = new Map<string, TestReport | { error: string }>();

  constructor(private id: string) {
    this.status = { workspace: id, state: "starting", at: Date.now(), apps: {} };
  }

  poke() {
    this.dirty = true;
    this.wake?.();
  }

  stop() {
    this.stopped = true;
    this.wake?.();
  }

  tests(wf: string, report: TestReport | { error: string }) {
    this.pendingTests.set(wf, report);
    this.poke();
  }

  private announced = 0;

  announce() {
    this.announced = Date.now();
    post({ type: "status", status: this.status });
  }

  /** One pass now (tests). */
  async once(): Promise<WorkspaceStatus> {
    const ws = await workspaces.get(this.id);
    const root = ws && (await rootOf(ws));
    if (!ws || !root) throw new Error("Not linked, or no access");
    this.status.apps = await this.pass(ws, root);
    return this.status;
  }

  private setStatus(s: Omit<WorkspaceStatus, "workspace" | "at"> & { at?: number }) {
    const next = { workspace: this.id, at: Date.now(), ...s };
    const same = JSON.stringify({ ...next, at: 0 }) === JSON.stringify({ ...this.status, at: 0 });
    this.status = next;
    // Pages redraw on each status: only when it changed, and now and then for "synced 20s ago".
    if (!same || Date.now() - this.announced > 20_000) this.announce();
  }

  /** Runs until stopped or unlinked. */
  async run(): Promise<void> {
    let watcher: { stop(): void; reliable: boolean } | null = null;
    try {
      while (!this.stopped) {
        const ws = await workspaces.get(this.id);
        if (!ws) return;
        const root = rootFrom(ws.handle);
        if (!root) return;
        if ((await root.permission(false)) !== "granted") {
          watcher?.stop();
          watcher = null;
          this.setStatus({ state: "reconnect", message: `Chrome needs your OK to use "${ws.name}" again`, apps: this.status.apps });
          await this.sleep(POLL_WATCHED_MS);
          continue;
        }
        watcher ??= root.watch(() => this.poke());
        try {
          const apps = await this.pass(ws, root);
          this.setStatus({ state: Object.values(apps).some((a) => a.error) ? "error" : "synced", apps });
        } catch (e) {
          this.setStatus({ state: "error", message: (e as Error).message, apps: this.status.apps });
        }
        await this.sleep(watcher.reliable ? POLL_WATCHED_MS : POLL_MS);
      }
    } finally {
      watcher?.stop();
    }
  }

  private sleep(ms: number): Promise<void> {
    if (this.dirty || this.stopped) {
      this.dirty = false;
      return new Promise((r) => setTimeout(r, SETTLE_MS));
    }
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wake = () => {
        this.wake = null;
        // Let a burst of saves settle.
        setTimeout(done, SETTLE_MS);
      };
    }).then(() => {
      this.dirty = false;
    });
  }

  /** One pass over the workspace; resolves with its apps. */
  private async pass(ws: WorkspaceRecord, root: Root): Promise<WorkspaceStatus["apps"]> {
    const dirs = await appDirs(root);
    const all = await listWorkflows();
    const byId = new Map(all.map((w) => [w.id, w]));
    const recs = (await folders.all()).filter((r) => r.workspace === ws.id);
    const apps: WorkspaceStatus["apps"] = {};
    let wsChanged = false;

    // Apps deleted here: their folders stay, left alone until their app.json changes.
    const live: FolderRecord[] = [];
    for (const rec of recs) {
      const wf = byId.get(rec.id);
      if (wf?.folder?.workspace === ws.id && wf.folder.dir === rec.dir && !wf.folder.missing) {
        live.push(rec);
        continue;
      }
      if (!wf) {
        const appJson = dirs.get(rec.dir)?.appJson;
        if (appJson) {
          (ws.ignored ??= {})[rec.dir] = appJson.lastModified;
          wsChanged = true;
        }
      }
      await folders.delete(rec.id);
    }

    const done = new Set<string>();
    for (const [dir, { dir: appDir, appJson }] of dirs) {
      const ignoredAt = ws.ignored?.[dir];
      if (ignoredAt !== undefined) {
        if (ignoredAt === appJson.lastModified) continue;
        delete ws.ignored![dir];
        wsChanged = true;
      }
      let rec = live.find((r) => r.dir === dir && !done.has(r.id));
      const text = await appJson.text();
      const declared = appJsonId(text);
      if (!rec && declared) {
        // Renamed: its old folder is gone.
        const moved = live.find((r) => r.id === declared && !done.has(r.id) && !dirs.has(r.dir));
        if (moved) {
          moved.dir = dir;
          const wf = byId.get(moved.id)!;
          const next = { ...structuredClone(wf), folder: { workspace: ws.id, dir } };
          byId.set(wf.id, await saveMerged(wf, next));
          post({ type: "changed", wf: wf.id, blocks: [], hotReload: false, runTests: false });
          rec = moved;
        }
      }
      try {
        if (rec) {
          done.add(rec.id);
          await this.syncApp(ws, rec, appDir, byId.get(rec.id)!);
          apps[rec.id] = { dir, ...(rec.failed ? { error: this.errors.get(rec.id) ?? "Not read" } : {}) };
        } else {
          const added = await this.addApp(ws, dir, appDir, text, declared, byId, done);
          if (added) {
            done.add(added.id);
            apps[added.id] = { dir, ...(added.error ? { error: added.error } : {}) };
          }
        }
      } catch (e) {
        const id = rec?.id ?? declared;
        if (id) apps[id] = { dir, error: (e as Error).message };
      }
    }

    // Folders that are gone: their apps stay, marked missing, no longer kept in step.
    for (const rec of live) {
      if (done.has(rec.id)) continue;
      const wf = byId.get(rec.id);
      await folders.delete(rec.id);
      if (wf) {
        await saveMerged(wf, { ...structuredClone(wf), folder: { workspace: ws.id, dir: rec.dir, missing: true } });
        post({ type: "changed", wf: wf.id, blocks: [], hotReload: false, runTests: false });
      }
    }

    // Apps that say they are in this workspace but no folder here is theirs (copies a failed pass
    // left behind): marked missing, so nothing shows them as kept in step. A link made a moment ago
    // (saveToWorkspace from another page writes the app, then its record) is left for the next pass.
    for (const wf of all) {
      if (wf.folder?.workspace !== ws.id || wf.folder.missing || done.has(wf.id) || apps[wf.id]) continue;
      if (Date.now() - wf.updatedAt < 5_000 || (await folders.get(wf.id))) continue;
      const cur = byId.get(wf.id) ?? wf;
      await saveMerged(cur, { ...structuredClone(cur), folder: { workspace: ws.id, dir: wf.folder.dir, missing: true } });
      post({ type: "changed", wf: wf.id, blocks: [], hotReload: false, runTests: false });
    }

    if (wsChanged) await workspaces.put(ws);
    const summary = { at: new Date().toISOString(), apps: Object.entries(apps).map(([id, a]) => ({ dir: a.dir, name: byId.get(id)?.name, ...(a.error ? { error: a.error } : {}) })), missing: all.filter((w) => w.folder?.workspace === ws.id && w.folder.missing).map((w) => ({ name: w.name, dir: w.folder!.dir })) };
    const key = JSON.stringify({ ...summary, at: 0 });
    if (key !== this.lastSummary) {
      this.lastSummary = key;
      await writePath(root, `${RUNS_DIR}/workspace.json`, json(summary));
    }
    return apps;
  }

  private lastSummary = "";
  private errors = new Map<string, string>();

  /** A new app folder: an app of its own (trusted by the workspace link), or relinked to its app by id. */
  private async addApp(ws: WorkspaceRecord, dir: string, appDir: Dir, appJsonText: string, declared: string | undefined, byId: Map<string, Workflow>, done: Set<string>): Promise<{ id: string; error?: string } | null> {
    const existing = declared ? byId.get(declared) : undefined;
    // Its app, unlinked (missing, or never linked), or linked to this very folder but without its
    // record (a pass that failed half-way): link it again; disk wins. Never a copy of itself.
    const ours = existing?.folder?.workspace === ws.id && (existing.folder.missing || existing.folder.dir === dir);
    if (existing && !done.has(existing.id) && (!existing.folder || ours)) {
      const linked = { ...structuredClone(existing), folder: { workspace: ws.id, dir } };
      const saved = await saveMerged(existing, linked);
      byId.set(saved.id, saved);
      const rec: FolderRecord = { id: saved.id, workspace: ws.id, dir, slugs: {}, paths: {}, base: null };
      await this.syncApp(ws, rec, appDir, saved);
      return { id: saved.id, ...(rec.failed ? { error: this.errors.get(rec.id) } : {}) };
    }
    const files = await walk(appDir, [RUNS_DIR]);
    const r = fromFolder(await readIn(files, {}));
    if (!r.ok) {
      // Not an app yet (an agent mid-write, or a mistake): say why, and try again when it changes.
      await this.writeSync(appDir, { ok: false, errors: r.errors });
      return null;
    }
    const id = declared && !byId.has(declared) ? declared : newId("wf_");
    const wf: Workflow = { ...r.workflow, id, folder: { workspace: ws.id, dir } };
    delete wf.untrusted;
    // Binaries before anything is written: a real folder refuses to read a file listed before a write.
    const blobs: Array<[string, Blob]> = [];
    for (const b of r.blobs) {
      const f = files.get(b.path);
      if (f) blobs.push([b.fileId, await f.blob()]);
    }
    const input = await readIn(files, {});
    // The app and its record together, before anything else can fail: a pass that stops after this
    // finds the folder linked, and never makes the app again.
    const saved = await saveWorkflow(wf);
    byId.set(id, saved);
    const rec: FolderRecord = { id, workspace: ws.id, dir, slugs: r.slugs, paths: {}, base: null };
    await folders.put(rec);
    for (const [fileId, blob] of blobs) await putFileBlob(id, fileId, blob);
    if (id !== declared) {
      await appDir.write(APP_JSON, withAppJsonId(appJsonText, id));
      input.texts.set(APP_JSON, (await (await appDir.file(APP_JSON))?.text()) ?? "");
    }
    // What was read is what is synced: hashes from the disk, so nothing is written back but README.
    const now = stateOf(await walk(appDir, [RUNS_DIR]));
    this.adoptPaths(rec, saved, now, input);
    await writeOut(rec, appDir, saved);
    rec.base = saved;
    await folders.put(rec);
    post({ type: "changed", wf: id, blocks: [], hotReload: false, runTests: false });
    await this.writeSync(appDir, { ok: true, direction: "from-disk", warnings: r.warnings, note: `New app "${saved.name}"` });
    return { id };
  }

  /** Record what is on disk as synced: managed paths get the hash of what they hold. */
  private adoptPaths(rec: FolderRecord, wf: Workflow, now: Map<string, { size: number; lastModified: number }>, input: FolderIn) {
    const out = toFolder(wf, rec.slugs);
    const paths: Record<string, PathState> = {};
    for (const [p, st] of now) {
      const e = out.entries.get(p);
      let hash: string | undefined;
      if (e && "text" in e && input.texts.get(p) === e.text) hash = hashText(e.text);
      else if (e && "file" in e) hash = fileKey(e.file);
      paths[p] = { ...st, ...(hash ? { hash } : {}) };
    }
    rec.paths = paths;
  }

  /** Sync one linked app both ways. */
  private async syncApp(ws: WorkspaceRecord, rec: FolderRecord, appDir: Dir, stored: Workflow): Promise<Workflow> {
    let wf = stored;
    const files = await walk(appDir, [RUNS_DIR]);
    const now = stateOf(files);
    if (rec.base === null || diskChanged(rec, now)) {
      const key = fingerprint(now);
      if (rec.failed === key) return wf; // still the files that didn't read: wait for a change
      const input = await readIn(files, rec.paths);
      const r = fromFolder(input, wf, rec.slugs);
      if (!r.ok) {
        rec.failed = key;
        this.errors.set(rec.id, r.errors.join("\n"));
        await folders.put(rec);
        await this.writeSync(appDir, { ok: false, errors: r.errors });
        return wf;
      }
      for (const b of r.blobs) {
        const f = files.get(b.path);
        if (f) await putFileBlob(wf.id, b.fileId, await f.blob());
      }
      // Relinked (no base): the disk wins over what is stored.
      const base = rec.base ?? wf;
      const before = rec.base ?? wf;
      wf = await saveMerged(base, r.workflow);
      delete rec.failed;
      this.errors.delete(rec.id);
      rec.slugs = r.slugs;
      this.adoptPaths(rec, wf, now, input);
      // Pages showing it pull it in (the page syncing doesn't hear its own saves), and restart changed blocks.
      post({ type: "changed", wf: wf.id, blocks: changedBlocks(before, wf), hotReload: ws.settings.hotReload, runTests: ws.settings.runTestsOnChange });
      await this.writeSync(appDir, { ok: true, direction: "from-disk", warnings: r.warnings });
    } else if (rec.failed) {
      return wf;
    }
    // App → disk: what changed here (or merged) since.
    const wrote = await writeOut(rec, appDir, wf);
    if (wrote.some((p) => p !== README)) await this.writeSync(appDir, { ok: true, direction: "to-disk", wrote });
    rec.base = wf;
    await this.writeRuns(rec, appDir, wf);
    await folders.put(rec);
    return wf;
  }

  private async writeSync(appDir: Dir, o: Record<string, unknown>) {
    await writePath(appDir, `${RUNS_DIR}/sync.json`, json({ at: new Date().toISOString(), ...o }));
  }

  /** Each block's last run, and test reports, into .runs/. */
  private async writeRuns(rec: FolderRecord, appDir: Dir, wf: Workflow) {
    rec.runs ??= {};
    for (const b of wf.blocks) {
      if (!b.lastRun) continue;
      const key = hashText(JSON.stringify(b.lastRun));
      if (rec.runs[b.id] === key) continue;
      rec.runs[b.id] = key;
      await writePath(appDir, `${RUNS_DIR}/blocks/${rec.slugs[b.id] ?? b.id}.json`, json(runReport(wf, b, rec.slugs)));
    }
    const report = this.pendingTests.get(wf.id);
    if (report) {
      this.pendingTests.delete(wf.id);
      await writePath(appDir, `${RUNS_DIR}/tests.json`, json({ at: new Date().toISOString(), ...report }));
      await writePath(appDir, `${RUNS_DIR}/tests.md`, testsMarkdown(report));
    }
  }
}

// ---- Hosting ---------------------------------------------------------------------

let started = false;
const running = new Map<string, WorkspaceSync>();
const waiting = new Set<string>();

/** Take part in syncing every linked workspace from this page (one page at a time per workspace). */
export function startFolderSync(): void {
  if (started || typeof navigator === "undefined" || !navigator.locks) return;
  started = true;
  const join = (id: string) => {
    if (running.has(id) || waiting.has(id)) return;
    waiting.add(id);
    void navigator.locks.request(`workspace:${id}`, async () => {
      waiting.delete(id);
      if (!(await workspaces.get(id))) return;
      const s = new WorkspaceSync(id);
      running.set(id, s);
      try {
        await s.run();
      } finally {
        running.delete(id);
      }
    });
  };
  on((m) => {
    if (m.type === "linked") join(m.workspace);
    else if (m.type === "unlinked") running.get(m.workspace)?.stop();
    else if (m.type === "poke") running.get(m.workspace)?.poke();
    else if (m.type === "status?") for (const s of running.values()) s.announce();
    else if (m.type === "tests") for (const s of running.values()) s.tests(m.wf, m.report);
  });
  // An app saved anywhere, this page included: the syncers look (cheap when nothing differs).
  onAnyWorkflowChange(() => {
    for (const s of running.values()) s.poke();
  });
  void workspaces.all().then((all) => all.forEach((w) => join(w.id)));
}

/** One sync pass over a workspace, outside the lock (unit tests). */
export const syncWorkspaceOnce = (id: string) => new WorkspaceSync(id).once();

/** Linked workspaces, for the UI. */
export const listWorkspaces = () => workspaces.all();
