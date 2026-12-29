// Workflows in IndexedDB (one record per workflow), and the bytes of their files (one Blob per
// file, keyed `${workflow id}:${file id}`). Writes are announced on a BroadcastChannel so the
// workflows list and open canvas tabs stay in sync.

import { PAGE_INDEX_KEY } from "../../shared/page-blocks";
import { allFiles, checkSize, mergeWorkflow, migrate, newId, pageBlockIndex, type Workflow } from "./model";

const DB_NAME = "local-llm-workflows";
const STORE = "workflows";
const FILES = "files";
/** Linked workspace folders (folder-sync.ts): their directory handles and settings. */
const WORKSPACES = "workspaces";
/** Per linked app: its folder, and what was last synced each way. */
const FOLDERS = "folders";
/** What local agents changed, turn by turn (ui/agent/undo.ts). */
const UNDO = "agent-undo";

export interface WorkflowChange {
  id: string;
  /** The tab that wrote it, so a tab can ignore its own writes. */
  source: string;
  deleted?: boolean;
}

export const TAB_ID = newId("tab_");
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("workflows");

export function onWorkflowChange(listener: (c: WorkflowChange) => void): void {
  channel?.addEventListener("message", (ev: MessageEvent<WorkflowChange>) => listener(ev.data));
}

/** Listeners for this page's own writes too (the channel doesn't deliver to its sender). */
const ownListeners = new Set<(c: WorkflowChange) => void>();

/** Every write, this page's own included (the workspace folder sync writes what any page saves). */
export function onAnyWorkflowChange(listener: (c: WorkflowChange) => void): void {
  onWorkflowChange(listener);
  ownListeners.add(listener);
}

const announce = (c: Omit<WorkflowChange, "source">) => {
  channel?.postMessage({ ...c, source: TAB_ID } satisfies WorkflowChange);
  for (const l of ownListeners) l({ ...c, source: TAB_ID });
  void syncPageIndex();
};

let indexing: Promise<void> | null = null;
let reindex = false;

/**
 * Write the page-block index (titles, URL patterns, surfaces; never code) to chrome.storage.local,
 * where the service worker reads it to register the page overlay and match pages. Runs after every
 * write; writes in flight coalesce.
 */
export function syncPageIndex(): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return Promise.resolve();
  if (indexing) {
    reindex = true;
    return indexing;
  }
  indexing = (async () => {
    do {
      reindex = false;
      const index = pageBlockIndex(await listWorkflows());
      const stored = (await chrome.storage.local.get(PAGE_INDEX_KEY))[PAGE_INDEX_KEY];
      if (JSON.stringify(stored ?? []) !== JSON.stringify(index)) await chrome.storage.local.set({ [PAGE_INDEX_KEY]: index });
    } while (reindex);
  })()
    .catch((e) => console.warn("page-block index not written", e))
    .finally(() => (indexing = null));
  return indexing;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 4);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES);
      if (!db.objectStoreNames.contains(WORKSPACES)) db.createObjectStore(WORKSPACES, { keyPath: "id" });
      if (!db.objectStoreNames.contains(FOLDERS)) db.createObjectStore(FOLDERS, { keyPath: "id" });
      if (!db.objectStoreNames.contains(UNDO)) db.createObjectStore(UNDO, { keyPath: "id" });
    };
    req.onsuccess = () => {
      // Let a newer version of this page upgrade the database (it would wait for us otherwise).
      req.result.onversionchange = () => {
        req.result.close();
        dbPromise = null;
      };
      resolve(req.result);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  }));
}

function request<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void, store = STORE): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = run(tx.objectStore(store));
        let value: T;
        if (req) req.onsuccess = () => (value = req.result);
        tx.oncomplete = () => resolve(value);
        tx.onerror = tx.onabort = () => reject(tx.error);
      }),
  );
}

export async function listWorkflows(): Promise<Workflow[]> {
  // Older records (schema 1) are converted as they are read; the next save stores the new form.
  const all = ((await request<Workflow[]>("readonly", (s) => s.getAll())) ?? []).map(migrate);
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getWorkflow(id: string): Promise<Workflow | undefined> {
  const wf = await request<Workflow | undefined>("readonly", (s) => s.get(id));
  return wf && migrate(wf);
}

export async function saveWorkflow(wf: Workflow): Promise<Workflow> {
  checkSize(wf);
  wf.updatedAt = Date.now();
  // Store a plain copy: the live object may be mid-edit.
  const copy = structuredClone(wf);
  await request("readwrite", (s) => s.put(copy));
  announce({ id: wf.id });
  return wf;
}

/**
 * Save a workflow that other pages may be saving too (the workflow tab, a block running in its own
 * tab): in one transaction, read what is stored and write mergeWorkflow(base, local, stored), so
 * what this page changed since `base` wins and the rest keeps what the others wrote. Resolves with
 * what was written (the page's next base).
 */
export async function saveMerged(base: Workflow, local: Workflow): Promise<Workflow> {
  const db = await open();
  const plain = structuredClone(local);
  const written = await new Promise<Workflow>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    let out: Workflow = plain;
    const get = store.get(local.id);
    get.onsuccess = () => {
      const stored = get.result as Workflow | undefined;
      out = stored ? mergeWorkflow(base, plain, migrate(stored)) : plain;
      try {
        checkSize(out);
      } catch (e) {
        tx.abort();
        reject(e);
        return;
      }
      out.updatedAt = Date.now();
      store.put(out);
    };
    tx.oncomplete = () => resolve(out);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Not saved"));
  });
  announce({ id: local.id });
  return written;
}

