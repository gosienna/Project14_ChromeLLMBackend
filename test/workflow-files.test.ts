import { describe, expect, it } from "vitest";
import type { ToolContext } from "../src/ui/tools/builtin";
import { WORKFLOW_TOOLS, type WorkflowHost } from "../src/ui/tools/workflow";
import { base64Bytes, bytesToBase64, fileNameFor, guessMime, sniffImageMime, toBlob } from "../src/ui/workflow/data-files";
import {
  addBlock,
  allFiles,
  emptyWorkflow,
  GLOBAL,
  LIMITS,
  moveFile,
  removeFileMeta,
  removeBlock,
  renameFile,
  resolveFile,
  totalFileBytes,
  upsertFileMeta,
  visibleFiles,
  type Scope,
} from "../src/ui/workflow/model";
import { exportWorkflow, importWorkflow } from "../src/ui/workflow/portable";
import { imageInput, llmInput } from "../src/ui/workflow/runtime";

describe("workflow files: model", () => {
  it("resolves private first, then global, and lists visible files", () => {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    upsertFileMeta(wf, GLOBAL, "logo.png", "image/png", 10);
    upsertFileMeta(wf, GLOBAL, "shared.pdf", "application/pdf", 20);
    upsertFileMeta(wf, block.id, "logo.png", "image/png", 30);
    expect(resolveFile(wf, block.id, "logo.png")).toMatchObject({ scope: block.id, file: { size: 30 } });
    expect(resolveFile(wf, GLOBAL, "logo.png")).toMatchObject({ scope: GLOBAL, file: { size: 10 } });
    expect(visibleFiles(wf, block.id).map((v) => [v.file.name, v.scope])).toEqual([["logo.png", block.id], ["shared.pdf", GLOBAL]]);
    expect(totalFileBytes(wf)).toBe(60);
  });

  it("keeps the id when a file is replaced, and enforces the limits", () => {
    const wf = emptyWorkflow();
    const a = upsertFileMeta(wf, GLOBAL, "a.bin", "application/octet-stream", 5);
    const b = upsertFileMeta(wf, GLOBAL, "a.bin", "image/png", 7);
    expect(b.id).toBe(a.id);
    expect(wf.files).toHaveLength(1);
    expect(() => upsertFileMeta(wf, GLOBAL, "big.bin", "x/y", LIMITS.fileBytes + 1)).toThrow(/at most/);
    expect(() => upsertFileMeta(wf, GLOBAL, "1bad", "x/y", 1)).toThrow(/Names/);
    expect(wf.files).toHaveLength(1);
  });

  it("renames, moves and removes", () => {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    upsertFileMeta(wf, block.id, "shot.png", "image/png", 3);
    renameFile(wf, block.id, "shot.png", "page.png");
    moveFile(wf, block.id, GLOBAL, "page.png");
    expect(resolveFile(wf, block.id, "page.png")?.scope).toBe(GLOBAL);
    const removed = removeFileMeta(wf, GLOBAL, "page.png");
    expect(removed.name).toBe("page.png");
    expect(allFiles(wf)).toEqual([]);
  });

  it("drops a removed block's files from allFiles", () => {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    upsertFileMeta(wf, block.id, "x.png", "image/png", 1);
    removeBlock(wf, block.id);
    expect(allFiles(wf)).toEqual([]);
  });
});

describe("workflow files: data", () => {
  it("guesses types and names files", () => {
    expect(guessMime("a.PNG")).toBe("image/png");
    expect(guessMime("song.mp3")).toBe("audio/mpeg");
    expect(guessMime("doc.pdf", "")).toBe("application/pdf");
    expect(guessMime("x", "image/webp")).toBe("image/webp");
    expect(guessMime("noext")).toBe("application/octet-stream");
    expect(fileNameFor("My Photo (1).jpg")).toBe("My_Photo__1_.jpg");
    expect(fileNameFor("2024 report.pdf")).toBe("_2024_report.pdf");
    expect(fileNameFor(`${"a".repeat(80)}.png`)).toHaveLength(64);
    expect(fileNameFor(`${"a".repeat(80)}.png`).endsWith(".png")).toBe(true);
  });

  it("makes Blobs from data: URLs, base64, bytes and Blobs", async () => {
    const png = toBlob("data:image/png;base64,AQID");
    expect(png.type).toBe("image/png");
    expect([...new Uint8Array(await png.arrayBuffer())]).toEqual([1, 2, 3]);
    const text = toBlob("data:text/plain,hi%20there");
    expect(await text.text()).toBe("hi there");
    expect((await toBlob("AQID", "application/octet-stream").arrayBuffer()).byteLength).toBe(3);
    expect(toBlob(new Uint8Array([1, 2]), "x/y").size).toBe(2);
    expect(toBlob(new Blob(["abc"], { type: "a/b" }), "c/d").type).toBe("c/d");
    expect(() => toBlob("not base64!")).toThrow(/base64/);
    expect(() => toBlob(42)).toThrow(/Blob/);
    expect([...base64Bytes("AQ-_")]).toEqual([1, 15, 191]);
  });

  it("leaves files out of exports but names them in the summary", () => {
    const wf = emptyWorkflow("Pics");
    const block = addBlock(wf, { title: "Shoot" });
    upsertFileMeta(wf, GLOBAL, "logo.png", "image/png", 10);
    upsertFileMeta(wf, block.id, "shot.png", "image/png", 20);
    const file = exportWorkflow(wf);
    expect(JSON.stringify(file.workflow)).not.toContain("shot.png");
    expect(file.summary).toContain("**Global files (not included in this file):** `logo.png` (image/png, 10 bytes)");
    expect(file.summary).toContain("Files (not included in this file): `shot.png`");
    const back = importWorkflow(JSON.stringify(file));
    expect(allFiles(back)).toEqual([]);
  });
});

