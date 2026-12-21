import { afterEach, describe, expect, it, vi } from "vitest";
import {
  changedSince,
  childrenQuery,
  createUrl,
  driveErrorMessage,
  driveFileName,
  FOLDER_MIME,
  isWorkflowFile,
  listUrl,
  MAX_DEPTH,
  MAX_FILES,
  MAX_HOSTS,
  multipartBody,
  parseDriveState,
  parseFile,
  parseFolderLink,
  parseList,
  privateFolderQuery,
  SCOPE_FILE,
  SCOPE_READONLY,
  scopesFor,
  walkRepo,
  withBuiltIns,
  type DriveFile,
} from "../src/shared/drive";
import { GoogleDrive } from "../src/ui/drive/client";
import { emptyWorkflow } from "../src/ui/workflow/model";
import { contentKey, exportWorkflow, importWorkflow } from "../src/ui/workflow/portable";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";

describe("drive folder links", () => {
  it("takes folder links, open?id= links and bare ids", () => {
    expect(parseFolderLink(`https://drive.google.com/drive/folders/${ID}`)).toBe(ID);
    expect(parseFolderLink(`https://drive.google.com/drive/u/1/folders/${ID}?usp=sharing`)).toBe(ID);
    expect(parseFolderLink(`https://drive.google.com/open?id=${ID}`)).toBe(ID);
    expect(parseFolderLink(`  ${ID}  `)).toBe(ID);
  });

  it("refuses other hosts, plain http and junk", () => {
    expect(parseFolderLink(`https://evil.example/drive/folders/${ID}`)).toBeNull();
    expect(parseFolderLink(`http://drive.google.com/drive/folders/${ID}`)).toBeNull();
    expect(parseFolderLink("https://drive.google.com/drive/my-drive")).toBeNull();
    expect(parseFolderLink("not a link")).toBeNull();
    expect(parseFolderLink("short")).toBeNull();
  });
});

