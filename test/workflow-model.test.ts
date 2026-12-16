import { describe, expect, it } from "vitest";
import {
  addEdge,
  addBlock,
  autoRuns,
  defineVar,
  deleteComponent,
  emptyWorkflow,
  GLOBAL,
  insertImportedBlocks,
  blockEntry,
  blockMode,
  blockUi,
  blockLocation,
  clampUiSize,
  DEFAULT_UI_SIZE,
  hasUi,
  migrate,
  migrateAppCode,
  typeError,
  LIMITS,
  moveComponent,
  removeBlock,
  renameComponent,
  resolveBackend,
  resolveComponent,
  runOrder,
  sequenceNumbers,
  scopeChain,
  setVar,
  visibleComponents,
  writeComponent,
} from "../src/ui/workflow/model";
import { backendsUsed, exportBlock, exportWorkflow, importBlock, importWorkflow, blockFileName, summarize, toolsUsed } from "../src/ui/workflow/portable";

function sample() {
  const wf = emptyWorkflow("News digest");
  const a = addBlock(wf, { title: "Log in", instruction: "Open site A and log in" });
  const b = addBlock(wf, { title: "Extract", instruction: "Get the latest news from B" });
  writeComponent(wf, GLOBAL, "style.css", "css", "body{color:red}");
  writeComponent(wf, GLOBAL, "config", "dataset", '{"site":"https://a.example"}');
  writeComponent(wf, a.id, "main.js", "script", 'await api.tool("navigate", { url: "https://a.example" }); return 1;');
  writeComponent(wf, b.id, "main.js", "script", 'return await api.llm("summarize " + api.input);');
  writeComponent(wf, b.id, "config", "dataset", '{"site":"https://b.example"}');
  b.backend = "anthropic";
  return { wf, a, b };
}

describe("workflow model", () => {
  it("chains new blocks and orders them", () => {
    const { wf, a, b } = sample();
    expect(wf.edges).toEqual([{ from: a.id, to: b.id }]);
    expect(runOrder(wf).map((s) => s.id)).toEqual([a.id, b.id]);
  });

  it("resolves private components before global ones", () => {
    const { wf, a, b } = sample();
    expect(resolveComponent(wf, b.id, "config")?.scope).toBe(b.id);
    expect(resolveComponent(wf, a.id, "config")?.scope).toBe(GLOBAL);
    expect(resolveComponent(wf, a.id, "style.css")?.component.kind).toBe("css");
    expect(resolveComponent(wf, GLOBAL, "main.js")).toBeUndefined();
    expect(visibleComponents(wf, b.id).map((v) => v.component.name).sort()).toEqual(["config", "main.js", "style.css"]);
    expect(scopeChain(wf, b.id)).toEqual([b.id, GLOBAL]);
  });

  it("walks parents in the scope chain (reserved for sub-blocks)", () => {
    const { wf, a, b } = sample();
    b.parentId = a.id;
    expect(scopeChain(wf, b.id)).toEqual([b.id, a.id, GLOBAL]);
    a.backend = "openai";
    b.backend = undefined;
    expect(resolveBackend(wf, b.id, "local")).toBe("openai");
  });

  it("inherits backends: block, then workflow default, then fallback", () => {
    const { wf, a, b } = sample();
    expect(resolveBackend(wf, b.id, "local")).toBe("anthropic");
    expect(resolveBackend(wf, a.id, "local")).toBe("local");
    wf.defaultBackend = "gemini";
    expect(resolveBackend(wf, a.id, "local")).toBe("gemini");
  });

  it("validates names and datasets", () => {
    const { wf } = sample();
    expect(() => writeComponent(wf, GLOBAL, "bad name", "text", "")).toThrow(/Names/);
    expect(() => writeComponent(wf, GLOBAL, "d", "dataset", "{nope")).toThrow(/JSON/);
    expect(() => writeComponent(wf, GLOBAL, "big", "text", "x".repeat(1_000_001))).toThrow(/1 MB/);
    expect(() => writeComponent(wf, GLOBAL, "x", "exe" as never, "")).toThrow(/Kind/);
  });

  it("replaces, renames, moves and deletes components", () => {
    const { wf, a } = sample();
    writeComponent(wf, a.id, "main.js", "script", "return 2;");
    expect(wf.blocks[0].components).toHaveLength(1);
    expect(blockEntry(a)).toEqual({ kind: "script", name: "main.js" });
    renameComponent(wf, a.id, "main.js", "run.js");
    expect(blockEntry(a)).toBeNull();
    moveComponent(wf, a.id, GLOBAL, "run.js");
    expect(resolveComponent(wf, a.id, "run.js")?.scope).toBe(GLOBAL);
    expect(() => moveComponent(wf, GLOBAL, a.id, "config")).not.toThrow();
    deleteComponent(wf, GLOBAL, "run.js");
    expect(() => deleteComponent(wf, GLOBAL, "run.js")).toThrow(/No component/);
  });

  it("refuses loops and reconnects around removed blocks", () => {
    const { wf, a, b } = sample();
    const c = addBlock(wf, { title: "Show" });
    expect(() => addEdge(wf, c.id, a.id)).toThrow(/loop/);
    expect(() => addEdge(wf, a.id, a.id)).toThrow();
    removeBlock(wf, b.id);
    expect(wf.edges).toEqual([{ from: a.id, to: c.id }]);
    expect(runOrder(wf).map((s) => s.title)).toEqual(["Log in", "Show"]);
  });

  it("numbers only blocks that run in sequence, per chain", () => {
    const wf = emptyWorkflow();
    const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((title) => addBlock(wf, { title }));
    wf.edges = [{ from: b.id, to: a.id }, { from: d.id, to: e.id }];
    const n = sequenceNumbers(wf);
    expect([a, b, c, d, e].map((x) => n.get(x.id))).toEqual([2, 1, undefined, 1, 2]);
    wf.edges = [];
    expect(sequenceNumbers(wf).size).toBe(0);
    wf.edges = [{ from: a.id, to: b.id }, { from: b.id, to: a.id }];
    expect(sequenceNumbers(wf).size).toBe(0);
  });

  it("keeps list order for unconnected blocks", () => {
    const wf = emptyWorkflow();
    const x = addBlock(wf, { title: "x" });
    wf.edges = [];
    const y = addBlock(wf, { title: "y" });
    wf.edges = [];
    expect(runOrder(wf).map((s) => s.id)).toEqual([x.id, y.id]);
    wf.edges = [{ from: y.id, to: x.id }];
    expect(runOrder(wf).map((s) => s.id)).toEqual([y.id, x.id]);
    wf.edges.push({ from: x.id, to: y.id });
    expect(() => runOrder(wf)).toThrow(/loop/);
  });
});