describe("workflow files: tools", () => {
  function setup() {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    const scope = { current: block.id as Scope };
    const deleted: string[] = [];
    const host: WorkflowHost = {
      get: () => wf,
      scope: () => scope.current,
      commit: () => {},
      runBlock: async () => ({ status: "ok", startedAt: 0, ms: 1, logs: [] }),
      openTab: async (_id, url) => ({ tabId: 1, url }),
      previewBlock: async () => "ok",
      stopBlock: () => {},
      backends: async () => [],
      fileBlob: async () => undefined,
      deleteFile: async (s, name) => {
        const found = resolveFile(wf, s, name)!;
        removeFileMeta(wf, found.scope, name);
        deleted.push(name);
      },
    };
    const ctx = { webSearch: async () => null, registry: {} as ToolContext["registry"], workflow: host } as ToolContext;
    const run = (name: string, args: Record<string, unknown> = {}) => WORKFLOW_TOOLS.find((t) => t.name === name)!.run(args, ctx);
    return { wf, block, scope, run, deleted };
  }

  it("lists, describes and deletes files; delete asks first", async () => {
    const { wf, block, run, deleted } = setup();
    upsertFileMeta(wf, GLOBAL, "logo.png", "image/png", 10);
    upsertFileMeta(wf, block.id, "report.pdf", "application/pdf", 99);
    expect(await run("file_list")).toEqual([
      { name: "report.pdf", mime: "application/pdf", bytes: 99, scope: "private" },
      { name: "logo.png", mime: "image/png", bytes: 10, scope: "global" },
    ]);
    expect(await run("file_info", { name: "logo.png" })).toMatchObject({ name: "logo.png", mime: "image/png", bytes: 10, scope: "global" });
    await expect(run("file_info", { name: "nope.png" })).rejects.toThrow(/No file/);
    expect(WORKFLOW_TOOLS.find((t) => t.name === "file_delete")!.confirm).toBe(true);
    expect(await run("file_delete", { name: "report.pdf" })).toMatchObject({ ok: true, name: "report.pdf" });
    expect(deleted).toEqual(["report.pdf"]);
    const summary = (await run("workflow_get")) as { globalFiles: unknown[]; blocks: Array<{ files: unknown[] }> };
    expect(summary.globalFiles).toEqual([{ name: "logo.png", mime: "image/png", bytes: 10 }]);
    expect(summary.blocks[0].files).toEqual([]);
  });
});

describe("api.llm images", () => {
  const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

  it("collects image references on the prompt and on user messages", () => {
    expect(llmInput({ prompt: "what", images: ["a.png"] })).toEqual({ history: [], last: { role: "user", content: "what" }, imageRefs: { 0: ["a.png"] } });
    const r = llmInput({ system: "s", messages: [{ role: "user", content: "x", images: ["b.png"] }, { role: "assistant", content: "y" }], prompt: "z", images: ["c.png"] });
    expect(r.imageRefs).toEqual({ 1: ["b.png"], 3: ["c.png"] });
    expect(llmInput({ prompt: "no images", images: [] }).imageRefs).toBeUndefined();
    expect(() => llmInput({ prompt: "x", images: "a.png" })).toThrow(/list/);
    expect(() => llmInput({ prompt: "x", images: Array(9).fill("a.png") })).toThrow(/At most 8/);
    expect(() => llmInput({ messages: [{ role: "assistant", content: "x", images: ["a.png"] }, { role: "user", content: "y" }] })).toThrow(/Only user/);
  });

  it("turns names, data: URLs, Blobs and bytes into base64 images", async () => {
    const read = async (name: string) => {
      if (name !== "dot.png") throw new Error(`No file "${name}"`);
      return new Blob([PNG], { type: "image/png" });
    };
    const b64 = bytesToBase64(PNG);
    expect(await imageInput("dot.png", read)).toEqual({ mimeType: "image/png", data: b64 });
    expect(await imageInput(`data:image/png;base64,${b64}`, read)).toEqual({ mimeType: "image/png", data: b64 });
    expect(await imageInput(PNG, read)).toEqual({ mimeType: "image/png", data: b64 });
    expect(await imageInput(new Blob([PNG]), read)).toEqual({ mimeType: "image/png", data: b64 });
    expect(await imageInput({ mimeType: "image/png", data: b64 }, read)).toEqual({ mimeType: "image/png", data: b64 });
    await expect(imageInput("missing.png", read)).rejects.toThrow(/No file/);
    await expect(imageInput(new Blob(["<svg/>"], { type: "image/svg+xml" }), read)).rejects.toThrow(/not a PNG, JPEG, WebP or GIF image \(it is image\/svg\+xml\)/);
    expect(sniffImageMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(Uint8Array.from([1, 2, 3]))).toBeNull();
  });
});
