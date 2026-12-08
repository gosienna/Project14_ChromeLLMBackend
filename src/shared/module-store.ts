// The module bank in IndexedDB (database `local-llm-modules`). No DOM APIs, so the service worker
// (router), the workflow canvas and the options page all use it. Records are split: the
// `modules` store holds each module without its files' code (listing stays cheap, even for the
// router on every module-call), and the `code` store holds the code, keyed by module name.
// Writes are announced on a BroadcastChannel so open pages refresh.

import { validateModule, type BankModule } from "./modules";

const DB_NAME = "local-llm-modules";
const STORE = "modules";
const CODE = "code";

export interface ModulesChange {
  name: string;
  deleted?: boolean;
}

const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("modules");

const local = new Set<(c: ModulesChange) => void>();

/** Changes from this context and from every other one (a BroadcastChannel skips its sender). */
export function onModulesChange(listener: (c: ModulesChange) => void): void {
  local.add(listener);
  channel?.addEventListener("message", (ev: MessageEvent<ModulesChange>) => listener(ev.data));
}

function announce(c: ModulesChange) {
  channel?.postMessage(c);
  for (const l of local) l(c);
}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: "name" });
      req.result.createObjectStore(CODE);
    };
    req.onsuccess = () => {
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

function request<T>(stores: string[], mode: IDBTransactionMode, run: (tx: IDBTransaction) => IDBRequest<T> | void): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(stores, mode);
        const req = run(tx);
        let value: T;
        if (req) req.onsuccess = () => (value = req.result);
        tx.oncomplete = () => resolve(value);
        tx.onerror = tx.onabort = () => reject(tx.error);
      }),
  );
}

/** Every module, files without their code (`code` is ""). */
export async function listModules(): Promise<BankModule[]> {
  const all = (await request<BankModule[]>([STORE], "readonly", (tx) => tx.objectStore(STORE).getAll())) ?? [];
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

/** One module with its files' code. */
export async function getModule(name: string): Promise<BankModule | undefined> {
  let meta: BankModule | undefined;
  let code: string[] | undefined;
  await request<void>([STORE, CODE], "readonly", (tx) => {
    const a = tx.objectStore(STORE).get(name);
    a.onsuccess = () => (meta = a.result as BankModule | undefined);
    const b = tx.objectStore(CODE).get(name);
    b.onsuccess = () => (code = b.result as string[] | undefined);
  });
  if (!meta) return undefined;
  return { ...meta, files: meta.files.map((f, i) => ({ ...f, code: code?.[i] ?? "" })) };
}

/** Validate against the rest of the bank, then store. `m.files` must carry their code. */
export async function saveModule(m: BankModule): Promise<BankModule> {
  const err = validateModule(m, await listModules());
  if (err) throw new Error(err);
  m.updatedAt = Date.now();
  const meta: BankModule = { ...structuredClone(m), files: m.files.map((f) => ({ ...f, code: "" })) };
  await request<void>([STORE, CODE], "readwrite", (tx) => {
    tx.objectStore(STORE).put(meta);
    tx.objectStore(CODE).put(m.files.map((f) => f.code), m.name);
  });
  announce({ name: m.name });
  return m;
}

/** Change a module's metadata or tools, keeping its files. */
export async function updateModule(name: string, patch: (m: BankModule) => BankModule): Promise<BankModule> {
  const m = await getModule(name);
  if (!m) throw new Error(`No module "${name}" in the bank`);
  const next = patch(m);
  if (next.name !== name) throw new Error("A module can't be renamed");
  return saveModule(next);
}

export async function deleteModule(name: string): Promise<void> {
  await request<void>([STORE, CODE], "readwrite", (tx) => {
    tx.objectStore(STORE).delete(name);
    tx.objectStore(CODE).delete(name);
  });
  announce({ name, deleted: true });
}