describe("drive queries and bodies", () => {
  it("quotes ids in queries and lists shared drives too", () => {
    expect(childrenQuery("a'b\\c")).toBe("'a\\'b\\\\c' in parents and trashed = false");
    expect(privateFolderQuery()).toContain("appProperties has { key='localLlm' and value='private' }");
    const url = new URL(listUrl(childrenQuery(ID), "tok"));
    expect(url.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(url.searchParams.get("pageToken")).toBe("tok");
    expect(url.searchParams.get("fields")).toContain("md5Checksum");
    expect(createUrl()).toContain("uploadType=multipart");
  });

  it("builds a multipart/related body: metadata, then content", () => {
    const body = multipartBody({ name: "a.workflow.json", parents: [ID] }, '{"x":1}', "BOUND");
    const parts = body.split("--BOUND");
    expect(parts).toHaveLength(4);
    expect(parts[1]).toContain('"parents":["' + ID + '"]');
    expect(parts[2]).toContain('{"x":1}');
    expect(parts[3]).toBe("--\r\n");
  });

  it("names workflow files safely", () => {
    expect(driveFileName('My/flow: "v2"')).toBe("My flow v2 .workflow.json".replace(" .", "."));
    expect(driveFileName("   ")).toBe("workflow.workflow.json");
  });
});

describe("drive responses", () => {
  it("keeps what it needs and drops malformed files", () => {
    const f = parseFile({ id: ID, name: "a.workflow.json", mimeType: "application/json", md5Checksum: "abc", size: "12", owners: [{ displayName: "Ann" }], lastModifyingUser: { displayName: "Bob" }, extra: 1 });
    expect(f).toEqual({ id: ID, name: "a.workflow.json", mimeType: "application/json", md5: "abc", size: 12, owner: "Ann", modifiedBy: "Bob" });
    expect(parseFile({ id: "x", name: "a", mimeType: "b" })).toBeNull();
    expect(parseList({ files: [{ id: ID, name: "a", mimeType: "b" }, { nope: 1 }], nextPageToken: "n" })).toEqual({ files: [{ id: ID, name: "a", mimeType: "b" }], next: "n" });
  });

  it("tells workflow files from folders and other files", () => {
    const file = (name: string, mimeType = "application/json") => ({ id: ID, name, mimeType });
    expect(isWorkflowFile(file("A.Workflow.JSON"))).toBe(true);
    expect(isWorkflowFile(file("a.json"))).toBe(false);
    expect(isWorkflowFile(file("x.workflow.json", FOLDER_MIME))).toBe(false);
  });

  it("explains failures", () => {
    expect(driveErrorMessage(404, "", "this folder")).toContain("You don't have access to this folder");
    expect(driveErrorMessage(403, JSON.stringify({ error: { message: "Request had insufficient authentication scopes." } }), "x")).toContain("Disconnect and connect again");
    expect(driveErrorMessage(401, "", "x")).toContain("expired");
    expect(driveErrorMessage(500, "{}", "x")).toBe("Google Drive answered 500");
  });

  it("calls a file changed when its checksum differs or is missing", () => {
    expect(changedSince("a", "a")).toBe(false);
    expect(changedSince("a", "b")).toBe(true);
    expect(changedSince(undefined, "a")).toBe(true);
  });
});

describe("drive state", () => {
  it("drops malformed hosts and caps them", () => {
    const hosts = Array.from({ length: MAX_HOSTS + 3 }, (_, i) => ({ folderId: `${ID}${i}`, name: `h${i}`, addedAt: i }));
    const s = parseDriveState({ connected: true, readonly: "yes", privateFolderId: "bad id!", hosts: [{ folderId: "x" }, ...hosts] });
    expect(s.connected).toBe(true);
    expect(s.readonly).toBeUndefined();
    expect(s.privateFolderId).toBeUndefined();
    expect(s.hosts).toHaveLength(MAX_HOSTS);
    expect(parseDriveState(undefined)).toEqual({ hosts: [] });
  });

  it("lists the build's host repos first, once, and drops malformed ones", () => {
    const mine = { folderId: `${ID}1`, name: "Mine", addedAt: 5 };
    const hosts = withBuiltIns([mine], [{ folderId: ID, name: "Shared workflows" }, { folderId: `${ID}1`, name: "dup" }, { folderId: "bad", name: "x" }]);
    expect(hosts).toEqual([{ folderId: ID, name: "Shared workflows", addedAt: 0, builtIn: true }, mine]);
  });

  it("asks for drive.readonly only once a host repo was added by link", () => {
    expect(scopesFor({})).toEqual([SCOPE_FILE]);
    expect(scopesFor({ readonly: true })).toEqual([SCOPE_FILE, SCOPE_READONLY]);
  });
});

describe("walking a repo", () => {
  const folder = (id: string, name: string): DriveFile => ({ id, name, mimeType: FOLDER_MIME });
  const wf = (id: string, name: string): DriveFile => ({ id, name: `${name}.workflow.json`, mimeType: "application/json" });

  it("lists workflow files in subfolders with their path, and stops at the depth limit", async () => {
    const tree: Record<string, DriveFile[]> = {
      root: [wf("w1", "top"), folder("f1", "team"), { id: "x", name: "notes.txt", mimeType: "text/plain" }],
      f1: [wf("w2", "inner"), folder("f2", "deeper")],
      f2: [folder("f3", "deepest")],
      f3: [folder("f4", "too deep"), wf("w3", "deep")],
      f4: [wf("w4", "unseen")],
    };
    const r = await walkRepo("root", async (id) => tree[id] ?? []);
    expect(r.entries.map((e) => [e.id, e.path])).toEqual([["w1", ""], ["w2", "team"], ["w3", "team/deeper/deepest"]]);
    expect(MAX_DEPTH).toBe(3);
    expect(r.truncated).toBe(true);
  });

  it("stops at the file limit and doesn't loop on a folder listed twice", async () => {
    const many = Array.from({ length: MAX_FILES + 5 }, (_, i) => wf(`w${i}`, `n${i}`));
    const r = await walkRepo("root", async (id) => (id === "root" ? [folder("root", "self"), ...many] : []));
    expect(r.entries).toHaveLength(MAX_FILES);
    expect(r.truncated).toBe(true);
  });
});

describe("workflow files never carry the drive link", () => {
  it("leaves drive out of exports and imports", () => {
    const wf = emptyWorkflow("Linked");
    wf.drive = { fileId: ID, md5: "abc", where: "private", folderId: ID };
    const text = JSON.stringify(exportWorkflow(wf));
    expect(text).not.toContain(ID);
    expect(importWorkflow(text).drive).toBeUndefined();
    expect(importWorkflow(text).untrusted).toBe(true);
  });
});

describe("local edits since a pull", () => {
  it("ignores panning and Drive bookkeeping, and sees real changes", () => {
    const wf = emptyWorkflow("Flow");
    const before = contentKey(wf);
    expect(contentKey({ ...wf, view: { x: 50, y: -20, zoom: 2 }, untrusted: true, drive: { fileId: ID, md5: "m", where: "host" }, updatedAt: 99 })).toBe(before);
    expect(contentKey({ ...wf, description: "changed" })).not.toBe(before);
    // A round trip through a file gives the same content back.
    expect(contentKey(importWorkflow(JSON.stringify(exportWorkflow(wf))))).toBe(before);
  });
});

describe("GoogleDrive client", () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let tokens: string[];
  const removed: string[] = [];

  function stub(responses: Array<() => Response>) {
    tokens = ["t1", "t2"];
    calls.length = 0;
    removed.length = 0;
    vi.stubGlobal("chrome", {
      runtime: { getManifest: () => ({ oauth2: { client_id: "x.apps.googleusercontent.com" } }) },
      identity: {
        getAuthToken: async () => ({ token: tokens[0] }),
        removeCachedAuthToken: async ({ token }: { token: string }) => {
          removed.push(token);
          tokens.shift();
        },
      },
    });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error(`unexpected fetch ${url}`);
      return next();
    });
  }
  const json = (v: unknown, status = 200) => () => new Response(JSON.stringify(v), { status });

  afterEach(() => vi.unstubAllGlobals());

  it("sends the token, follows pages, and retries once with a fresh token after a 401", async () => {
    stub([json({}, 401), json({ files: [{ id: ID, name: "a.workflow.json", mimeType: "application/json" }], nextPageToken: "p2" }), json({ files: [{ id: `${ID}9`, name: "b.workflow.json", mimeType: "application/json" }] })]);
    const files = await new GoogleDrive().list(ID, [SCOPE_FILE]);
    expect(files.map((f) => f.name)).toEqual(["a.workflow.json", "b.workflow.json"]);
    expect(removed).toEqual(["t1"]);
    expect((calls[1].init?.headers as Record<string, string>).Authorization).toBe("Bearer t2");
    expect(new URL(calls[2].url).searchParams.get("pageToken")).toBe("p2");
  });

  it("says when the user has no access", async () => {
    stub([json({ error: { message: "File not found" } }, 404)]);
    await expect(new GoogleDrive().meta(ID, [SCOPE_FILE, SCOPE_READONLY])).rejects.toThrow("You don't have access");
  });

  it("creates files with a multipart upload into the folder", async () => {
    stub([json({ id: ID, name: "x.workflow.json", mimeType: "application/json", md5Checksum: "m" })]);
    const f = await new GoogleDrive().create(`${ID}0`, "x.workflow.json", "{}", [SCOPE_FILE]);
    expect(f.md5).toBe("m");
    expect(calls[0].init?.method).toBe("POST");
    expect((calls[0].init?.headers as Record<string, string>)["Content-Type"]).toMatch(/^multipart\/related; boundary=wf/);
    expect(String(calls[0].init?.body)).toContain(`"parents":["${ID}0"]`);
  });

  it("sends more than 5 MB through a resumable session, for new files and updates", async () => {
    const big = "x".repeat(5_000_001);
    const session = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc";
    const start = () => new Response(null, { status: 200, headers: { Location: session } });
    const done = json({ id: ID, name: "x.workflow.json", mimeType: "application/json", md5Checksum: "m" });
    stub([start, done, start, done]);
    expect((await new GoogleDrive().create(`${ID}0`, "x.workflow.json", big, [SCOPE_FILE])).md5).toBe("m");
    expect(calls[0].url).toContain("uploadType=resumable");
    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({ name: "x.workflow.json", parents: [`${ID}0`] });
    expect((calls[0].init?.headers as Record<string, string>)["X-Upload-Content-Length"]).toBe("5000001");
    expect(calls[1]).toMatchObject({ url: session, init: { method: "PUT" } });
    expect((calls[1].init?.body as Blob).size).toBe(5_000_001);
    await new GoogleDrive().update(ID, big, [SCOPE_FILE]);
    expect(calls[2].init?.method).toBe("PATCH");
    expect(calls[2].url).toContain(`/files/${ID}?`);
    expect(calls[3].init?.method).toBe("PUT");
  });

  it("sends nothing to an upload address that isn't Google's", async () => {
    for (const Location of ["https://evil.example/upload/drive/v3/files", "https://www.googleapis.com.evil.example/upload/drive/v3/files"]) {
      stub([() => new Response(null, { status: 200, headers: { Location } })]);
      await expect(new GoogleDrive().update(ID, "x".repeat(5_000_001), [SCOPE_FILE])).rejects.toThrow("didn't start the upload");
      expect(calls).toHaveLength(1);
    }
  });

  it("refuses to connect without an OAuth client in the manifest", async () => {
    stub([]);
    vi.stubGlobal("chrome", { runtime: { getManifest: () => ({}) } });
    await expect(new GoogleDrive().connect([SCOPE_FILE])).rejects.toThrow("isn't set up");
  });
});
