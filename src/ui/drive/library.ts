// The Drive workflow library behind the Drive page and the Workflows list: the user's connection,
// host repos (folders shared with them, read with drive.readonly; or made here, which drive.file
// covers), their private folder, and moving workflows between Drive and this browser.
//
// Trust: everything pulled from Drive comes in `untrusted` (no block runs until Allow scripts),
// like any import. A pull of the exact version this browser last pushed or pulled changes nothing.

import {
  changedSince,
  DRIVE_STATE_KEY,
  driveFileName,
  emptyDriveState,
  FOLDER_MIME,
  isFolder,
  MAX_HOSTS,
  parseDriveState,
  parseFolderLink,
  PRIVATE_FOLDER_NAME,
  scopesFor,
  SCOPE_FILE,
  SCOPE_READONLY,
  walkRepo,
  withBuiltIns,
  type DriveFile,
  type DriveHost,
  type DriveState,
  type RepoEntry,
} from "../../shared/drive";
import { collectFiles, saveImported } from "../workflow/data-files";
import { contentKey, exportWorkflow, importApp } from "../workflow/portable";
import { allFiles, type DriveLink, type Workflow } from "../workflow/model";
import { deleteFileBlobs, getWorkflow, listWorkflows, saveMerged } from "../workflow/store";
import { drive, DriveError, type DriveAccount } from "./client";

declare const __DRIVE_HOSTS__: string;

/** Host repos this build lists for everyone (drive.config.json `hosts`). */
export const builtInHosts = (): Array<{ folderId: string; name: string }> => JSON.parse(__DRIVE_HOSTS__) as Array<{ folderId: string; name: string }>;

/** Every host repo to show: built-in ones, then the user's. */
export const hostsFor = (s: DriveState): DriveHost[] => withBuiltIns(s.hosts, builtInHosts());

/** Ask Google for drive.readonly (from a click), which host repos shared with the user need. */
export async function grantReadonly(): Promise<void> {
  await drive().connect([SCOPE_FILE, SCOPE_READONLY]);
  await update((x) => {
    x.connected = true;
    x.readonly = true;
  });
}

export { DriveError };

export async function loadState(): Promise<DriveState> {
  return parseDriveState((await chrome.storage.local.get(DRIVE_STATE_KEY))[DRIVE_STATE_KEY] ?? emptyDriveState());
}

async function saveState(s: DriveState): Promise<void> {
  await chrome.storage.local.set({ [DRIVE_STATE_KEY]: s });
}

async function update(change: (s: DriveState) => void): Promise<DriveState> {
  const s = await loadState();
  change(s);
  await saveState(s);
  return s;
}

/** Re-render when another page changes the library's state. */
export function onStateChange(listener: () => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && DRIVE_STATE_KEY in changes) listener();
  });
}

export const configured = () => drive().configured();

/** Sign in from a click (asks for the identity permission first). */
export async function connect(): Promise<DriveAccount> {
  const s = await loadState();
  const account = await drive().connect(scopesFor(s));
  await update((x) => (x.connected = true));
  return account;
}

export async function disconnect(): Promise<void> {
  await drive().disconnect();
  await update((x) => {
    x.connected = false;
    x.readonly = false;
  });
}

export async function account(): Promise<DriveAccount> {
  return drive().account(scopesFor(await loadState()));
}

// ---- Host repos ---------------------------------------------------------------------------

/**
 * Add a host repo by its link. A folder someone shared needs drive.readonly, which Google asks the
 * user for here (from their click).
 */
export async function addHost(link: string): Promise<DriveHost> {
  const folderId = parseFolderLink(link);
  if (!folderId) throw new DriveError("That isn't a Google Drive folder link. Copy the link of the folder (drive.google.com/drive/folders/…).", 0);
  let s = await loadState();
  if (hostsFor(s).some((h) => h.folderId === folderId)) throw new DriveError("That host repo is already in the list.", 0);
  if (s.hosts.length >= MAX_HOSTS) throw new DriveError(`At most ${MAX_HOSTS} host repos.`, 0);
  if (!s.readonly) {
    await drive().connect([SCOPE_FILE, SCOPE_READONLY]);
    s = await update((x) => {
      x.connected = true;
      x.readonly = true;
    });
  }
  const folder = await drive().meta(folderId, scopesFor(s));
  if (folder.mimeType !== FOLDER_MIME) throw new DriveError("That link is a file, not a folder. Use the link of the folder that holds the apps.", 0);
  const host: DriveHost = { folderId, name: folder.name, addedAt: Date.now() };
  await update((x) => x.hosts.push(host));
  return host;
}

