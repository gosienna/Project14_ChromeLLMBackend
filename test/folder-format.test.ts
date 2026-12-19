import { describe, expect, it } from "vitest";
import { exportWorkflow } from "../src/ui/workflow/portable";
import { addBlock, addEdge, defineVar, emptyWorkflow, GLOBAL, upsertFileMeta, writeComponent, type Workflow } from "../src/ui/workflow/model";
import { APP_JSON, appJsonId, exampleApp, fromFolder, kindFor, slugify, toFolder, withAppJsonId, type FolderIn, type FolderOut } from "../src/ui/workflow/folder-format";

function sample(): Workflow {
  const wf = emptyWorkflow("Counter");
  wf.description = "Counts things";
  writeComponent(wf, GLOBAL, "util.js", "script", "export const x = 1;");
  writeComponent(wf, GLOBAL, "notes.json", "text", "not json at all");
  defineVar(wf, GLOBAL, "total", { kind: "persistent", initial: 0, io: "output", type: "number" });
  const a = addBlock(wf, { title: "Ask user" });
  writeComponent(wf, a.id, "index.html", "html", "<p>hi</p><script src=app.js></script>");
  writeComponent(wf, a.id, "app.js", "script", "api.done(1)");
  writeComponent(wf, a.id, "data.json", "dataset", "[1,2]");
  defineVar(wf, a.id, "name", { initial: "x", io: "input", type: "text" });
  const b = addBlock(wf, { title: "Summarize", mode: "live" });
  writeComponent(wf, b.id, "main.js", "script", "return api.input");
  b.page = { matches: ["https://example.com/*"], enabled: true };
  b.location = "page";
  addEdge(wf, a.id, b.id, true);
  upsertFileMeta(wf, a.id, "logo.png", "image/png", 10);
  wf.app = { icon: "🔢", mainBlock: a.id };
  wf.untrusted = true;
  wf.autoRun = true;
  wf.folder = { workspace: "ws_1", dir: "counter" };
  a.lastRun = { status: "ok", startedAt: 1, ms: 1, logs: ["x"] };
  return wf;
}

/** What toFolder wrote, as fromFolder reads it: texts, and binaries (unchanged). */
function asInput(out: FolderOut): FolderIn {
  const texts = new Map<string, string>();
  const binaries = new Map<string, { size: number; mime: string; changed?: boolean }>();
  for (const [p, e] of out.entries) {
    if ("text" in e) texts.set(p, e.text);
    else binaries.set(p, { size: e.file.size, mime: e.file.mime, changed: false });
  }
  return { texts, binaries };
}

