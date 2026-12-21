// Google Drive from the extension's pages: the user's own OAuth token (chrome.identity) and the
// Drive REST API. Tokens stay in Chrome's identity cache: never stored here, never logged, never
// sent to the router, the offscreen host, sandboxes, blocks or websites.
//
// Test builds (__TEST__) use FakeDrive instead: an in-memory Drive kept in chrome.storage.local
// (`testDriveFake`), seeded by the e2e tests.

import {
  ABOUT_URL,
  APP_PROPERTY,
  childrenQuery,
  createUrl,
  driveErrorMessage,
  FOLDER_MIME,
  folderCreateUrl,
  isSessionUrl,
  listUrl,
  MAX_SIMPLE_UPLOAD,
  mediaUrl,
  metaUrl,
  multipartBody,
  parseFile,
  parseList,
  patchUrl,
  privateFolderQuery,
  resumableUrl,
  REVOKE_URL,
  SCOPE_FILE,
  SCOPE_READONLY,
  updateMediaUrl,
  type DriveFile,
} from "../../shared/drive";

declare const __TEST__: boolean;

export class DriveError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "DriveError";
  }
}

export interface DriveAccount {
  name?: string;
  email?: string;
}

export interface DriveApi {
  /** Whether this build can reach Drive at all (an OAuth client is configured). */
  configured(): boolean;
  /**
   * Ask for the identity permission and the user's sign-in with `scopes`. Call it from a click:
   * the permission request needs the user's gesture.
   */
  connect(scopes: string[]): Promise<DriveAccount>;
  /** Sign out of Drive here: revoke the token and clear Chrome's cache of it. */
  disconnect(): Promise<void>;
  account(scopes: string[]): Promise<DriveAccount>;
  list(folderId: string, scopes: string[]): Promise<DriveFile[]>;
  meta(id: string, scopes: string[]): Promise<DriveFile>;
  download(id: string, scopes: string[]): Promise<string>;
  create(folderId: string, name: string, content: string, scopes: string[]): Promise<DriveFile>;
  update(id: string, content: string, scopes: string[]): Promise<DriveFile>;
  trash(id: string, scopes: string[]): Promise<void>;
  createFolder(name: string, mark: string, scopes: string[]): Promise<DriveFile>;
  findPrivateFolder(scopes: string[]): Promise<DriveFile | null>;
}

// ---- The real Drive -------------------------------------------------------------------------

export class GoogleDrive implements DriveApi {
  configured(): boolean {
    return !!chrome.runtime.getManifest().oauth2?.client_id;
  }

  private async token(scopes: string[], interactive: boolean): Promise<string> {
    if (!chrome.identity) throw new DriveError("Connect Google Drive first.", 401);
    const r = await chrome.identity.getAuthToken({ interactive, scopes });
    if (!r?.token) throw new DriveError("Google sign-in was cancelled.", 401);
    return r.token;
  }