/** A host repo made here: drive.file covers it, so its owner can publish to it. They share it in Drive. */
export async function createHost(name: string): Promise<DriveHost> {
  const s = await loadState();
  if (s.hosts.length >= MAX_HOSTS) throw new DriveError(`At most ${MAX_HOSTS} host repos.`, 0);
  const folder = await drive().createFolder(name.trim() || "Shared apps", "host", scopesFor(s));
  const host: DriveHost = { folderId: folder.id, name: folder.name, addedAt: Date.now(), own: true };
  await update((x) => x.hosts.push(host));
  return host;
}

export async function removeHost(folderId: string): Promise<void> {
  await update((x) => (x.hosts = x.hosts.filter((h) => h.folderId !== folderId)));
}

/** The workflow files in a repo (subfolders included, up to the walk's limits). */
export async function listRepo(folderId: string): Promise<{ entries: RepoEntry[]; truncated: boolean }> {
  const scopes = scopesFor(await loadState());
  return walkRepo(folderId, (id) => drive().list(id, scopes));
}

// ---- The private folder -------------------------------------------------------------------

/** Find the private folder this extension made before (another computer, say), else make it. */
export async function linkPrivate(): Promise<string> {
  const scopes = scopesFor(await loadState());
  const found = (await drive().findPrivateFolder(scopes)) ?? (await drive().createFolder(PRIVATE_FOLDER_NAME, "private", scopes));
  await update((x) => (x.privateFolderId = found.id));
  return found.id;
}

export async function unlinkPrivate(): Promise<void> {
  await update((x) => delete x.privateFolderId);
}

export async function trashFile(fileId: string): Promise<void> {
  await drive().trash(fileId, scopesFor(await loadState()));
}

// ---- Workflows in and out -----------------------------------------------------------------

/** The local workflow linked to a Drive file, if any. */
export async function linkedWorkflow(fileId: string): Promise<Workflow | undefined> {
  return (await listWorkflows()).find((w) => w.drive?.fileId === fileId);
}

/** A file's text. */
async function fetchText(file: DriveFile): Promise<string> {
  if (isFolder(file)) throw new DriveError("That's a folder, not an app file.", 0);
  return drive().download(file.id, scopesFor(await loadState()));
}

/** A workflow file's summary (Markdown), for showing before import. */
export async function summary(file: DriveFile): Promise<string> {
  const text = await fetchText(file);
  try {
    const s = (JSON.parse(text) as { summary?: unknown }).summary;
    return typeof s === "string" ? s : "";
  } catch {
    throw new DriveError(`"${file.name}" isn't an app file (not JSON).`, 0);
  }
}

/**
 * A fingerprint of what a workflow carries in its file (exportWorkflow, without the canvas view):
 * plus which version of each binary file it has; stored on its Drive link at each pull and upload,
 * so a later change here shows as a local edit.
 */
