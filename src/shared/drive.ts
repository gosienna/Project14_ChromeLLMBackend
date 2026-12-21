// Google Drive workflow library: the pure parts (unit-tested). Folder links, Drive API queries and
// URLs, the multipart upload body, response validation and the library's stored state.
//
// Each user signs in with their own Google account (chrome.identity, ui/drive/client.ts); the
// extension ships no key and no client secret. Scopes: drive.file for what the extension made (the
// user's private folder, host repos created here), drive.readonly only once the user adds a host
// repo by link (a folder someone shared with them).

export const SCOPE_FILE = "https://www.googleapis.com/auth/drive.file";
export const SCOPE_READONLY = "https://www.googleapis.com/auth/drive.readonly";

export const DRIVE_API = "https://www.googleapis.com/drive/v3";
export const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Workflow files the library lists and imports. */
export const WORKFLOW_SUFFIX = ".workflow.json";
/** The private folder's name, and the appProperties mark that finds it again. */
export const PRIVATE_FOLDER_NAME = "Local LLM Workflows";
export const APP_PROPERTY = "localLlm";

/** Listing limits: subfolders this deep under a repo, and files in all. */
export const MAX_DEPTH = 3;
export const MAX_FILES = 500;
export const MAX_HOSTS = 10;
/** Google takes simple and multipart uploads up to 5 MB; larger ones need a resumable session. */
export const MAX_SIMPLE_UPLOAD = 5_000_000;

/** chrome.storage.local key of the library's state (this browser only; never exported). */
export const DRIVE_STATE_KEY = "driveLibrary";

export interface DriveHost {
  folderId: string;
  name: string;
  addedAt: number;
  /** Created from this extension (drive.file covers it): its owner can publish to it here. */
  own?: boolean;
  /** Listed by this build of the extension (drive.config.json `hosts`): every install has it; it can't be removed. */
  builtIn?: boolean;
}

export interface DriveState {
  /** The user connected Drive (the token itself stays in Chrome's identity cache). */
  connected?: boolean;
  /** The user granted drive.readonly (asked when they added a host repo by link). */
  readonly?: boolean;
  privateFolderId?: string;
  hosts: DriveHost[];
}

export const emptyDriveState = (): DriveState => ({ hosts: [] });

const ID = /^[A-Za-z0-9_-]{10,200}$/;

/** A Drive id is letters, digits, - and _. */
export const isDriveId = (v: unknown): v is string => typeof v === "string" && ID.test(v);

/** The stored state, dropping anything malformed. */
export function parseDriveState(v: unknown): DriveState {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const hosts = (Array.isArray(o.hosts) ? o.hosts : [])
    .flatMap((x): DriveHost[] => {
      const h = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
      if (!isDriveId(h.folderId)) return [];
      return [{ folderId: h.folderId, name: typeof h.name === "string" && h.name ? h.name.slice(0, 200) : "Shared folder", addedAt: typeof h.addedAt === "number" ? h.addedAt : 0, ...(h.own === true ? { own: true } : {}) }];
    })
    .slice(0, MAX_HOSTS);
  return {
    ...(o.connected === true ? { connected: true } : {}),
    ...(o.readonly === true ? { readonly: true } : {}),
    ...(isDriveId(o.privateFolderId) ? { privateFolderId: o.privateFolderId } : {}),
    hosts,
  };
}

/** The host repos to show: the build's built-in ones first (unless the user added the same folder), then the user's. */
export function withBuiltIns(hosts: DriveHost[], builtIns: Array<{ folderId: string; name: string }>): DriveHost[] {
  const mine = new Set(hosts.map((h) => h.folderId));
  const fixed = builtIns.filter((b) => isDriveId(b.folderId) && !mine.has(b.folderId)).map((b) => ({ folderId: b.folderId, name: b.name, addedAt: 0, builtIn: true }));
  return [...fixed, ...hosts];
}

/** The scopes a token needs for what this browser uses. */
export const scopesFor = (state: Pick<DriveState, "readonly">): string[] => (state.readonly ? [SCOPE_FILE, SCOPE_READONLY] : [SCOPE_FILE]);

