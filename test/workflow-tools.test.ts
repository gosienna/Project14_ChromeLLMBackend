import { describe, expect, it } from "vitest";
import type { ToolContext } from "../src/ui/tools/builtin";
import { WORKFLOW_TOOLS, type WorkflowHost } from "../src/ui/tools/workflow";
import { composeApp } from "../src/ui/workflow/app";
import { addStep, emptyWorkflow, GLOBAL, writeComponent, type Scope, type Workflow } from "../src/ui/workflow/model";
import { llmInput } from "../src/ui/workflow/runtime";

function hostFor(wf: Workflow, scope: { current: Scope }) {
  const commits: number[] = [];
  const host: WorkflowHost = {
    get: () => wf,
    scope: () => scope.current,
    commit: () => commits.push(Date.now()),
    runStep: async () => ({ status: "ok", startedAt: 0, ms: 1, output: 42, logs: ["ran"] }),
    openTab: async (_id, url) => ({ tabId: 7, url }),
    previewApp: async () => "ok",
    backends: async () => ["local", "anthropic"],
    fileBlob: async () => undefined,
    deleteFile: async () => {},
  };
  const ctx = { webSearch: async () => null, registry: {} as ToolContext["registry"], workflow: host } as ToolContext;
  const run = (name: string, args: Record<string, unknown> = {}) => WORKFLOW_TOOLS.find((t) => t.name === name)!.run(args, ctx);
  return { run, commits };
}

describe("workflow tools", () => {
  it("are refused outside a workflow canvas", async () => {
    const t = WORKFLOW_TOOLS.find((x) => x.name === "workflow_get")!;
    expect(() => t.run({}, { webSearch: async () => null, registry: {} as ToolContext["registry"] })).toThrow(/workflow canvas/);
  });

  it("create steps and write components into the chat's scope", async () => {
    const wf = emptyWorkflow("w");
    const scope = { current: GLOBAL as Scope };
    const { run, commits } = hostFor(wf, scope);
    await run("component_write", { name: "style.css", kind: "css", content: "body{}" });
    expect(wf.globals.map((c) => c.name)).toEqual(["style.css"]);
    const step = (await run("step_create", { title: "Log in" })) as { id: string };
    scope.current = step.id;
    await run("component_write", { name: "main", kind: "script", content: "return 1" });
    expect(wf.steps[0].components.map((c) => c.name)).toEqual(["main"]);
    expect(wf.steps[0].entry).toBe("main"); // the first script becomes the entry
    await run("component_write", { name: "helpers", kind: "script", content: "return {}", scope: "global" });
    expect(wf.globals.map((c) => c.name)).toEqual(["style.css", "helpers"]);
    const listed = (await run("component_list")) as Array<{ name: string; scope: string }>;
    expect(listed.map((c) => `${c.name}:${c.scope}`).sort()).toEqual(["helpers:global", "main:private", "style.css:global"]);
    expect(commits.length).toBeGreaterThanOrEqual(4);
  });

  it("update steps with checks on backend, entry and URL", async () => {
    const wf = emptyWorkflow();
    const s = addStep(wf, { title: "A" });
    const { run } = hostFor(wf, { current: s.id });
    await expect(run("step_update", { backend: "nope" })).rejects.toThrow(/not set up/);
    await expect(run("step_update", { entry: "missing" })).rejects.toThrow(/No script/);
    await expect(run("step_update", { startUrl: "file:///etc/passwd" })).rejects.toThrow(/http/);
    await run("step_update", { backend: "anthropic", startUrl: "https://a.example/login", closeTabsAfter: true });
    expect(s).toMatchObject({ backend: "anthropic", startUrl: "https://a.example/login", closeTabsAfter: true });
    await run("step_update", { backend: "" });
    expect(s.backend).toBeUndefined();
    expect(await run("step_open_tab", {})).toEqual({ tabId: 7, url: "https://a.example/login" });
  });

  it("append to datasets and need a step for step tools in the global chat", async () => {
    const wf = emptyWorkflow();
    addStep(wf, { title: "Collect" });
    const { run } = hostFor(wf, { current: GLOBAL });
    await run("dataset_append", { name: "rows", rows: [{ a: 1 }] });
    await run("dataset_append", { name: "rows", rows: [{ a: 2 }] });
    expect(JSON.parse(wf.globals[0].content)).toEqual([{ a: 1 }, { a: 2 }]);
    await expect(run("step_run", {})).rejects.toThrow(/Name the step/);
    expect(await run("step_run", { step: "Collect" })).toMatchObject({ status: "ok", output: 42 });
    expect(await run("step_run", { step: "1" })).toMatchObject({ status: "ok" });
  });
});

describe("workflow apps", () => {
  it("inline referenced components, private first, and add unreferenced global CSS", () => {
    const wf = emptyWorkflow();
    const s = addStep(wf);
    writeComponent(wf, GLOBAL, "style.css", "css", "h1{color:red}");
    writeComponent(wf, GLOBAL, "theme.css", "css", "body{margin:0}");
    writeComponent(wf, GLOBAL, "app.js", "script", "global()");
    writeComponent(wf, s.id, "app.js", "script", "privateCode('</script>')");
    writeComponent(wf, s.id, "index.html", "html", '<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Hi</h1><script src="app.js"></script><script src="https://cdn.example/x.js"></script><script src="nope.js"></script></body></html>');
    const app = composeApp(wf, s.id)!;
    expect(app.entry).toBe("index.html");
    expect(app.html).toContain("h1{color:red}");
    expect(app.html).toContain("body{margin:0}"); // unreferenced global CSS
    expect(app.html).toContain("privateCode('<\\/script>')"); // private wins, and can't close the tag
    expect(app.html).not.toContain("global()");
    expect(app.html).toContain("https://cdn.example/x.js"); // left alone
    expect(app.missing).toEqual(["nope.js"]);
    expect(app.html).toContain("window.workflowApi");
  });

  it("is absent without an html component, and wraps fragments", () => {
    const wf = emptyWorkflow();
    expect(composeApp(wf, GLOBAL)).toBeNull();
    writeComponent(wf, GLOBAL, "page", "html", "<p>x</p>");
    expect(composeApp(wf, GLOBAL)!.html).toMatch(/^<!doctype html><html><head>.*<body><p>x<\/p><\/body><\/html>$/s);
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
