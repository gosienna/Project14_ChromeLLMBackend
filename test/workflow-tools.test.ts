import { describe, expect, it } from "vitest";
import type { ToolContext } from "../src/ui/tools/builtin";
import { WORKFLOW_TOOLS, type WorkflowHost } from "../src/ui/tools/workflow";
import { composeBlock } from "../src/ui/workflow/block-doc";
import { addBlock, emptyWorkflow, GLOBAL, writeComponent, type Scope, type Workflow } from "../src/ui/workflow/model";
import { llmInput } from "../src/ui/workflow/runtime";

function hostFor(wf: Workflow, scope: { current: Scope }) {
  const commits: number[] = [];
  const stopped: string[] = [];
  const runs: Array<{ id: string; where?: string }> = [];
  const host: WorkflowHost = {
    get: () => wf,
    scope: () => scope.current,
    commit: () => commits.push(Date.now()),
    runBlock: async (id, where) => {
      runs.push({ id, ...(where ? { where } : {}) });
      return { status: "ok", startedAt: 0, ms: 1, output: 42, logs: ["ran"], report: "ok" };
    },
    openTab: async (_id, url) => ({ tabId: 7, url }),
    previewBlock: async () => "ok",
    stopBlock: (id) => stopped.push(id),
    backends: async () => ["local", "anthropic"],
    fileBlob: async () => undefined,
    deleteFile: async () => {},
  };
  const ctx = { webSearch: async () => null, registry: {} as ToolContext["registry"], workflow: host } as ToolContext;
  const run = (name: string, args: Record<string, unknown> = {}) => WORKFLOW_TOOLS.find((t) => t.name === name)!.run(args, ctx);
  return { run, commits, stopped, runs };
}

describe("workflow tools", () => {
  it("set where blocks run: the workflow default, a block's own location, and block_run's in", async () => {
    const wf = emptyWorkflow("w");
    const scope = { current: GLOBAL as Scope };
    const { run, runs } = hostFor(wf, scope);
    expect(await run("workflow_update", { blockLocation: "canvas", name: "Clocks" })).toMatchObject({ ok: true, blockLocation: "canvas", name: "Clocks" });
    expect(wf.blockLocation).toBe("canvas");
    await expect(run("workflow_update", { blockLocation: "moon" })).rejects.toThrow(/canvas, panel or tab/);
    const a = (await run("block_create", { title: "A" })) as { id: string; location: string };
    expect(a.location).toBe("canvas");
    const b = (await run("block_create", { title: "B", location: "tab" })) as { id: string; location: string };
    expect(b.location).toBe("tab");
    expect(wf.blocks[1].location).toBe("tab");
    const described = (await run("workflow_get")) as { blockLocation: string; blocks: Array<{ title: string; location: string }> };
    expect(described.blockLocation).toBe("canvas");
    expect(described.blocks.map((x) => [x.title, x.location])).toEqual([["A", "canvas"], ["B", "tab"]]);
    await run("workflow_update", { blockLocation: "panel" });
    expect(wf.blockLocation).toBeUndefined();
    writeComponent(wf, a.id, "main.js", "script", "return 1");
    await run("block_run", { block: "A", in: "tab" });
    await run("block_run", { block: "A" });
    expect(runs).toEqual([{ id: a.id, where: "tab" }, { id: a.id }]);
    await expect(run("block_run", { block: "A", in: "moon" })).rejects.toThrow(/canvas, panel or tab/);
  });

  it("are refused outside a workflow canvas", async () => {
    const t = WORKFLOW_TOOLS.find((x) => x.name === "workflow_get")!;
    expect(() => t.run({}, { webSearch: async () => null, registry: {} as ToolContext["registry"] })).toThrow(/workflow canvas/);
  });

  it("create blocks and write components into the chat's scope", async () => {
    const wf = emptyWorkflow("w");
    const scope = { current: GLOBAL as Scope };
    const { run, commits } = hostFor(wf, scope);
    await run("component_write", { name: "style.css", kind: "css", content: "body{}" });
    expect(wf.globals.map((c) => c.name)).toEqual(["style.css"]);
    const block = (await run("block_create", { title: "Log in" })) as { id: string };
    scope.current = block.id;
    await run("component_write", { name: "main.js", kind: "script", content: "return 1" });
    expect(wf.blocks[0].components.map((c) => c.name)).toEqual(["main.js"]);
    await run("component_write", { name: "helpers", kind: "script", content: "return {}", scope: "global" });
    expect(wf.globals.map((c) => c.name)).toEqual(["style.css", "helpers"]);
    const listed = (await run("component_list")) as Array<{ name: string; scope: string }>;
    expect(listed.map((c) => `${c.name}:${c.scope}`).sort()).toEqual(["helpers:global", "main.js:private", "style.css:global"]);
    expect(commits.length).toBeGreaterThanOrEqual(4);
  });

  it("update blocks with checks on backend, mode, location and URL", async () => {
    const wf = emptyWorkflow();
    const s = addBlock(wf, { title: "A" });
    const { run } = hostFor(wf, { current: s.id });
    await expect(run("block_update", { backend: "nope" })).rejects.toThrow(/not set up/);
    await expect(run("block_update", { mode: "forever" })).rejects.toThrow(/once or live/);
    await expect(run("block_update", { location: "moon" })).rejects.toThrow(/canvas, panel or tab/);
    await run("block_update", { mode: "live", ui: "card", location: "tab" });
    expect(s).toMatchObject({ mode: "live", ui: "card", location: "tab" });
    await run("block_update", { mode: "once", location: "" });
    expect(s.mode).toBeUndefined();
    expect(s.location).toBeUndefined();
    await expect(run("block_update", { startUrl: "file:///etc/passwd" })).rejects.toThrow(/http/);
    await run("block_update", { backend: "anthropic", startUrl: "https://a.example/login", closeTabsAfter: true });
    expect(s).toMatchObject({ backend: "anthropic", startUrl: "https://a.example/login", closeTabsAfter: true });
    await run("block_update", { backend: "" });
    expect(s.backend).toBeUndefined();
    expect(await run("block_open_tab", {})).toEqual({ tabId: 7, url: "https://a.example/login" });
  });

  it("append to datasets and need a block for block tools in the global chat", async () => {
    const wf = emptyWorkflow();
    addBlock(wf, { title: "Collect" });
    const { run } = hostFor(wf, { current: GLOBAL });
    await run("dataset_append", { name: "rows", rows: [{ a: 1 }] });
    await run("dataset_append", { name: "rows", rows: [{ a: 2 }] });
    expect(JSON.parse(wf.globals[0].content)).toEqual([{ a: 1 }, { a: 2 }]);
    await expect(run("block_run", {})).rejects.toThrow(/Name the block/);
    expect(await run("block_run", { block: "Collect" })).toMatchObject({ status: "ok", output: 42 });
    expect(await run("block_run", { block: "1" })).toMatchObject({ status: "ok" });
  });

  it("create live blocks, start and stop them", async () => {
    const wf = emptyWorkflow();
    const { run, stopped } = hostFor(wf, { current: GLOBAL });
    const b = (await run("block_create", { title: "Clock", mode: "live" })) as { id: string };
    expect(wf.blocks[0].mode).toBe("live");
    expect(await run("block_run", { block: "Clock" })).toMatchObject({ status: "ok", live: true, report: "ok" });
    await run("block_stop", { block: "Clock" });
    expect(stopped).toEqual([b.id]);
  });

  it("define typed I/O variables", async () => {
    const wf = emptyWorkflow();
    const s = addBlock(wf, { title: "Clock" });
    const { run } = hostFor(wf, { current: s.id });
    await run("var_define", { name: "timezone", io: "input", type: "select", options: ["UTC", "Asia/Tokyo"], initial: "UTC" });
    expect(s.vars?.[0]).toMatchObject({ name: "timezone", io: "input", type: "select", kind: "persistent", value: "UTC" });
    await expect(Promise.resolve().then(() => run("var_define", { name: "n", type: "number", initial: "x" }))).rejects.toThrow(/number/);
    const got = (await run("workflow_get")) as { blocks: Array<{ title: string; mode: string }> };
    expect(got.blocks[0]).toMatchObject({ title: "Clock", mode: "once" });
  });
});