/**
 * A folder id from what the user pasted: a folder link (drive.google.com/drive/folders/<id>, with
 * /u/<n>/ or a query), an `open?id=` link, or the bare id. Null when it isn't one.
 */
export function parseFolderLink(input: string): string | null {
  const s = input.trim();
  if (isDriveId(s)) return s;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "drive.google.com") return null;
  const m = /\/folders\/([A-Za-z0-9_-]+)/.exec(url.pathname);
  const id = m?.[1] ?? url.searchParams.get("id");
  return isDriveId(id) ? id : null;
}

export const folderUrl = (id: string) => `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;
export const fileUrl = (id: string) => `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;

/** A string literal in a Drive query. */
const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** Children of a folder that aren't in the trash. */
export const childrenQuery = (folderId: string) => `${q(folderId)} in parents and trashed = false`;

/** The private folder this extension made (found again by its appProperties mark). */
export const privateFolderQuery = () => `mimeType = ${q(FOLDER_MIME)} and appProperties has { key=${q(APP_PROPERTY)} and value='private' } and trashed = false`;

export const FILE_FIELDS = "id,name,mimeType,modifiedTime,md5Checksum,size,owners(displayName,emailAddress),lastModifyingUser(displayName)";

/** Shared drives too: every call says so. */
const ALL_DRIVES = { supportsAllDrives: "true" };

export function listUrl(query: string, pageToken?: string): string {
  const p = new URLSearchParams({
    q: query,
    fields: `nextPageToken,files(${FILE_FIELDS})`,
    pageSize: "200",
    orderBy: "folder,name",
    includeItemsFromAllDrives: "true",
    ...ALL_DRIVES,
    ...(pageToken ? { pageToken } : {}),
  });
  return `${DRIVE_API}/files?${p}`;
}

export const metaUrl = (id: string) => `${DRIVE_API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ fields: FILE_FIELDS, ...ALL_DRIVES })}`;
export const mediaUrl = (id: string) => `${DRIVE_API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ alt: "media", ...ALL_DRIVES })}`;
export const createUrl = () => `${DRIVE_UPLOAD}/files?${new URLSearchParams({ uploadType: "multipart", fields: FILE_FIELDS, ...ALL_DRIVES })}`;
export const updateMediaUrl = (id: string) => `${DRIVE_UPLOAD}/files/${encodeURIComponent(id)}?${new URLSearchParams({ uploadType: "media", fields: FILE_FIELDS, ...ALL_DRIVES })}`;
/** Start a resumable upload: of a new file, or of new content for file `id`. */
export const resumableUrl = (id?: string) => `${DRIVE_UPLOAD}/files${id ? `/${encodeURIComponent(id)}` : ""}?${new URLSearchParams({ uploadType: "resumable", fields: FILE_FIELDS, ...ALL_DRIVES })}`;
/** Whether an upload session's address is Google's own (it gets the user's token and the app). */
export const isSessionUrl = (url: string | null): url is string => !!url && url.startsWith(`${DRIVE_UPLOAD}/files`);
export const patchUrl = (id: string) => `${DRIVE_API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ fields: FILE_FIELDS, ...ALL_DRIVES })}`;
export const folderCreateUrl = () => `${DRIVE_API}/files?${new URLSearchParams({ fields: FILE_FIELDS, ...ALL_DRIVES })}`;
export const ABOUT_URL = `${DRIVE_API}/about?fields=user(displayName,emailAddress)`;
export const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