export async function contentHash(wf: Workflow): Promise<string> {
  const files = allFiles(wf).map(({ file, scope }) => [scope, file.name, file.mime, file.size, file.updatedAt]);
  const bytes = new TextEncoder().encode(contentKey(wf) + (files.length ? JSON.stringify(files) : ""));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether the workflow changed here since it was last pulled or uploaded. A link without a
 * fingerprint (made before they were kept) counts as edited, so nothing is overwritten unasked.
 */
export async function editedHere(wf: Workflow): Promise<boolean> {
  return !wf.drive?.localHash || (await contentHash(wf)) !== wf.drive.localHash;
}

/**
 * Whether the linked copy is the Drive file's current version. Not when the file carries binary
 * files the copy lacks: extensions up to 1.1.4 dropped them on import, so the same version has to be
 * pulled again. Told by size: the file is clearly larger than the copy without files would be.
 */
export function isCurrent(linked: Workflow, file: Pick<DriveFile, "md5" | "size">): boolean {
  if (changedSince(file.md5, linked.drive?.md5)) return false;
  if (allFiles(linked).length || file.size === undefined) return true;
  const text = new TextEncoder().encode(JSON.stringify(exportWorkflow(linked), null, 2)).length;
  return file.size <= text * 1.1 + 200;
}

/** Where a pull came from, for the link (shown as the workflow's tag). */
export interface PullSource {
  where: DriveLink["where"];
  /** The host repo's name. */
  repo?: string;
}

export type PullMode = "auto" | "replace" | "keep-both";

export type PullResult =
  // leftOut: files the app uses that the Drive file doesn't carry and this browser doesn't have.
  | { status: "imported" | "replaced"; workflow: Workflow; leftOut: string[] }
  | { status: "kept-both"; workflow: Workflow; mine: Workflow; leftOut: string[] }
  | { status: "up-to-date"; workflow: Workflow; edited: boolean }
  | { status: "conflict"; workflow: Workflow; remote: DriveFile };

async function linkFor(file: DriveFile, source: PullSource, wf: Workflow): Promise<DriveLink> {
  return {
    fileId: file.id,
    md5: file.md5 ?? "",
    where: source.where,
    ...(source.repo ? { repo: source.repo } : {}),
    ...(file.owner ? { owner: file.owner } : {}),
    localHash: await contentHash(wf),
  };
}

/**
 * Bring a Drive workflow into this browser. Not linked here yet: a new workflow. Linked to a local
 * workflow:
 * - the file is the version this browser last saw (isCurrent): nothing changes (`up-to-date`);
 * - it changed and the local copy didn't: the local copy takes the file's content (same id).
 *   Binary files the file carries replace the local ones; when it carries none, the local ones stay
 *   (a block's, while one block here and one there have its title);
 * - both changed: `conflict` (mode "auto"), and the caller asks the user: "replace" (their edits
 *   go) or "keep-both" (their copy stays, unlinked and renamed "… (my edits)"; the file comes in
 *   as a new linked workflow).
 * Whatever comes from Drive is `untrusted` until the user allows its scripts.
 */
export async function pull(file: DriveFile, source: PullSource, mode: PullMode = "auto"): Promise<PullResult> {
  const linked = await linkedWorkflow(file.id);
  if (linked && isCurrent(linked, file)) return { status: "up-to-date", workflow: linked, edited: await editedHere(linked) };
  if (linked && mode === "auto" && (await editedHere(linked))) return { status: "conflict", workflow: linked, remote: file };
  const { workflow: imported, blobs, leftOut } = importApp(await fetchText(file));
  if (!linked || mode === "keep-both") {
    imported.drive = await linkFor(file, source, imported);
    const workflow = await saveImported({ workflow: imported, blobs });
    if (!linked) return { status: "imported", workflow, leftOut };
    // The user's edited copy: no longer linked, so later pulls and uploads leave it alone.
    const mine = await saveMerged(structuredClone(linked), { ...linked, name: `${linked.name} (my edits)`.slice(0, 200), drive: undefined });
    return { status: "kept-both", workflow, mine, leftOut };
  }
  const replaced: Workflow = { ...imported, id: linked.id, createdAt: linked.createdAt, untrusted: true };
  if (!blobs.size) {
    if (linked.files?.length) replaced.files = linked.files;
    const only = (wf: Workflow, title: string) => {
      const same = wf.blocks.filter((b) => b.title === title);
      return same.length === 1 ? same[0] : undefined;
    };
    for (const b of replaced.blocks) {
      const files = only(replaced, b.title) && only(linked, b.title)?.files;
      if (files?.length) b.files = files;
    }
  }
  replaced.drive = await linkFor(file, source, replaced);
  const workflow = await saveImported({ workflow: replaced, blobs });
  // Only once the new version is saved: the bytes nothing names any more.
  const kept = allFiles(replaced);
  const gone = allFiles(linked).map((f) => f.file.id).filter((id) => !kept.some((k) => k.file.id === id));
  if (gone.length) await deleteFileBlobs(linked.id, gone);
  return { status: "replaced", workflow, leftOut: leftOut.filter((n) => !kept.some((k) => k.file.name === n)) };
}

/**
 * Bring in one workflow file from its Drive link (the Add-a-workflow box). Reading a file someone
 * shared takes drive.readonly, which Google asks the user for here (from their click).
 */
export async function pullFileLink(fileId: string, mode: PullMode = "auto"): Promise<PullResult> {
  if (!configured()) throw new DriveError("Google Drive isn't set up in this build of the extension. Download the file from Drive and add it as a file instead.", 0);
  let s = await loadState();
  if (!s.readonly) {
    await drive().connect([SCOPE_FILE, SCOPE_READONLY]);
    s = await update((x) => {
      x.connected = true;
      x.readonly = true;
    });
  }
  const file = await drive().meta(fileId, scopesFor(s));
  if (file.mimeType === FOLDER_MIME) throw new DriveError("That link is a folder. Paste it again to add it as a host repo, or use the link of one app file.", 0);
  return pull(file, { where: "host", repo: "a shared link" }, mode);
}

/**
 * Check a linked workflow's Drive file and pull it when it changed (the Workflows list's Refresh).
 * Throws when the file is gone from Drive or the user can't read it any more.
 */
export async function refresh(workflowId: string, mode: PullMode = "auto"): Promise<PullResult> {
  const wf = await getWorkflow(workflowId);
  if (!wf?.drive) throw new DriveError("This app isn't linked to a Drive file.", 0);
  const remote = await drive().meta(wf.drive.fileId, scopesFor(await loadState())).catch((e: unknown) => {
    if (e instanceof DriveError && e.status === 404) throw new DriveError("Its Drive file is gone, or you no longer have access to it.", 404);
    throw e;
  });
  return pull(remote, { where: wf.drive.where, ...(wf.drive.repo ? { repo: wf.drive.repo } : {}) }, mode);
}

export type UploadMode = "auto" | "overwrite" | "new";

export type UploadResult = { status: "created" | "updated"; file: DriveFile } | { status: "conflict"; remote: DriveFile };

/**
 * Upload a workflow to a folder. When it is already linked to a file in that folder, that file is
 * updated, unless it changed in Drive since this browser last saw it: then `conflict`, and the
 * caller asks the user to overwrite or keep both ("new"). `includeFiles`: its binary files go along
 * (the user's answer, export-dialog.ts).
 */
export async function upload(workflowId: string, folderId: string, where: DriveLink["where"], mode: UploadMode = "auto", includeFiles = false): Promise<UploadResult> {
  const wf = await getWorkflow(workflowId);
  if (!wf) throw new DriveError("That app no longer exists.", 0);
  const scopes = scopesFor(await loadState());
  const content = JSON.stringify(exportWorkflow(wf, includeFiles ? await collectFiles(wf, allFiles(wf).map((f) => f.file)) : undefined), null, 2);
  const link = wf.drive && wf.drive.where === where && (wf.drive.folderId ?? folderId) === folderId ? wf.drive : undefined;
  let file: DriveFile | undefined;
  let status: "created" | "updated" = "created";
  if (link && mode !== "new") {
    const remote = await drive().meta(link.fileId, scopes).catch((e: unknown) => {
      // Deleted or trashed in Drive: upload it as a new file.
      if (e instanceof DriveError && e.status === 404) return undefined;
      throw e;
    });
    if (remote) {
      if (mode === "auto" && changedSince(remote.md5, link.md5)) return { status: "conflict", remote };
      file = await drive().update(link.fileId, content, scopes);
      status = "updated";
    }
  }
  file ??= await drive().create(folderId, driveFileName(wf.name), content, scopes);
  const base = structuredClone(wf);
  // The fingerprint of what was uploaded: a later change here shows as a local edit.
  await saveMerged(base, { ...wf, drive: { fileId: file.id, md5: file.md5 ?? "", where, folderId, localHash: await contentHash(wf) } });
  return { status, file };
}
