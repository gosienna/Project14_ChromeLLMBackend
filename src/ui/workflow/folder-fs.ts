// The folders folder-sync.ts reads and writes: a linked workspace, through the File System Access
// API (a FileSystemDirectoryHandle the user picked; no extension permission involved), or in test
// builds (__TEST__) a fake folder kept in chrome.storage.local `testFolderFake`, which e2e tests
// edit to play the IDE. Only extension pages touch these; handles never go to the worker, the
// offscreen host, sandboxes, blocks or websites.

declare const __TEST__: boolean;

export interface FsFile {
  size: number;
  lastModified: number;
  type: string;
  text(): Promise<string>;
  blob(): Promise<Blob>;
}

export interface Dir {
  readonly name: string;
  /** Its entries, by name. */
  entries(): Promise<Array<{ name: string; kind: "file" | "directory" }>>;
  dir(name: string, create?: boolean): Promise<Dir | null>;
  file(name: string): Promise<FsFile | null>;
  write(name: string, data: string | Blob): Promise<void>;
  /** Remove a file, or a directory with what it holds. */
  remove(name: string): Promise<void>;
}

export interface Root extends Dir {
  /** Whether this page may read and write it; `ask` (only from a click) asks the user. */
  permission(ask: boolean): Promise<"granted" | "denied" | "prompt">;
  /** Call `changed` when something in it may have changed; true when that is reliable (no need to poll often). */
  watch(changed: () => void): { stop(): void; reliable: boolean };
  /** What the store keeps to find it again. */
  readonly stored: unknown;
}

// ---- Paths ----------------------------------------------------------------------

/** Every file under `dir`, by path relative to it, skipping top-level names in `skip`. */
export async function walk(dir: Dir, skip: string[] = [], prefix = ""): Promise<Map<string, FsFile>> {
  const out = new Map<string, FsFile>();
  for (const e of await dir.entries()) {
    if (!prefix && skip.includes(e.name)) continue;
    if (e.name.startsWith(".") && e.name !== ".runs") continue; // .git, .DS_Store…
    const path = prefix + e.name;
    if (e.kind === "directory") {
      const sub = await dir.dir(e.name);
      if (sub) for (const [p, f] of await walk(sub, [], `${path}/`)) out.set(p, f);
    } else {
      const f = await dir.file(e.name);
      if (f) out.set(path, f);
    }
  }
  return out;
}

/** The directory a path is in (created when `create`), and the file's name. */
async function parent(root: Dir, path: string, create: boolean): Promise<{ dir: Dir; name: string } | null> {
  const parts = path.split("/");
  const name = parts.pop()!;
  let dir: Dir | null = root;
  for (const p of parts) {
    dir = await dir.dir(p, create);
    if (!dir) return null;
  }
  return { dir, name };
}

export async function readPath(root: Dir, path: string): Promise<FsFile | null> {
  const at = await parent(root, path, false);
  return at ? at.dir.file(at.name) : null;
}

export async function writePath(root: Dir, path: string, data: string | Blob): Promise<void> {
  const at = (await parent(root, path, true))!;
  await at.dir.write(at.name, data);
}

/** Remove a file, then the directories it leaves empty (never `root` itself). */
export async function removePath(root: Dir, path: string): Promise<void> {
  const parts = path.split("/");
  const chain: Dir[] = [root];
  for (const p of parts.slice(0, -1)) {
    const d = await chain[chain.length - 1].dir(p);
    if (!d) return;
    chain.push(d);
  }
  await chain[chain.length - 1].remove(parts[parts.length - 1]).catch(() => {});
  for (let i = chain.length - 1; i > 0; i--) {
    if ((await chain[i].entries()).length) break;
    await chain[i - 1].remove(parts[i - 1]).catch(() => {});
  }
}