export async function deleteWorkflow(id: string): Promise<void> {
  await request("readwrite", (s) => s.delete(id));
  await deleteFileBlobs(id);
  await undos.delete(id);
  // Its folder stays on disk; the workspace sync notices the app is gone and leaves the folder alone.
  announce({ id, deleted: true });
}

export async function duplicateWorkflow(id: string): Promise<Workflow> {
  const wf = await getWorkflow(id);
  if (!wf) throw new Error("That app no longer exists");
  const now = Date.now();
  const copy: Workflow = { ...structuredClone(wf), id: newId("wf_"), name: `${wf.name} (copy)`, createdAt: now, updatedAt: now };
  // The copy is a new workflow: it isn't the Drive file the original was uploaded to, nor its folder.
  delete copy.drive;
  delete copy.folder;
  // The copy's files keep their ids under the new workflow id.
  for (const { file } of allFiles(wf)) {
    const blob = await getFileBlob(wf.id, file.id);
    if (blob) await putFileBlob(copy.id, file.id, blob);
  }
  return saveWorkflow(copy);
}

// ---- File bytes -----------------------------------------------------------------

const fileKey = (wfId: string, fileId: string) => `${wfId}:${fileId}`;

export function putFileBlob(wfId: string, fileId: string, blob: Blob): Promise<void> {
  return request<void>("readwrite", (s) => void s.put(blob, fileKey(wfId, fileId)), FILES);
}

export async function getFileBlob(wfId: string, fileId: string): Promise<Blob | undefined> {
  return (await request<Blob | undefined>("readonly", (s) => s.get(fileKey(wfId, fileId)), FILES)) ?? undefined;
}

/** Delete some of a workflow's file blobs, or all of them when `fileIds` is omitted. */
export function deleteFileBlobs(wfId: string, fileIds?: string[]): Promise<void> {
  return request<void>("readwrite", (s) => {
    if (fileIds) for (const id of fileIds) s.delete(fileKey(wfId, id));
    // Every key of this workflow: "<id>:" up to "<id>;" (";" sorts right after ":").
    else s.delete(IDBKeyRange.bound(`${wfId}:`, `${wfId};`, false, true));
  }, FILES);
}

// ---- Workspace folders (folder-sync.ts) ---------------------------------------------

/** A linked workspace folder: each subfolder with an app.json is an app. */
export interface WorkspaceRecord {
  id: string;
  name: string;
  /** A FileSystemDirectoryHandle (or, in test builds, the fake folder's name). */
  handle: unknown;
  settings: { hotReload: boolean; runTestsOnChange: boolean };
  /** Folders of apps deleted in the extension: left alone until their app.json changes (its lastModified then). */
  ignored?: Record<string, number>;
  createdAt: number;
}

/** What a path held when last synced: its size and time on disk, and a hash of what the app wrote there. */
export interface PathState {
  size: number;
  lastModified: number;
  hash?: string;
}

/** One linked app (keyed by its workflow id). */
export interface FolderRecord {
  id: string;
  workspace: string;
  dir: string;
  /** Block id → its folder under blocks/. */
  slugs: Record<string, string>;
  /** The app's files as last synced (either way), by path. */
  paths: Record<string, PathState>;
  /** The app as last synced (the merge base for both directions). */
  base: Workflow | null;
  /** Block id → the run record last written to .runs/. */
  runs?: Record<string, string>;
  /** The disk state a read failed on, so it isn't retried until something changes. */
  failed?: string;
}

const records = <T>(store: string) => ({
  all: () => request<T[]>("readonly", (s) => s.getAll(), store).then((v) => v ?? []),
  get: (id: string) => request<T | undefined>("readonly", (s) => s.get(id), store),
  put: (v: T) => request<void>("readwrite", (s) => void s.put(v), store),
  delete: (id: string) => request<void>("readwrite", (s) => void s.delete(id), store),
});

export const workspaces = records<WorkspaceRecord>(WORKSPACES);
export const folders = records<FolderRecord>(FOLDERS);

/** One turn of a local agent: the app without its changes, and with them. */
export interface UndoTurn {
  time: number;
  /** The user's message. */
  label: string;
  before: Workflow;
  after: Workflow;
}

export const undos = records<{ id: string; turns: UndoTurn[] }>(UNDO);