describe("workflow file", () => {
  it("never exports or imports auto-run, and it needs allowed scripts", () => {
    const { wf } = sample();
    wf.autoRun = true;
    expect(autoRuns(wf)).toBe(true);
    const file = exportWorkflow(wf);
    expect(JSON.stringify(file)).not.toContain("autoRun");
    const back = importWorkflow(JSON.stringify(file));
    expect(back.autoRun).toBeUndefined();
    expect(() => importWorkflow(JSON.stringify({ ...file, workflow: { ...file.workflow, autoRun: true } }))).toThrow();
    back.autoRun = true;
    expect(autoRuns(back)).toBe(false);
    delete back.untrusted;
    expect(autoRuns(back)).toBe(true);
  });

  it("round-trips without ids, runs or trust", () => {
    const { wf, a } = sample();
    a.lastRun = { status: "ok", startedAt: 1, ms: 2, logs: ["secret log"], output: 1 };
    a.startUrl = "https://a.example/login";
    const file = exportWorkflow(wf);
    const text = JSON.stringify(file);
    expect(text).not.toContain("secret log");
    expect(text).not.toContain(wf.id);
    expect(file.requires).toEqual({ backends: ["anthropic"], tools: ["navigate", "open_tab"] });
    const back = importWorkflow(text);
    expect(back.untrusted).toBe(true);
    expect(back.id).not.toBe(wf.id);
    expect(back.blocks.map((s) => s.title)).toEqual(["Log in", "Extract"]);
    expect(back.blocks[0].id).not.toBe(a.id);
    expect(back.edges).toEqual([{ from: back.blocks[0].id, to: back.blocks[1].id }]);
    expect(back.blocks[0].startUrl).toBe("https://a.example/login");
    expect(back.blocks[1].backend).toBe("anthropic");
    expect(back.globals.map((c) => c.name)).toEqual(["style.css", "config"]);
    expect(back.blocks[0].lastRun).toBeUndefined();
  });

  it("summarizes blocks, components and requirements", () => {
    const { wf } = sample();
    const md = summarize(wf);
    expect(md).toContain("# News digest");
    expect(md).toContain("### 1. Log in");
    expect(md).toContain("### 2. Extract");
    expect(md).toContain("LLM backend: anthropic");
    expect(md).toContain("Tools: navigate");
    expect(toolsUsed(wf)).toEqual(["navigate"]);
    expect(backendsUsed(wf)).toEqual(["anthropic"]);
  });

  it("rejects files that are not strict", () => {
    const { wf } = sample();
    const good = exportWorkflow(wf);
    const bad = (mutate: (f: Record<string, any>) => void) => {
      const f = structuredClone(good) as Record<string, any>;
      mutate(f);
      return () => importWorkflow(JSON.stringify(f));
    };
    expect(() => importWorkflow("not json")).toThrow(/JSON/);
    expect(bad((f) => (f.format = "other"))).toThrow(/not a workflow/);
    expect(bad((f) => (f.version = 3))).toThrow(/version/);
    expect(bad((f) => (f.apiKey = "sk-1"))).toThrow(/Unknown field/);
    expect(bad((f) => (f.workflow.blocks[0].lastRun = {}))).toThrow(/Unknown field/);
    expect(bad((f) => (f.workflow.blocks[0].components[0].kind = "exe"))).toThrow(/kind/);
    expect(bad((f) => (f.workflow.blocks[0].startUrl = "javascript:alert(1)"))).toThrow(/http/);
    expect(bad((f) => (f.workflow.blocks[0].entry = "main.js"))).toThrow(/Unknown field/);
    expect(bad((f) => (f.workflow.blocks[0].mode = "forever"))).toThrow(/mode/);
    expect(bad((f) => (f.workflow.blocks[0].location = "moon" as never))).toThrow(/canvas, panel, tab or page/);
    expect(bad((f) => (f.workflow.edges = [{ from: "x", to: "y" }]))).toThrow(/isn't in the file/);
    expect(bad((f) => f.workflow.edges.push({ from: f.workflow.blocks[1].id, to: f.workflow.blocks[0].id }))).toThrow(/loop/);
    expect(bad((f) => (f.workflow.globals[1].content = "{bad"))).toThrow(/JSON/);
  });
});

describe("block file", () => {
  it("round-trips one block with the workflow's globals, without values, files or ids", () => {
    const { wf, a, b } = sample();
    b.startUrl = "https://b.example/news";
    b.closeTabsAfter = true;
    b.files = [{ id: "f_1", name: "logo.png", mime: "image/png", size: 10, updatedAt: 1 }];
    defineVar(wf, b.id, "count", { kind: "persistent", initial: 0, description: "runs" });
    setVar(wf, b.id, "count", 5);
    defineVar(wf, GLOBAL, "site", { initial: "x" });
    const file = exportBlock(wf, b.id);
    expect(file.format).toBe("agent-browser-toolkit/workflow-block");
    expect(file.requires.backends).toEqual(["anthropic"]);
    expect(file.summary).toContain("logo.png");
    expect(JSON.stringify(file)).not.toContain('"value"');
    expect(JSON.stringify(file)).not.toContain(a.title);
    expect(blockFileName(b)).toBe("extract.block.json");

    const back = importBlock(JSON.stringify(file));
    expect(back.blocks).toHaveLength(1);
    const [block] = back.blocks;
    expect(block.id).not.toBe(b.id);
    expect(block).toMatchObject({ title: "Extract", backend: "anthropic", startUrl: "https://b.example/news", closeTabsAfter: true });
    expect(block.files).toBeUndefined();
    expect(block.components.map((c) => c.name).sort()).toEqual(["config", "main.js"]);
    expect(block.vars?.[0]).toMatchObject({ name: "count", value: 0, initial: 0, kind: "persistent" });
    expect(back.globals.map((c) => c.name).sort()).toEqual(["config", "style.css"]);
    expect(back.vars.map((v) => v.name)).toEqual(["site"]);
  });

  it("merges globals by name, keeps existing ones and locks the workflow", () => {
    const { wf, b } = sample();
    defineVar(wf, GLOBAL, "site", { initial: "x" });
    const imported = importBlock(JSON.stringify(exportBlock(wf, b.id)));

    const target = emptyWorkflow("Other");
    writeComponent(target, GLOBAL, "style.css", "css", "body{color:blue}");
    const first = addBlock(target, { title: "First" });
    target.autoRun = true;
    expect(autoRuns(target)).toBe(true);

    const r = insertImportedBlocks(target, imported);
    expect(r.addedGlobals).toEqual(["config"]);
    expect(r.skippedGlobals).toEqual(["style.css"]);
    expect(r.addedVars).toEqual(["site"]);
    expect(target.globals.find((c) => c.name === "style.css")?.content).toBe("body{color:blue}");
    expect(target.blocks.map((s) => s.title)).toEqual(["First", "Extract"]);
    expect(r.blocks[0].position).toEqual({ x: first.position.x + 320, y: first.position.y });
    expect(target.edges).toEqual([]);
    expect(target.untrusted).toBe(true);
    expect(autoRuns(target)).toBe(false);
    expect(runOrder(target).length).toBe(2);
  });

  it("is strict and refuses the other format", () => {
    const { wf, b } = sample();
    const file = exportBlock(wf, b.id);
    expect(() => importBlock(JSON.stringify({ ...file, extra: 1 }))).toThrow(/Unknown field/);
    expect(() => importBlock(JSON.stringify({ ...file, block: { ...file.block, lastRun: {} } }))).toThrow(/Unknown field/);
    expect(() => importBlock(JSON.stringify({ ...file, untrusted: false }))).toThrow(/Unknown field/);
    expect(() => importBlock(JSON.stringify({ ...file, version: 3 }))).toThrow(/version/);
    expect(() => importBlock(JSON.stringify(exportWorkflow(wf)))).toThrow(/whole workflow/);
    expect(() => importWorkflow(JSON.stringify(file))).toThrow(/block file/);
  });

  it("enforces the block limit", () => {
    const { wf, b } = sample();
    const imported = importBlock(JSON.stringify(exportBlock(wf, b.id)));
    const full = emptyWorkflow();
    for (let i = 0; i < LIMITS.blocks; i++) full.blocks.push({ ...imported.blocks[0], id: `s_${i}` });
    expect(() => insertImportedBlocks(full, imported)).toThrow(/at most/);
    expect(full.untrusted).toBeUndefined();
  });
});


describe("blocks", () => {
  it("runs its own index.html, else its own main.js, else nothing", () => {
    const wf = emptyWorkflow("w");
    const s = addBlock(wf, { title: "Ask" });
    expect(blockEntry(s)).toBeNull();
    expect(blockMode(s)).toBe("once");
    writeComponent(wf, s.id, "main.js", "script", "return 1;");
    expect(blockEntry(s)).toEqual({ kind: "script", name: "main.js" });
    expect(hasUi(s)).toBe(false);
    expect(blockUi(s)).toBe("card");
    // A global index.html is not the block's UI.
    writeComponent(wf, GLOBAL, "index.html", "html", "<p>global</p>");
    expect(hasUi(s)).toBe(false);
    writeComponent(wf, s.id, "index.html", "html", "<form></form>");
    expect(blockEntry(s)).toEqual({ kind: "html", name: "index.html" });
    expect(blockUi(s)).toBe("custom");
    s.ui = "card";
    expect(blockUi(s)).toBe("card");
    expect(blockMode(addBlock(wf, { title: "Clock", mode: "live" }))).toBe("live");
  });

  it("round-trips mode, ui, location, uiSize and the workflow's blockLocation", () => {
    const wf = emptyWorkflow("w");
    const s = addBlock(wf, { title: "Clock", mode: "live" });
    s.ui = "card";
    s.location = "tab";
    s.uiSize = { width: 400, height: 300 };
    wf.blockLocation = "canvas";
    const back = importWorkflow(JSON.stringify(exportWorkflow(wf)));
    expect(back.blocks[0]).toMatchObject({ mode: "live", ui: "card", location: "tab", uiSize: { width: 400, height: 300 } });
    expect(back.blockLocation).toBe("canvas");
    expect(back.autoRun).toBeUndefined();
  });

  it("reads Work-mode fields of earlier files and drops them (a tile height becomes the UI height)", () => {
    const wf = emptyWorkflow("w");
    addBlock(wf, { title: "Clock" });
    const file = exportWorkflow(wf);
    Object.assign(file.workflow.blocks[0], { hideInWork: true, tile: { cols: 2, height: 300 } });
    const back = importWorkflow(JSON.stringify(file));
    expect(back.blocks[0]).not.toHaveProperty("hideInWork");
    expect(back.blocks[0]).not.toHaveProperty("tile");
    expect(back.blocks[0].uiSize).toEqual({ width: DEFAULT_UI_SIZE.width, height: 300 });
    const bad = exportWorkflow(wf);
    Object.assign(bad.workflow.blocks[0], { location: "moon" });
    expect(() => importWorkflow(JSON.stringify(bad))).toThrow(/canvas, panel, tab or page/);
  });

  it("migrates stored Work-mode fields away", () => {
    const wf = emptyWorkflow("w");
    const b = addBlock(wf, { title: "Clock" });
    Object.assign(b, { hideInWork: true, tile: { cols: 3, height: 500 } });
    const m = migrate(wf);
    expect(m.blocks[0]).not.toHaveProperty("tile");
    expect(m.blocks[0]).not.toHaveProperty("hideInWork");
    expect(m.blocks[0].uiSize?.height).toBe(500);
    expect(migrate(m)).toBe(m);
  });

  it("resolves where a block runs: its own location, the workflow's, else the side panel", () => {
    const wf = emptyWorkflow("w");
    const b = addBlock(wf, { title: "A" });
    expect(blockLocation(wf, b)).toBe("panel");
    wf.blockLocation = "canvas";
    expect(blockLocation(wf, b)).toBe("canvas");
    b.location = "tab";
    expect(blockLocation(wf, b)).toBe("tab");
    expect(clampUiSize({ width: 10, height: 99999 })).toEqual({ width: 200, height: 2000 });
    expect(clampUiSize({ height: 120 }, { width: 500, height: 300 })).toEqual({ width: 500, height: 120 });
  });
});

describe("I/O variables", () => {
  it("checks values against the type", () => {
    expect(typeError("a", "text")).toBeNull();
    expect(typeError(1, "text")).toMatch(/text/);
    expect(typeError(null, "number")).toBeNull();
    expect(typeError(Number.NaN, "number")).toMatch(/number/);
    expect(typeError(true, "boolean")).toBeNull();
    expect(typeError("b", "select", ["a"])).toMatch(/"a"/);
    expect(typeError("shot.png", "image")).toBeNull();
    expect(typeError("data:image/png;base64,AA", "image")).toBeNull();
    expect(typeError("not a name", "image")).toMatch(/image/);
    expect(typeError({ x: 1 }, "json")).toBeNull();
  });

  it("defines inputs as persistent, and refuses values of another type", () => {
    const wf = emptyWorkflow("w");
    const s = addBlock(wf, { title: "Clock", mode: "live" });
    const tz = defineVar(wf, s.id, "timezone", { io: "input", type: "select", options: ["Asia/Tokyo", "Europe/Paris"], initial: "Asia/Tokyo" });
    expect(tz).toMatchObject({ kind: "persistent", io: "input", type: "select", value: "Asia/Tokyo" });
    expect(defineVar(wf, s.id, "time", { io: "output", type: "text" }).kind).toBe("dynamic");
    expect(() => setVar(wf, s.id, "timezone", "Mars/Base")).toThrow(/one of/);
    setVar(wf, s.id, "timezone", "Europe/Paris");
    expect(() => defineVar(wf, s.id, "n", { type: "number", initial: "x" })).toThrow(/number/);
    // A new type that the value doesn't fit resets it.
    defineVar(wf, s.id, "timezone", { type: "number", initial: 0 });
    expect(tz.value).toBe(0);
    defineVar(wf, s.id, "timezone", { io: null, type: null });
    expect(tz.io).toBeUndefined();
    expect(tz.type).toBeUndefined();
  });

  it("exports and imports io, type and options", () => {
    const wf = emptyWorkflow("w");
    const s = addBlock(wf, { title: "Clock" });
    defineVar(wf, s.id, "timezone", { io: "input", type: "select", options: ["UTC"], initial: "UTC" });
    const back = importWorkflow(JSON.stringify(exportWorkflow(wf)));
    expect(back.blocks[0].vars?.[0]).toMatchObject({ io: "input", type: "select", options: ["UTC"], value: "UTC" });
  });
});

describe("schema 1 → 2", () => {
  const comp = (name: string, kind: "script" | "html" | "css", content: string) => ({ id: `c_${name}`, name, kind, content, updatedAt: 1 });
  const v1 = (steps: Array<Record<string, unknown>>, globals: ReturnType<typeof comp>[] = [], edges: Array<{ from: string; to: string }> = []) =>
    ({ id: "w", name: "Old", description: "", schema: 1, createdAt: 1, updatedAt: 1, view: { x: 0, y: 0, zoom: 1 }, globals, steps, edges }) as never;
  const step = (id: string, extra: Record<string, unknown>) => ({ id, title: id, instruction: "", position: { x: 0, y: 0 }, components: [], ...extra });

  it("makes a step's entry script main.js", () => {
    const wf = migrate(v1([step("a", { entry: "run", components: [comp("run", "script", "return 1;"), comp("main.js", "script", "x")] })]));
    expect(wf.schema).toBe(2);
    const [a] = wf.blocks;
    expect(a).not.toHaveProperty("entry");
    expect(a.components.map((c) => c.name).sort()).toEqual(["main-old.js", "main.js"]);
    expect(a.components.find((c) => c.name === "main.js")?.content).toBe("return 1;");
    expect(blockEntry(a)).toEqual({ kind: "script", name: "main.js" });
  });

  it("loads a global entry with api.lib", () => {
    const wf = migrate(v1([step("a", { entry: "shared" })], [comp("shared", "script", "return 2;")]));
    expect(wf.blocks[0].components[0]).toMatchObject({ name: "main.js", content: 'return await api.lib("shared");' });
  });

  it("splits a step with a script and an app into two connected blocks", () => {
    const wf = migrate(v1(
      [step("p", {}), step("a", { entry: "run", startUrl: "https://a.example", appSize: "tab", components: [comp("run", "script", "return 1;"), comp("index.html", "html", "<button onclick=\"workflowApi.step.done(1)\">")] })],
      [],
      [{ from: "p", to: "a" }],
    ));
    const [p, script, app] = wf.blocks;
    expect(p.id).toBe("p");
    expect(script.title).toBe("a (script)");
    expect(script.startUrl).toBe("https://a.example");
    expect(blockEntry(script)?.name).toBe("main.js");
    expect(app.startUrl).toBeUndefined();
    expect(app).not.toHaveProperty("appSize");
    expect(app.components.map((c) => c.name)).toEqual(["index.html"]);
    expect(app.components[0].content).toContain("api.done(1)");
    expect(wf.edges).toEqual([{ from: "p", to: script.id }, { from: script.id, to: "a" }]);
    expect(runOrder(wf).map((b) => b.id)).toEqual(["p", script.id, "a"]);
  });

  it("rewrites workflowApi calls", () => {
    expect(migrateAppCode("window.workflowApi.step.done(x); workflowApi.step.resize('full'); workflowApi.vars.get('a'); const w = workflowApi;"))
      .toBe("api.done(x); api.ui.resize('full'); api.vars.get('a'); const w = api;");
  });

  it("leaves schema 2 alone", () => {
    const wf = emptyWorkflow("w");
    expect(migrate(wf)).toBe(wf);
  });

  it("imports version 1 workflow and step files", () => {
    const wf1 = {
      format: "agent-browser-toolkit/workflow", version: 1, exportedAt: "", summary: "", requires: { backends: [], tools: [] },
      workflow: { name: "Old", description: "", schema: 1, globals: [], edges: [], steps: [{ id: "x", title: "Ask", instruction: "", entry: "run", appSize: "full", components: [{ name: "run", kind: "script", content: "return 1;" }, { name: "index.html", kind: "html", content: "<p>" }] }] },
    };
    const back = importWorkflow(JSON.stringify(wf1));
    expect(back.untrusted).toBe(true);
    expect(back.blocks.map((b) => b.title)).toEqual(["Ask (script)", "Ask"]);
    expect(back.edges).toEqual([{ from: back.blocks[0].id, to: back.blocks[1].id }]);
    const step1 = { format: "agent-browser-toolkit/workflow-step", version: 1, exportedAt: "", summary: "", requires: { backends: [], tools: [] }, step: wf1.workflow.steps[0], globals: [] };
    const imported = importBlock(JSON.stringify(step1));
    expect(imported.blocks).toHaveLength(2);
    expect(imported.edges).toHaveLength(1);
    expect(() => importWorkflow(JSON.stringify({ ...wf1, workflow: { ...wf1.workflow, steps: [{ ...wf1.workflow.steps[0], entry: "gone" }] } }))).toThrow(/entry/);
  });
});
