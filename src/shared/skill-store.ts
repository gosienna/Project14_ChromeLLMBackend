// The skill bank in IndexedDB (database `local-llm-skills`), shared by the playground, the
// workflow pages and the Skills view. Writes are announced on a BroadcastChannel so open pages
// refresh (the Skills view, the playground's Skills panel, a workflow's Skills tab and chats).

import { validateSkill, type Skill } from "./skills";

const DB_NAME = "local-llm-skills";
const STORE = "skills";

export interface SkillsChange {
  name: string;
  deleted?: boolean;
}

const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("skills");
const local = new Set<(c: SkillsChange) => void>();

/** Changes from this context and from every other one (a BroadcastChannel skips its sender). */
export function onSkillsChange(listener: (c: SkillsChange) => void): void {
  local.add(listener);
  channel?.addEventListener("message", (ev: MessageEvent<SkillsChange>) => listener(ev.data));
}

function announce(c: SkillsChange) {
  channel?.postMessage(c);
  for (const l of local) l(c);
}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "name" });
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

function request<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = run(tx.objectStore(STORE));
        let value: T;
        if (req) req.onsuccess = () => (value = req.result);
        tx.oncomplete = () => resolve(value);
        tx.onerror = tx.onabort = () => reject(tx.error);
      }),
  );
}

export async function listSkills(): Promise<Skill[]> {
  const all = (await request<Skill[]>("readonly", (s) => s.getAll())) ?? [];
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getSkill(name: string): Promise<Skill | undefined> {
  return request<Skill | undefined>("readonly", (s) => s.get(name));
}

/** The named skills that are in the bank, in the given order. */
export async function getSkills(names: string[]): Promise<Skill[]> {
  if (!names.length) return [];
  const all = new Map((await listSkills()).map((s) => [s.name, s]));
  return names.map((n) => all.get(n)).filter((s): s is Skill => !!s);
}

/** Validate and store. `isNew` refuses a name already taken. */
export async function saveSkill(s: Skill, isNew = false): Promise<Skill> {
  const others = isNew ? await listSkills() : undefined;
  const err = validateSkill(s, others);
  if (err) throw new Error(err);
  const stored: Skill = { ...structuredClone(s), updatedAt: Date.now() };
  await request("readwrite", (st) => st.put(stored));
  announce({ name: s.name });
  return stored;
}

/** Change a skill; it keeps its name. */
export async function updateSkill(name: string, patch: (s: Skill) => Skill): Promise<Skill> {
  const s = await getSkill(name);
  if (!s) throw new Error(`No skill named "${name}"`);
  const next = patch(structuredClone(s));
  if (next.name !== name) throw new Error("A skill can't be renamed");
  return saveSkill(next);
}

export async function deleteSkill(name: string): Promise<void> {
  await request("readwrite", (s) => s.delete(name));
  announce({ name, deleted: true });
}