describe("app folder format", () => {
  it("lays out the app as files", () => {
    const wf = sample();
    const out = toFolder(wf);
    expect([...out.entries.keys()].sort()).toEqual([
      "README.md",
      "app.json",
      "blocks/ask-user/app.js",
      "blocks/ask-user/block.json",
      "blocks/ask-user/data.json",
      "blocks/ask-user/files/logo.png",
      "blocks/ask-user/index.html",
      "blocks/summarize/block.json",
      "blocks/summarize/main.js",
      "globals/notes.json",
      "globals/util.js",
    ]);
    const app = JSON.parse((out.entries.get(APP_JSON) as { text: string }).text);
    expect(app.id).toBe(wf.id);
    expect(app.edges).toEqual([{ from: "ask-user", to: "summarize" }]);
    expect(app.app).toEqual({ icon: "🔢", mainBlock: "ask-user" });
    expect(app.kinds).toEqual({ "notes.json": "text" });
  });

  it("never writes local-only state", () => {
    const text = [...toFolder(sample()).entries.values()].map((e) => ("text" in e ? e.text : "")).join("\n");
    for (const s of ["untrusted", "autoRun", "enabled", "lastRun", "ws_1", "\"view\""]) expect(text).not.toContain(s);
  });

  it("round-trips through the folder with the same ids", () => {
    const wf = sample();
    const out = toFolder(wf);
    const r = fromFolder(asInput(out), wf, out.slugs);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(exportWorkflow(r.workflow).workflow).toEqual(exportWorkflow(wf).workflow);
    expect(r.workflow.blocks.map((b) => b.id)).toEqual(wf.blocks.map((b) => b.id));
    expect(r.workflow.blocks[0].components).toEqual(wf.blocks[0].components);
    expect(r.workflow.globals).toEqual(wf.globals);
    expect(r.workflow.vars).toEqual(wf.vars);
    expect(r.workflow.blocks[0].files).toEqual(wf.blocks[0].files);
    expect(r.blobs).toEqual([]);
    // Local-only state comes from what is stored.
    expect(r.workflow.untrusted).toBe(true);
    expect(r.workflow.autoRun).toBe(true);
    expect(r.workflow.folder).toEqual(wf.folder);
    expect(r.workflow.blocks[1].page?.enabled).toBe(true);
    expect(r.workflow.blocks[0].lastRun).toEqual(wf.blocks[0].lastRun);
  });

  it("reads edits from disk, keeping ids", () => {
    const wf = sample();
    const out = toFolder(wf);
    const input = asInput(out);
    input.texts.set("blocks/ask-user/app.js", "api.done(2)");
    input.texts.set("blocks/new-one/main.js", "return 3");
    input.texts.delete("globals/util.js");
    const bj = JSON.parse(input.texts.get("blocks/summarize/block.json")!);
    bj.page.matches = ["https://other.example/*"];
    input.texts.set("blocks/summarize/block.json", JSON.stringify(bj));
    const r = fromFolder(input, wf, out.slugs);
    if (!r.ok) throw new Error(r.errors.join("; "));
    const ask = r.workflow.blocks.find((b) => b.id === wf.blocks[0].id)!;
    const app = ask.components.find((c) => c.name === "app.js")!;
    expect(app.content).toBe("api.done(2)");
    expect(app.id).toBe(wf.blocks[0].components.find((c) => c.name === "app.js")!.id);
    const added = r.workflow.blocks.find((b) => b.title === "new-one")!;
    expect(added.components[0].kind).toBe("script");
    expect(r.slugs[added.id]).toBe("new-one");
    expect(r.workflow.globals.map((c) => c.name)).toEqual(["notes.json"]);
    // New patterns switch the page block off.
    expect(r.workflow.blocks.find((b) => b.id === wf.blocks[1].id)!.page?.enabled).toBeUndefined();
  });

  it("never reads a page block's switch from disk", () => {
    const wf = sample();
    delete wf.blocks[1].page!.enabled;
    const out = toFolder(wf);
    const input = asInput(out);
    const bj = JSON.parse(input.texts.get("blocks/summarize/block.json")!);
    bj.page.enabled = true;
    input.texts.set("blocks/summarize/block.json", JSON.stringify(bj));
    const r = fromFolder(input, wf, out.slugs);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.workflow.blocks[1].page?.enabled).toBeUndefined();
    expect(r.warnings.join()).toContain("page.enabled is ignored");
  });

  it("refuses bad input as a whole, naming the file", () => {
    const wf = sample();
    const out = toFolder(wf);
    const bad = asInput(out);
    bad.texts.set("blocks/ask-user/data.json", "{ not json");
    const r = fromFolder(bad, wf, out.slugs);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain("blocks/ask-user/data.json");

    const broken = asInput(out);
    broken.texts.set(APP_JSON, "{");
    const r2 = fromFolder(broken, wf, out.slugs);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors[0]).toContain("app.json");

    const loop = asInput(out);
    const app = JSON.parse(loop.texts.get(APP_JSON)!);
    app.edges.push({ from: "summarize", to: "ask-user" });
    loop.texts.set(APP_JSON, JSON.stringify(app));
    expect(fromFolder(loop, wf, out.slugs).ok).toBe(false);
  });

  it("marks binary files that changed and skips binaries outside files/", () => {
    const wf = sample();
    const out = toFolder(wf);
    const input = asInput(out);
    input.binaries.set("blocks/ask-user/files/logo.png", { size: 20, mime: "image/png", changed: true });
    input.binaries.set("globals/files/a.pdf", { size: 5, mime: "application/pdf" });
    input.texts.set("blocks/ask-user/photo.png", "");
    const r = fromFolder(input, wf, out.slugs);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.blobs.map((b) => b.path).sort()).toEqual(["blocks/ask-user/files/logo.png", "globals/files/a.pdf"]);
    expect(r.workflow.blocks[0].files![0].id).toBe(wf.blocks[0].files![0].id);
    expect(r.warnings.join()).toContain("binary files go in");
  });

  it("reads a new folder as a new app", () => {
    const ex = exampleApp();
    const out = toFolder(ex);
    const r = fromFolder(asInput(out));
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.declaredId).toBe(ex.id);
    expect(r.workflow.untrusted).toBeUndefined();
    expect(r.workflow.blocks[0].components.map((c) => c.name)).toEqual(["app.js", "index.html", "style.css"]);
    expect(r.workflow.app?.mainBlock).toBe(r.workflow.blocks[0].id);
  });

  it("reads the app AGENTS.md's quick start describes", () => {
    const r = fromFolder({
      texts: new Map([
        ["app.json", '{ "format": "agent-browser-toolkit/app-folder", "version": 1, "name": "My app", "description": "What it does, in one sentence.", "edges": [] }'],
        ["blocks/main/block.json", '{ "title": "Main", "instruction": "What this block does" }'],
        ["blocks/main/main.js", "return 1;"],
        ["blocks/main/main.test.js", 'test("x", async (t) => {});'],
      ]),
      binaries: new Map(),
    });
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.workflow.name).toBe("My app");
    expect(r.workflow.blocks[0].components.map((c) => [c.name, c.kind])).toEqual([["main.js", "script"], ["main.test.js", "script"]]);
  });

  it("helpers", () => {
    expect(kindFor("a.js")).toBe("script");
    expect(kindFor("README")).toBe("text");
    expect(slugify("Hello, World!")).toBe("hello-world");
    const text = withAppJsonId('{"format":"f","version":1,"id":"wf_old","name":"x"}', "wf_new");
    expect(appJsonId(text)).toBe("wf_new");
    expect(appJsonId("{")).toBeUndefined();
  });
});