  /** One Drive call with the user's token; a 401 drops the cached token and tries once more. */
  private async call(url: string, init: RequestInit, scopes: string[], what: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(scopes, false);
      const res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` } });
      if (res.status === 401 && attempt === 0) {
        await chrome.identity.removeCachedAuthToken({ token });
        continue;
      }
      if (!res.ok) throw new DriveError(driveErrorMessage(res.status, await res.text().catch(() => ""), what), res.status);
      return res;
    }
  }

  private async json(url: string, init: RequestInit, scopes: string[], what: string): Promise<unknown> {
    return (await this.call(url, init, scopes, what)).json();
  }

  async connect(scopes: string[]): Promise<DriveAccount> {
    if (!this.configured()) throw new DriveError("Google Drive isn't set up in this build of the extension (no OAuth client).", 0);
    // First, while the click still counts as the user's gesture.
    const granted = await chrome.permissions.request({ permissions: ["identity"] });
    if (!granted) throw new DriveError("The extension needs the identity permission to sign in to Google.", 0);
    await this.token(scopes, true);
    return this.account(scopes);
  }

  async disconnect(): Promise<void> {
    if (!chrome.identity) return;
    const r = await chrome.identity.getAuthToken({ interactive: false }).catch(() => undefined);
    if (r?.token) {
      await fetch(REVOKE_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: r.token }) }).catch(() => {});
    }
    await chrome.identity.clearAllCachedAuthTokens();
  }

  async account(scopes: string[]): Promise<DriveAccount> {
    const o = (await this.json(ABOUT_URL, {}, scopes, "your Drive account")) as { user?: { displayName?: string; emailAddress?: string } };
    return { name: o.user?.displayName, email: o.user?.emailAddress };
  }

  async list(folderId: string, scopes: string[]): Promise<DriveFile[]> {
    const files: DriveFile[] = [];
    let page: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r = parseList(await this.json(listUrl(childrenQuery(folderId), page), {}, scopes, "this folder"));
      files.push(...r.files);
      if (!r.next) break;
      page = r.next;
    }
    return files;
  }

  async meta(id: string, scopes: string[]): Promise<DriveFile> {
    const f = parseFile(await this.json(metaUrl(id), {}, scopes, "this file or folder"));
    if (!f) throw new DriveError("Drive answered without the file's details", 0);
    return f;
  }

  async download(id: string, scopes: string[]): Promise<string> {
    return (await this.call(mediaUrl(id), {}, scopes, "this file")).text();
  }

  /** A large upload: open a session with the metadata, then send the content to the address it gives. */
  private async resumable(method: "POST" | "PATCH", id: string | undefined, metadata: Record<string, unknown>, content: Blob, scopes: string[], what: string): Promise<unknown> {
    const start = await this.call(resumableUrl(id), {
      method,
      headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "application/json", "X-Upload-Content-Length": String(content.size) },
      body: JSON.stringify(metadata),
    }, scopes, what);
    const session = start.headers.get("location");
    if (!isSessionUrl(session)) throw new DriveError("Drive didn't start the upload. Try again.", 0);
    return this.json(session, { method: "PUT", headers: { "Content-Type": "application/json" }, body: content }, scopes, what);
  }

  async create(folderId: string, name: string, content: string, scopes: string[]): Promise<DriveFile> {
    const metadata = { name, parents: [folderId], mimeType: "application/json" };
    const bytes = new Blob([content]);
    if (bytes.size > MAX_SIMPLE_UPLOAD) {
      const big = parseFile(await this.resumable("POST", undefined, metadata, bytes, scopes, "this folder"));
      if (!big) throw new DriveError("Drive answered without the new file's details", 0);
      return big;
    }
    const boundary = `wf${crypto.randomUUID().replace(/-/g, "")}`;
    const body = multipartBody(metadata, content, boundary);
    const f = parseFile(await this.json(createUrl(), { method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body }, scopes, "this folder"));
    if (!f) throw new DriveError("Drive answered without the new file's details", 0);
    return f;
  }

  async update(id: string, content: string, scopes: string[]): Promise<DriveFile> {
    const bytes = new Blob([content]);
    const f = parseFile(bytes.size > MAX_SIMPLE_UPLOAD
      ? await this.resumable("PATCH", id, {}, bytes, scopes, "this file")
      : await this.json(updateMediaUrl(id), { method: "PATCH", headers: { "Content-Type": "application/json; charset=UTF-8" }, body: content }, scopes, "this file"));
    if (!f) throw new DriveError("Drive answered without the file's details", 0);
    return f;
  }

  async trash(id: string, scopes: string[]): Promise<void> {
    await this.call(patchUrl(id), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) }, scopes, "this file");
  }

  async createFolder(name: string, mark: string, scopes: string[]): Promise<DriveFile> {
    const body = JSON.stringify({ name, mimeType: FOLDER_MIME, appProperties: { [APP_PROPERTY]: mark } });
    const f = parseFile(await this.json(folderCreateUrl(), { method: "POST", headers: { "Content-Type": "application/json" }, body }, scopes, "your Drive"));
    if (!f) throw new DriveError("Drive answered without the folder's details", 0);
    return f;
  }

  async findPrivateFolder(scopes: string[]): Promise<DriveFile | null> {
    const r = parseList(await this.json(listUrl(privateFolderQuery()), {}, scopes, "your Drive"));
    return r.files[0] ?? null;
  }
}

// ---- The fake Drive (test builds) ------------------------------------------------------------

export const FAKE_KEY = "testDriveFake";

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  content?: string;
  modifiedTime: string;
  owner: string;
  appProperties?: Record<string, string>;
  trashed?: boolean;
  /** Folders the signed-in test user can't open. */
  denied?: boolean;
}

interface FakeState {
  account: { name: string; email: string };
  /** Scopes granted so far ("" until connected). */
  granted: string[];
  files: Record<string, FakeFile>;
  counter: number;
}

/** A stand-in checksum: what the tests compare is whether it changed. */
function checksum(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return `fake${(h >>> 0).toString(16)}${s.length}`;
}

export class FakeDrive implements DriveApi {
  private async load(): Promise<FakeState> {
    const v = (await chrome.storage.local.get(FAKE_KEY))[FAKE_KEY] as Partial<FakeState> | undefined;
    return { account: v?.account ?? { name: "Test User", email: "test@example.com" }, granted: v?.granted ?? [], files: v?.files ?? {}, counter: v?.counter ?? 0 };
  }

  private save(s: FakeState) {
    return chrome.storage.local.set({ [FAKE_KEY]: s });
  }

  private check(s: FakeState, scopes: string[]) {
    if (!s.granted.length) throw new DriveError("Connect Google Drive first.", 401);
    if (scopes.some((x) => !s.granted.includes(x))) throw new DriveError("Drive didn't allow this: missing permission. Disconnect and connect again.", 403);
  }

  /** What the scopes let this user see: drive.file sees only what the extension made. */
  private visible(s: FakeState, f: FakeFile, scopes: string[]): boolean {
    if (f.trashed || f.denied) return false;
    return scopes.includes(SCOPE_READONLY) || !!f.appProperties?.byApp;
  }

  private out(f: FakeFile): DriveFile {
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      modifiedTime: f.modifiedTime,
      ...(f.content !== undefined ? { md5: checksum(f.content), size: f.content.length } : {}),
      owner: f.owner,
    };
  }

  private get(s: FakeState, id: string, scopes: string[], what: string): FakeFile {
    const f = s.files[id];
    if (!f || !this.visible(s, f, scopes)) throw new DriveError(driveErrorMessage(404, "", what), 404);
    return f;
  }

  private add(s: FakeState, f: Omit<FakeFile, "id" | "modifiedTime" | "owner">): FakeFile {
    s.counter++;
    const id = `fakeid${String(s.counter).padStart(6, "0")}`;
    const file: FakeFile = { ...f, id, modifiedTime: new Date().toISOString(), owner: s.account.name, appProperties: { ...f.appProperties, byApp: "1" } };
    s.files[id] = file;
    return file;
  }

  configured() {
    return true;
  }

  async connect(scopes: string[]) {
    const s = await this.load();
    s.granted = [...new Set([...s.granted, ...scopes])];
    await this.save(s);
    return s.account;
  }

  async disconnect() {
    const s = await this.load();
    s.granted = [];
    await this.save(s);
  }

  async account(scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    return s.account;
  }

  async list(folderId: string, scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    this.get(s, folderId, scopes, "this folder");
    return Object.values(s.files).filter((f) => f.parents.includes(folderId) && this.visible(s, f, scopes)).map((f) => this.out(f));
  }

  async meta(id: string, scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    return this.out(this.get(s, id, scopes, "this file or folder"));
  }

  async download(id: string, scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    return this.get(s, id, scopes, "this file").content ?? "";
  }

  async create(folderId: string, name: string, content: string, scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    this.get(s, folderId, scopes, "this folder");
    const f = this.add(s, { name, mimeType: "application/json", parents: [folderId], content });
    await this.save(s);
    return this.out(f);
  }

  async update(id: string, content: string, scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    const f = this.get(s, id, scopes, "this file");
    f.content = content;
    f.modifiedTime = new Date().toISOString();
    await this.save(s);
    return this.out(f);
  }

  async trash(id: string, scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    this.get(s, id, scopes, "this file").trashed = true;
    await this.save(s);
  }

  async createFolder(name: string, mark: string, scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    const f = this.add(s, { name, mimeType: FOLDER_MIME, parents: ["root"], appProperties: { [APP_PROPERTY]: mark } });
    await this.save(s);
    return this.out(f);
  }

  async findPrivateFolder(scopes: string[]) {
    const s = await this.load();
    this.check(s, scopes);
    const f = Object.values(s.files).find((x) => !x.trashed && x.mimeType === FOLDER_MIME && x.appProperties?.[APP_PROPERTY] === "private");
    return f ? this.out(f) : null;
  }
}

let instance: DriveApi | undefined;

export function drive(): DriveApi {
  return (instance ??= __TEST__ ? new FakeDrive() : new GoogleDrive());
}

export { SCOPE_FILE };
