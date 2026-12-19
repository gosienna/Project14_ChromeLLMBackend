import "fake-indexeddb/auto";
import { beforeAll, describe, expect, it } from "vitest";
import { fakeArea } from "./fake-storage";
import type { Workflow } from "../src/ui/workflow/model";

// The fake folder of test builds, edited here as an IDE would.
const g = globalThis as unknown as Record<string, unknown>;
g.__TEST__ = true;
const area = fakeArea();
g.chrome = { storage: { local: area, onChanged: { addListener() {}, removeListener() {} } } };

type Files = Record<string, { text?: string; b64?: string; t: number }>;
let t = Date.now() + 1_000_000;
async function files(name = "ws"): Promise<Files> {
  const s = (await area.get("testFolderFake")).testFolderFake as Record<string, { files: Files }>;
  return s[name].files;
}
async function edit(fn: (f: Files) => void, name = "ws") {
  const s = (await area.get("testFolderFake")).testFolderFake as Record<string, { files: Files }>;
  fn(s[name].files);
  await area.set({ testFolderFake: s });
}
const put = (f: Files, path: string, text: string) => (f[path] = { text, t: ++t });

let sync: typeof import("../src/ui/workflow/folder-sync");
let store: typeof import("../src/ui/workflow/store");
let model: typeof import("../src/ui/workflow/model");
let wsId = "";

beforeAll(async () => {
  sync = await import("../src/ui/workflow/folder-sync");
  store = await import("../src/ui/workflow/store");
  model = await import("../src/ui/workflow/model");
  await area.set({ testFolderPick: "ws" });
  const picked = await sync.pickWorkspace();
  if (!picked || "already" in picked) throw new Error("not picked");
  wsId = (await sync.linkWorkspace(picked.root)).id;
});

const appsIn = async () => (await store.listWorkflows()).filter((w) => w.folder?.workspace === wsId);

