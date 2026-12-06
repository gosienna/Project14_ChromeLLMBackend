// Workflows in IndexedDB (one record per workflow), and the bytes of their files (one Blob per
// file, keyed `${workflow id}:${file id}`). Writes are announced on a BroadcastChannel so the
// workflows list and open canvas tabs stay in sync.

import { allFiles, checkSize, newId, type Workflow } from "./model";

const DB_NAME = "local-llm-workflows";
const STORE = "workflows";
const FILES = "files";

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

const announce = (c: Omit<WorkflowChange, "source">) => channel?.postMessage({ ...c, source: TAB_ID } satisfies WorkflowChange);

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES);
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
  const all = (await request<Workflow[]>("readonly", (s) => s.getAll())) ?? [];
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getWorkflow(id: string): Promise<Workflow | undefined> {
  return request<Workflow | undefined>("readonly", (s) => s.get(id));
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

export async function deleteWorkflow(id: string): Promise<void> {
  await request("readwrite", (s) => s.delete(id));
  await deleteFileBlobs(id);
  announce({ id, deleted: true });
}

export async function duplicateWorkflow(id: string): Promise<Workflow> {
  const wf = await getWorkflow(id);
  if (!wf) throw new Error("That workflow no longer exists");
  const now = Date.now();
  const copy: Workflow = { ...structuredClone(wf), id: newId("wf_"), name: `${wf.name} (copy)`, createdAt: now, updatedAt: now };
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