/** A multipart/related body: the file's metadata, then its JSON content. */
export function multipartBody(metadata: Record<string, unknown>, content: string, boundary: string): string {
  return [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    content,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  md5?: string;
  size?: number;
  owner?: string;
  modifiedBy?: string;
}

/** One file from a Drive response, or null when it lacks an id or a name. */
export function parseFile(v: unknown): DriveFile | null {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (!isDriveId(o.id) || typeof o.name !== "string" || typeof o.mimeType !== "string") return null;
  const owners = Array.isArray(o.owners) ? (o.owners as Array<Record<string, unknown>>) : [];
  const owner = owners[0] && (typeof owners[0].displayName === "string" ? owners[0].displayName : typeof owners[0].emailAddress === "string" ? owners[0].emailAddress : undefined);
  const by = o.lastModifyingUser && typeof o.lastModifyingUser === "object" ? (o.lastModifyingUser as Record<string, unknown>).displayName : undefined;
  const size = typeof o.size === "string" ? Number(o.size) : typeof o.size === "number" ? o.size : undefined;
  return {
    id: o.id,
    name: o.name.slice(0, 300),
    mimeType: o.mimeType,
    ...(typeof o.modifiedTime === "string" ? { modifiedTime: o.modifiedTime } : {}),
    ...(typeof o.md5Checksum === "string" ? { md5: o.md5Checksum } : {}),
    ...(size !== undefined && Number.isFinite(size) ? { size } : {}),
    ...(owner ? { owner } : {}),
    ...(typeof by === "string" ? { modifiedBy: by } : {}),
  };
}

/** A files.list page. */
export function parseList(v: unknown): { files: DriveFile[]; next?: string } {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const files = (Array.isArray(o.files) ? o.files : []).flatMap((f) => parseFile(f) ?? []);
  return { files, ...(typeof o.nextPageToken === "string" && o.nextPageToken ? { next: o.nextPageToken } : {}) };
}

export const isFolder = (f: DriveFile) => f.mimeType === FOLDER_MIME;
export const isWorkflowFile = (f: DriveFile) => !isFolder(f) && f.name.toLowerCase().endsWith(WORKFLOW_SUFFIX);

/** A workflow file found under a repo, with the subfolder path it sits in ("" at the top). */
export interface RepoEntry extends DriveFile {
  path: string;
}

/**
 * Every workflow file in a folder and its subfolders, up to MAX_DEPTH levels down and MAX_FILES in
 * all (`truncated` says the walk stopped early). `children` lists one folder.
 */
export async function walkRepo(folderId: string, children: (id: string) => Promise<DriveFile[]>): Promise<{ entries: RepoEntry[]; truncated: boolean }> {
  const entries: RepoEntry[] = [];
  let truncated = false;
  const seen = new Set<string>();
  const visit = async (id: string, path: string, depth: number): Promise<void> => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const f of await children(id)) {
      if (entries.length >= MAX_FILES) {
        truncated = true;
        return;
      }
      if (isFolder(f)) {
        if (depth < MAX_DEPTH) await visit(f.id, path ? `${path}/${f.name}` : f.name, depth + 1);
        else truncated = true;
      } else if (isWorkflowFile(f)) entries.push({ ...f, path });
    }
  };
  await visit(folderId, "", 0);
  return { entries, truncated };
}

/** A file name for a workflow in Drive. */
export function driveFileName(workflowName: string): string {
  const base = workflowName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "workflow";
  return `${base}${WORKFLOW_SUFFIX}`;
}

/** What a failed Drive call means for the user. */
export function driveErrorMessage(status: number, body: string, what: string): string {
  let reason = "";
  try {
    reason = String((JSON.parse(body) as { error?: { message?: string } }).error?.message ?? "");
  } catch {
    // Not JSON.
  }
  if (status === 404 || status === 403) {
    if (/insufficient|scope/i.test(reason)) return `Drive didn't allow this: ${reason || "missing permission"}. Disconnect and connect again.`;
    return `You don't have access to ${what}. Ask its owner to share it with your Google account.`;
  }
  if (status === 401) return "Your Google sign-in expired. Connect again.";
  if (status === 429) return "Google Drive is rate limiting requests. Try again in a minute.";
  return `Google Drive answered ${status}${reason ? `: ${reason}` : ""}`;
}

/**
 * Whether the linked Drive file changed since this browser last saw it (`md5` from the last push
 * or pull). True also when Drive doesn't report a checksum.
 */
export const changedSince = (remoteMd5: string | undefined, lastMd5: string | undefined) => !remoteMd5 || remoteMd5 !== lastMd5;