describe("workspace folder sync", () => {
  it("links an empty folder with AGENTS.md and a starter app", async () => {
    const f = await files();
    expect(f["AGENTS.md"].text).toContain("# Building apps in this folder");
    expect(f["hello-app/app.json"].text).toContain('"name": "Hello app"');
    expect(f["hello-app/blocks/hello/index.html"].text).toContain("<h1>Hello</h1>");
    const apps = await appsIn();
    expect(apps.map((w) => w.name)).toEqual(["Hello app"]);
    expect(apps[0].untrusted).toBeUndefined();
    await sync.syncWorkspaceOnce(wsId);
    expect((await files())[".runs/workspace.json"].text).toContain("hello-app");
  });

  it("reads a disk edit into the app, keeping ids", async () => {
    const [before] = await appsIn();
    const comp = before.blocks[0].components.find((c) => c.name === "app.js")!;
    await edit((f) => put(f, "hello-app/blocks/hello/app.js", "api.done(42);\n"));
    await sync.syncWorkspaceOnce(wsId);
    const [after] = await appsIn();
    const c = after.blocks[0].components.find((x) => x.name === "app.js")!;
    expect(c.content).toBe("api.done(42);\n");
    expect(c.id).toBe(comp.id);
    expect(JSON.parse((await files())["hello-app/.runs/sync.json"].text!).direction).toBe("from-disk");
  });

  it("writes an app edit to disk, and removes only files it wrote", async () => {
    const [wf] = await appsIn();
    await edit((f) => put(f, "hello-app/blocks/hello/notes/keep.txt", "mine"));
    await sync.syncWorkspaceOnce(wsId);
    const next: Workflow = structuredClone(wf);
    model.writeComponent(next, next.blocks[0].id, "extra.js", "script", "// added in the extension");
    next.blocks[0].components = next.blocks[0].components.filter((c) => c.name !== "style.css");
    await store.saveMerged(wf, next);
    await sync.syncWorkspaceOnce(wsId);
    const f = await files();
    expect(f["hello-app/blocks/hello/extra.js"].text).toBe("// added in the extension");
    expect(f["hello-app/blocks/hello/style.css"]).toBeUndefined();
    expect(f["hello-app/blocks/hello/notes/keep.txt"].text).toBe("mine");
  });

  it("merges edits made on both sides", async () => {
    const [wf] = await appsIn();
    await edit((f) => put(f, "hello-app/blocks/hello/app.js", "api.done('disk');\n"));
    const next: Workflow = structuredClone(wf);
    next.description = "changed in the extension";
    await store.saveMerged(wf, next);
    await sync.syncWorkspaceOnce(wsId);
    const [after] = await appsIn();
    expect(after.description).toBe("changed in the extension");
    expect(after.blocks[0].components.find((c) => c.name === "app.js")!.content).toBe("api.done('disk');\n");
    expect(JSON.parse((await files())["hello-app/app.json"].text!).description).toBe("changed in the extension");
  });

  it("keeps the last good state when a file is invalid, and says why", async () => {
    await edit((f) => put(f, "hello-app/blocks/hello/block.json", "{ oops"));
    await sync.syncWorkspaceOnce(wsId);
    const sj = JSON.parse((await files())["hello-app/.runs/sync.json"].text!);
    expect(sj.ok).toBe(false);
    expect(sj.errors[0]).toContain("blocks/hello/block.json");
    const [wf] = await appsIn();
    expect(wf.blocks[0].title).toBe("Hello");
    await edit((f) => put(f, "hello-app/blocks/hello/block.json", JSON.stringify({ title: "Hello again" })));
    await sync.syncWorkspaceOnce(wsId);
    expect((await appsIn())[0].blocks[0].title).toBe("Hello again");
  });

  it("turns a new folder into a trusted app, relinks a renamed one, marks a removed one missing", async () => {
    const hello = (await appsIn())[0];
    await edit((f) => {
      put(f, "second/app.json", JSON.stringify({ format: "agent-browser-toolkit/app-folder", version: 1, name: "Second" }));
      put(f, "second/blocks/main/main.js", "return 1;");
    });
    await sync.syncWorkspaceOnce(wsId);
    const second = (await appsIn()).find((w) => w.name === "Second")!;
    expect(second.untrusted).toBeUndefined();
    expect(second.blocks[0].components[0].name).toBe("main.js");
    expect(JSON.parse((await files())["second/app.json"].text!).id).toBe(second.id);

    // Rename hello-app → greeter: same app.
    await edit((f) => {
      for (const p of Object.keys(f)) if (p.startsWith("hello-app/")) {
        f[`greeter/${p.slice("hello-app/".length)}`] = f[p];
        delete f[p];
      }
    });
    await sync.syncWorkspaceOnce(wsId);
    const renamed = (await store.getWorkflow(hello.id))!;
    expect(renamed.folder).toEqual({ workspace: wsId, dir: "greeter" });

    // A copy with the same id: an app of its own.
    await edit((f) => {
      for (const p of Object.keys(f)) if (p.startsWith("greeter/") && !p.includes(".runs")) f[`copy/${p.slice("greeter/".length)}`] = { ...f[p], t: ++t };
    });
    await sync.syncWorkspaceOnce(wsId);
    const copy = (await appsIn()).find((w) => w.folder?.dir === "copy")!;
    expect(copy.id).not.toBe(hello.id);

    // Removed: the app stays, missing.
    await edit((f) => {
      for (const p of Object.keys(f)) if (p.startsWith("second/")) delete f[p];
    });
    await sync.syncWorkspaceOnce(wsId);
    expect((await store.getWorkflow(second.id))!.folder).toMatchObject({ missing: true });
  });

  it("leaves the folder of an app deleted in the extension alone", async () => {
    const copy = (await appsIn()).find((w) => w.folder?.dir === "copy")!;
    await store.deleteWorkflow(copy.id);
    await sync.syncWorkspaceOnce(wsId);
    await sync.syncWorkspaceOnce(wsId);
    expect((await appsIn()).find((w) => w.folder?.dir === "copy")).toBeUndefined();
    expect((await files())["copy/app.json"]).toBeDefined();
  });

  it("saves an app to the workspace as a new folder", async () => {
    const wf = await store.saveWorkflow(model.emptyWorkflow("Made here"));
    const where = await sync.saveToWorkspace(wf.id, wsId);
    expect(where).toBe("ws/made-here");
    expect((await files())["made-here/app.json"].text).toContain('"Made here"');
    expect((await store.getWorkflow(wf.id))!.folder).toEqual({ workspace: wsId, dir: "made-here" });
  });

  it("unlinks: apps stay, no longer linked", async () => {
    await sync.unlinkWorkspace(wsId);
    expect((await store.listWorkflows()).some((w) => w.folder)).toBe(false);
    expect(await store.workspaces.all()).toEqual([]);
  });

  it("links a folder with the user's apps saved into it, skipping one already there", async () => {
    const mine = await store.listWorkflows();
    const made = mine.find((w) => w.name === "Made here")!;
    // ws2 already holds "Made here" (by its id): the scan relinks it, nothing is written twice.
    await area.set({
      testFolderFake: {
        ...((await area.get("testFolderFake")).testFolderFake as object),
        ws2: { files: { "made-here/app.json": { text: JSON.stringify({ format: "agent-browser-toolkit/app-folder", version: 1, id: made.id, name: "Made here", edges: [] }), t: ++t } } },
      },
      testFolderPick: "ws2",
    });
    const picked = await sync.pickWorkspace();
    if (!picked || "already" in picked) throw new Error("not picked");
    const ws = await sync.linkWorkspace(picked.root, { exportApps: true });
    expect(ws.exported).toBe(mine.length - 1);
    await sync.syncWorkspaceOnce(ws.id);
    const f = await files("ws2");
    const dirs = new Set(Object.keys(f).filter((p) => p.endsWith("/app.json")).map((p) => p.split("/")[0]));
    expect(dirs.size).toBe(mine.length);
    expect([...dirs].some((d) => d.startsWith("made-here-"))).toBe(false);
    const linked = (await store.listWorkflows()).filter((w) => w.folder?.workspace === ws.id && !w.folder.missing);
    expect(linked.map((w) => w.id).sort()).toEqual(mine.map((w) => w.id).sort());
    // No starter app when apps were saved.
    expect((await store.listWorkflows()).length).toBe(mine.length);
  });

  it("never copies an app whose sync record was lost, and marks leftover copies missing", async () => {
    const [ws] = await store.workspaces.all();
    const before = await store.listWorkflows();
    const made = before.find((w) => w.name === "Made here")!;
    // A pass that stopped half-way: the app is linked to its folder, but its record is gone.
    await store.folders.delete(made.id);
    // And a copy such a pass used to leave behind, pointing at the same folder.
    const stale = await store.saveWorkflow({ ...structuredClone(made), id: "wf_stalecopy1", folder: { workspace: ws.id, dir: "made-here" } });
    const db = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open("local-llm-workflows"); r.onsuccess = () => res(r.result); });
    await new Promise((res) => { const tx = db.transaction("workflows", "readwrite"); tx.objectStore("workflows").put({ ...stale, updatedAt: Date.now() - 60_000 }); tx.oncomplete = res; });
    db.close();
    await edit((f) => put(f, "made-here/blocks/notes.txt", "x"), "ws2");
    await sync.syncWorkspaceOnce(ws.id);
    await sync.syncWorkspaceOnce(ws.id);
    const after = await store.listWorkflows();
    expect(after.length).toBe(before.length + 1);
    expect((await store.getWorkflow(made.id))!.folder).toEqual({ workspace: ws.id, dir: "made-here" });
    expect(await store.folders.get(made.id)).toBeTruthy();
    expect((await store.getWorkflow("wf_stalecopy1"))!.folder).toEqual({ workspace: ws.id, dir: "made-here", missing: true });
    expect(JSON.parse((await files("ws2"))["made-here/app.json"].text!).id).toBe(made.id);
  });
});
