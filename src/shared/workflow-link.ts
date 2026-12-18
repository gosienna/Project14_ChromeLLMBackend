// What a pasted workflow link points at (the Add-a-workflow box). Pure.
//
// Links are fetched by the extension page itself, never by the router or a website. Only https,
// plus http for a server on this computer (localhost, 127.0.0.1), where people try out their own files.
// Share pages of common hosts are turned into their raw-file address, so a link copied from the
// browser's address bar works.

export type WorkflowLink =
  /** A link to download (https, or http on localhost). */
  | { kind: "https"; url: string; host: string }
  | { kind: "drive-file"; id: string }
  | { kind: "drive-folder"; id: string }
  | { kind: "invalid"; reason: string };

const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;

export function classifyWorkflowLink(input: string): WorkflowLink {
  const s = input.trim();
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { kind: "invalid", reason: "That isn't a link. Paste an address that starts with https://" };
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return { kind: "invalid", reason: "Only https:// links can be added." };
  if (url.username || url.password) return { kind: "invalid", reason: "Links with a user name or password can't be added." };

  if (url.hostname === "drive.google.com") {
    const folder = /\/folders\/([A-Za-z0-9_-]+)/.exec(url.pathname)?.[1];
    if (folder && DRIVE_ID.test(folder)) return { kind: "drive-folder", id: folder };
    const file = /\/file\/d\/([A-Za-z0-9_-]+)/.exec(url.pathname)?.[1] ?? url.searchParams.get("id");
    if (file && DRIVE_ID.test(file)) return { kind: "drive-file", id: file };
    return { kind: "invalid", reason: "That Google Drive link has no file or folder in it. Copy the file's link from Drive's Share menu." };
  }

  const raw = rawUrl(url);
  return { kind: "https", url: raw.href, host: raw.host };
}

/** The raw-file address for a share page: GitHub file pages, gists, Dropbox. Anything else as given. */
function rawUrl(url: URL): URL {
  // github.com/<owner>/<repo>/blob/<ref>/<path> → raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>
  if (url.hostname === "github.com") {
    const m = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(url.pathname);
    if (m) return new URL(`https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`);
  }
  // gist.github.com/<user>/<id> → its raw file (a single-file gist)
  if (url.hostname === "gist.github.com") {
    const m = /^\/([^/]+)\/([0-9a-f]+)\/?$/.exec(url.pathname);
    if (m) return new URL(`https://gist.githubusercontent.com/${m[1]}/${m[2]}/raw`);
  }
  // Dropbox share links show a page unless asked for the file.
  if (url.hostname === "www.dropbox.com" || url.hostname === "dropbox.com") {
    const u = new URL(url.href);
    u.searchParams.set("dl", "1");
    return u;
  }
  return url;
}

/** The match pattern for one origin, as chrome.permissions takes it. */
export const originPermission = (url: string): string => `${new URL(url).origin}/*`;