/** A short hash of text (cyrb53), to tell what the app wrote from what changed on disk. */
export function hashText(s: string): string {
  let h1 = 0xdeadbeef ^ s.length;
  let h2 = 0x41c6ce57 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

// ---- The real folder --------------------------------------------------------------

interface DirHandle {
  kind: "directory";
  name: string;
  values(): AsyncIterable<{ kind: "file" | "directory"; name: string }>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ getFile(): Promise<File>; createWritable(): Promise<{ write(d: string | Blob): Promise<void>; close(): Promise<void> }> }>;
  removeEntry(name: string, o?: { recursive?: boolean }): Promise<void>;
  queryPermission(o: { mode: "readwrite" }): Promise<"granted" | "denied" | "prompt">;
  requestPermission(o: { mode: "readwrite" }): Promise<"granted" | "denied" | "prompt">;
}

const missing = (e: unknown) => (e as DOMException)?.name === "NotFoundError" || (e as DOMException)?.name === "TypeMismatchError";

class HandleDir implements Dir {
  constructor(protected h: DirHandle) {}
  get name() {
    return this.h.name;
  }
  async entries() {
    const out: Array<{ name: string; kind: "file" | "directory" }> = [];
    for await (const e of this.h.values()) out.push({ name: e.name, kind: e.kind });
    return out;
  }
  async dir(name: string, create = false) {
    try {
      return new HandleDir(await this.h.getDirectoryHandle(name, { create }));
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }
  async file(name: string): Promise<FsFile | null> {
    try {
      const f = await (await this.h.getFileHandle(name)).getFile();
      return { size: f.size, lastModified: f.lastModified, type: f.type, text: () => f.text(), blob: async () => f };
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }
  async write(name: string, data: string | Blob) {
    const w = await (await this.h.getFileHandle(name, { create: true })).createWritable();
    await w.write(data);
    await w.close();
  }
  async remove(name: string) {
    try {
      await this.h.removeEntry(name, { recursive: true });
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }
}

interface ObserverCtor {
  new (cb: () => void): { observe(h: unknown, o: { recursive: boolean }): Promise<void>; disconnect(): void };
}

class HandleRoot extends HandleDir implements Root {
  get stored() {
    return this.h;
  }
  async permission(ask: boolean) {
    const now = await this.h.queryPermission({ mode: "readwrite" });
    if (now === "granted" || !ask) return now;
    return this.h.requestPermission({ mode: "readwrite" });
  }
  watch(changed: () => void) {
    const Observer = (globalThis as unknown as { FileSystemObserver?: ObserverCtor }).FileSystemObserver;
    if (!Observer) return { stop: () => {}, reliable: false };
    try {
      const o = new Observer(() => changed());
      let reliable = true;
      o.observe(this.h, { recursive: true }).catch(() => (reliable = false));
      return { stop: () => o.disconnect(), get reliable() { return reliable; } };
    } catch {
      return { stop: () => {}, reliable: false };
    }
  }
}

// ---- The fake folder (test builds) ---------------------------------------------------

export const FAKE_FOLDER_KEY = "testFolderFake";
/** The name the fake picker returns (tests set it), else "workspace". */
export const FAKE_PICK_KEY = "testFolderPick";

/** Folders by name: their files by path (text, or base64 bytes), and the folder's permission. */
type FakeState = Record<string, { files: Record<string, { text?: string; b64?: string; type?: string; t: number }>; permission?: "granted" | "prompt" }>;

async function fakeLoad(): Promise<FakeState> {
  return ((await chrome.storage.local.get(FAKE_FOLDER_KEY))[FAKE_FOLDER_KEY] as FakeState | undefined) ?? {};
}

// Writes from this page, one at a time (each reads, changes and writes the whole state).
let fakeQueue: Promise<unknown> = Promise.resolve();
function fakeChange(fn: (s: FakeState) => void): Promise<void> {
  const next = fakeQueue.then(async () => {
    const s = await fakeLoad();
    fn(s);
    await chrome.storage.local.set({ [FAKE_FOLDER_KEY]: s });
  });
  fakeQueue = next.catch(() => {});
  return next;
}

const toB64 = async (b: Blob) => {
  const bytes = new Uint8Array(await b.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
/** Times that always move forward, so two writes in one millisecond still look different. */
let lastT = 0;
const tick = () => (lastT = Math.max(Date.now(), lastT + 1));
const fromB64 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

class FakeDir implements Dir {
  constructor(protected root: string, protected prefix: string) {}
  get name() {
    return this.prefix ? this.prefix.split("/").slice(-2, -1)[0] : this.root;
  }
  protected async files() {
    return (await fakeLoad())[this.root]?.files ?? {};
  }
  async entries() {
    const seen = new Map<string, "file" | "directory">();
    for (const p of Object.keys(await this.files())) {
      if (!p.startsWith(this.prefix)) continue;
      const rest = p.slice(this.prefix.length);
      const i = rest.indexOf("/");
      seen.set(i < 0 ? rest : rest.slice(0, i), i < 0 ? "file" : "directory");
    }
    return [...seen].map(([name, kind]) => ({ name, kind }));
  }
  async dir(name: string, create = false) {
    const prefix = `${this.prefix}${name}/`;
    if (!create && !Object.keys(await this.files()).some((p) => p.startsWith(prefix))) return null;
    return new FakeDir(this.root, prefix);
  }
  async file(name: string): Promise<FsFile | null> {
    const f = (await this.files())[this.prefix + name];
    if (!f) return null;
    const blob = f.b64 !== undefined ? new Blob([fromB64(f.b64)], { type: f.type ?? "" }) : new Blob([f.text ?? ""], { type: f.type ?? "" });
    // Like a real folder's File: reading it after the file changed (or went) fails.
    const path = this.prefix + name;
    const check = async () => {
      if ((await this.files())[path]?.t !== f.t) throw new DOMException("The requested file could not be read: it changed after it was listed", "NotReadableError");
    };
    return { size: blob.size, lastModified: f.t, type: blob.type, text: async () => (await check(), blob.text()), blob: async () => (await check(), blob) };
  }
  async write(name: string, data: string | Blob) {
    const entry = typeof data === "string" ? { text: data, t: tick() } : { b64: await toB64(data), type: data.type, t: tick() };
    await fakeChange((s) => {
      (s[this.root] ??= { files: {} }).files[this.prefix + name] = entry;
    });
  }
  async remove(name: string) {
    const path = this.prefix + name;
    await fakeChange((s) => {
      const files = s[this.root]?.files ?? {};
      for (const p of Object.keys(files)) if (p === path || p.startsWith(`${path}/`)) delete files[p];
    });
  }
}

class FakeRoot extends FakeDir implements Root {
  constructor(root: string) {
    super(root, "");
  }
  get stored() {
    return { fake: this.root };
  }
  async permission(ask: boolean) {
    const p = (await fakeLoad())[this.root]?.permission ?? "granted";
    if (p === "granted" || !ask) return p;
    await fakeChange((s) => {
      (s[this.root] ??= { files: {} }).permission = "granted";
    });
    return "granted" as const;
  }
  watch(changed: () => void) {
    const on = (c: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && FAKE_FOLDER_KEY in c) changed();
    };
    chrome.storage.onChanged.addListener(on);
    return { stop: () => chrome.storage.onChanged.removeListener(on), reliable: true };
  }
}

// ---- Picking and finding folders -------------------------------------------------------

/** Ask the user for a folder (from a click). Null when they cancel. */
export async function pickFolder(): Promise<Root | null> {
  if (__TEST__) {
    const name = ((await chrome.storage.local.get(FAKE_PICK_KEY))[FAKE_PICK_KEY] as string | undefined) ?? "workspace";
    await fakeChange((s) => {
      s[name] ??= { files: {} };
      s[name].permission = "granted";
    });
    return new FakeRoot(name);
  }
  const pick = (globalThis as unknown as { showDirectoryPicker?: (o: unknown) => Promise<DirHandle> }).showDirectoryPicker;
  if (!pick) throw new Error("This browser can't open folders here");
  try {
    return new HandleRoot(await pick({ mode: "readwrite", id: "app-workspace" }));
  } catch (e) {
    if ((e as DOMException).name === "AbortError") return null;
    throw e;
  }
}

/** The folder a stored workspace names. */
export function rootFrom(stored: unknown): Root | null {
  if (stored && typeof stored === "object" && "fake" in stored) return __TEST__ ? new FakeRoot(String((stored as { fake: string }).fake)) : null;
  if (stored && typeof stored === "object" && (stored as DirHandle).kind === "directory") return new HandleRoot(stored as DirHandle);
  return null;
}
