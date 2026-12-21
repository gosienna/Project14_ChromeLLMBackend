import "fake-indexeddb/auto";
import { beforeAll, describe, expect, it } from "vitest";
import { fakeArea } from "./fake-storage";
import type { Workflow } from "../src/ui/workflow/model";

// Apps with binary files through the Drive library, on the fake Drive of test builds.
const g = globalThis as unknown as Record<string, unknown>;
g.__TEST__ = true;
g.__DRIVE_HOSTS__ = "[]";
const area = fakeArea();
g.chrome = { storage: { local: area, onChanged: { addListener() {}, removeListener() {} } } };

let lib: typeof import("../src/ui/drive/library");
let client: typeof import("../src/ui/drive/client");
let store: typeof import("../src/ui/workflow/store");
let model: typeof import("../src/ui/workflow/model");
let data: typeof import("../src/ui/workflow/data-files");
const SCOPES = ["https://www.googleapis.com/auth/drive.file"];
let folder = "";

beforeAll(async () => {
  lib = await import("../src/ui/drive/library");
  client = await import("../src/ui/drive/client");
  store = await import("../src/ui/workflow/store");
  model = await import("../src/ui/workflow/model");
  data = await import("../src/ui/workflow/data-files");
  await client.drive().connect(SCOPES);
  folder = (await client.drive().createFolder("f", "private", SCOPES)).id;
});

const save = (wf: Workflow, scope: string, name: string, bytes: number[]) =>
  data.saveFile(wf, scope, name, new Blob([new Uint8Array(bytes)], { type: "image/webp" }), () => {}, { exact: true });
const read = async (wf: Workflow, scope: string, name: string) => [...new Uint8Array(await (await data.readFile(wf, scope, name)).blob.arrayBuffer())];

/** An app with a block file and a global file, and its upload pulled as someone else's copy. */
async function shared(name: string, include: boolean) {
  const wf = model.emptyWorkflow(name);
  const block = model.addBlock(wf, { title: "Pet" });
  await save(wf, block.id, "sit.webp", [1, 2, 3]);
  await save(wf, "global", "logo.webp", [4]);
  await store.saveWorkflow(wf);
  const up = await lib.upload(wf.id, folder, "private", "new", include);
  if (up.status === "conflict") throw new Error("conflict");
  // Unlink the author's copy, so the pull below is a recipient's.
  await store.saveWorkflow({ ...(await store.getWorkflow(wf.id))!, drive: undefined });
  const pulled = await lib.pull(up.file, { where: "host" });
  if (pulled.status !== "imported") throw new Error(pulled.status);
  return { wf: (await store.getWorkflow(wf.id))!, file: up.file, pulled };
}

describe("apps with files through Drive", () => {
  it("uploads and pulls the files, and an update replaces them and drops the old bytes", async () => {
    const { wf, file, pulled } = await shared("With", true);
    const copy = pulled.workflow;
    expect(pulled.leftOut).toEqual([]);
    expect(await read(copy, copy.blocks[0].id, "sit.webp")).toEqual([1, 2, 3]);
    expect(await lib.editedHere(copy)).toBe(false);
    const oldId = copy.blocks[0].files![0].id;

    await save(wf, wf.blocks[0].id, "sit.webp", [9, 9]);
    const { exportWorkflow } = await import("../src/ui/workflow/portable");
    const bytes = await data.collectFiles(wf, model.allFiles(wf).map((f) => f.file));
    const next = await client.drive().update(file.id, JSON.stringify(exportWorkflow(wf, bytes)), SCOPES);
    const r = await lib.pull(next, { where: "host" });
    expect(r.status).toBe("replaced");
    expect(r.workflow.id).toBe(copy.id);
    expect(await read(r.workflow, r.workflow.blocks[0].id, "sit.webp")).toEqual([9, 9]);
    expect(await store.getFileBlob(copy.id, oldId)).toBeUndefined();
  });

  it("pulls the same version again for a copy an older extension imported without its files", async () => {
    const { pulled, file } = await shared("Upgraded", true);
    const copy = pulled.workflow;
    expect(lib.isCurrent(copy, file)).toBe(true);
    // What 1.1.4 left: the app linked to the file, no files, a fingerprint of its text alone.
    const old: Workflow = { ...copy, files: undefined, blocks: copy.blocks.map((b) => ({ ...b, files: undefined })) };
    old.drive = { ...copy.drive!, localHash: await lib.contentHash(old) };
    await store.saveWorkflow(old);
    const big = { ...file, size: 1_000_000 };
    expect(lib.isCurrent(old, big)).toBe(false);
    const r = await lib.pull(big, { where: "host" });
    expect(r.status).toBe("replaced");
    expect(await read(r.workflow, r.workflow.blocks[0].id, "sit.webp")).toEqual([1, 2, 3]);
    expect((await lib.pull(big, { where: "host" })).status).toBe("up-to-date");
    // An app that never had files stays up to date.
    const { exportWorkflow } = await import("../src/ui/workflow/portable");
    expect(lib.isCurrent(old, { md5: file.md5, size: JSON.stringify(exportWorkflow(old), null, 2).length })).toBe(true);
  });

  it("names left-out files, keeps local ones on an update without files", async () => {
    const { wf, file, pulled } = await shared("Without", false);
    const copy = pulled.workflow;
    expect(pulled.leftOut).toEqual(["logo.webp", "sit.webp"]);
    await save(copy, copy.blocks[0].id, "sit.webp", [7]);
    await store.saveWorkflow(copy);
    // A file added here is a local edit: an update asks first.
    expect(await lib.editedHere(copy)).toBe(true);
    const { exportWorkflow } = await import("../src/ui/workflow/portable");
    const next = await client.drive().update(file.id, JSON.stringify(exportWorkflow({ ...wf, description: "v2" })), SCOPES);
    expect((await lib.pull(next, { where: "host" })).status).toBe("conflict");
    const r = await lib.pull(next, { where: "host" }, "replace");
    if (r.status !== "replaced") throw new Error(r.status);
    expect(await read(r.workflow, r.workflow.blocks[0].id, "sit.webp")).toEqual([7]);
    expect(r.leftOut).toEqual(["logo.webp"]);
  });
});