const runInfo = { input: null, running: true };

describe("block documents", () => {
  it("inline referenced components, private first, and add unreferenced global CSS", () => {
    const wf = emptyWorkflow();
    const s = addBlock(wf);
    writeComponent(wf, GLOBAL, "style.css", "css", "h1{color:red}");
    writeComponent(wf, GLOBAL, "theme.css", "css", "body{margin:0}");
    writeComponent(wf, GLOBAL, "app.js", "script", "global()");
    writeComponent(wf, s.id, "app.js", "script", "privateCode('</script>')");
    writeComponent(wf, s.id, "index.html", "html", '<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Hi</h1><script src="app.js"></script><script src="https://cdn.example/x.js"></script><script src="nope.js"></script></body></html>');
    const app = composeBlock(wf, s, [], runInfo)!;
    expect(app.entry).toBe("index.html");
    expect(app.kind).toBe("html");
    expect(app.html).toContain("h1{color:red}");
    expect(app.html).toContain("body{margin:0}"); // unreferenced global CSS
    expect(app.html).toContain("privateCode('<\\/script>')"); // private wins, and can't close the tag
    expect(app.html).not.toContain("global()");
    expect(app.html).toContain("https://cdn.example/x.js"); // left alone
    expect(app.missing).toEqual(["nope.js"]);
    expect(app.html).toContain("window.api = api");
    expect(app.html).not.toContain("workflowApi");
  });

  it("is absent without index.html or main.js, wraps fragments, and runs main.js headless", () => {
    const wf = emptyWorkflow();
    const s = addBlock(wf);
    expect(composeBlock(wf, s, [], runInfo)).toBeNull();
    // A global html is no block's UI.
    writeComponent(wf, GLOBAL, "index.html", "html", "<p>g</p>");
    expect(composeBlock(wf, s, [], runInfo)).toBeNull();
    writeComponent(wf, s.id, "main.js", "script", "return 1;");
    const headless = composeBlock(wf, s, [], runInfo)!;
    expect(headless.kind).toBe("script");
    expect(headless.html).toContain("return 1;");
    writeComponent(wf, s.id, "index.html", "html", "<p>x</p>");
    expect(composeBlock(wf, s, [], runInfo)!.html).toMatch(/^<!doctype html><html><head>.*<body><p>x<\/p><\/body><\/html>$/s);
  });
});

describe("api.llm input", () => {
  it("takes a string or messages, and needs a user turn last", () => {
    expect(llmInput("hi")).toEqual({ history: [], last: { role: "user", content: "hi" } });
    expect(llmInput({ system: "s", messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }], prompt: "c", temperature: 9 })).toEqual({
      history: [{ role: "system", content: "s" }, { role: "user", content: "a" }, { role: "assistant", content: "b" }],
      last: { role: "user", content: "c" },
      temperature: 2,
    });
    expect(() => llmInput({ messages: [{ role: "assistant", content: "x" }] })).toThrow(/last message/);
    expect(() => llmInput({ messages: [{ role: "tool", content: "x" }] })).toThrow(/role/);
    expect(() => llmInput(3)).toThrow();
  });
});
