import { describe, expect, it } from "vitest";
import {
  addEdge,
  addStep,
  autoRuns,
  defineVar,
  deleteComponent,
  emptyWorkflow,
  GLOBAL,
  insertImportedStep,
  isAppStep,
  syncEntry,
  LIMITS,
  moveComponent,
  removeStep,
  renameComponent,
  resolveBackend,
  resolveComponent,
  runOrder,
  scopeChain,
  setVar,
  visibleComponents,
  writeComponent,
} from "../src/ui/workflow/model";
import { runAppStep, type AppRunEvents, type AppStepRun, type AppSurface } from "../src/ui/workflow/step-channel";
import { backendsUsed, exportStep, exportWorkflow, importStep, importWorkflow, stepFileName, summarize, toolsUsed } from "../src/ui/workflow/portable";

function sample() {
  const wf = emptyWorkflow("News digest");
  const a = addStep(wf, { title: "Log in", instruction: "Open site A and log in" });
  const b = addStep(wf, { title: "Extract", instruction: "Get the latest news from B" });
  writeComponent(wf, GLOBAL, "style.css", "css", "body{color:red}");
  writeComponent(wf, GLOBAL, "config", "dataset", '{"site":"https://a.example"}');
  writeComponent(wf, a.id, "main", "script", 'await api.tool("navigate", { url: "https://a.example" }); return 1;');
  writeComponent(wf, b.id, "main", "script", 'return await api.llm("summarize " + api.input);');
  writeComponent(wf, b.id, "config", "dataset", '{"site":"https://b.example"}');
  a.entry = "main";
  b.entry = "main";
  b.backend = "anthropic";
  return { wf, a, b };
}

describe("workflow model", () => {
  it("chains new steps and orders them", () => {
    const { wf, a, b } = sample();
    expect(wf.edges).toEqual([{ from: a.id, to: b.id }]);
    expect(runOrder(wf).map((s) => s.id)).toEqual([a.id, b.id]);
  });

  it("resolves private components before global ones", () => {
    const { wf, a, b } = sample();
    expect(resolveComponent(wf, b.id, "config")?.scope).toBe(b.id);
    expect(resolveComponent(wf, a.id, "config")?.scope).toBe(GLOBAL);
    expect(resolveComponent(wf, a.id, "style.css")?.component.kind).toBe("css");
    expect(resolveComponent(wf, GLOBAL, "main")).toBeUndefined();
    expect(visibleComponents(wf, b.id).map((v) => v.component.name).sort()).toEqual(["config", "main", "style.css"]);
    expect(scopeChain(wf, b.id)).toEqual([b.id, GLOBAL]);
  });

  it("walks parents in the scope chain (reserved for sub-steps)", () => {
    const { wf, a, b } = sample();
    b.parentId = a.id;
    expect(scopeChain(wf, b.id)).toEqual([b.id, a.id, GLOBAL]);
    a.backend = "openai";
    b.backend = undefined;
    expect(resolveBackend(wf, b.id, "local")).toBe("openai");
  });

  it("inherits backends: step, then workflow default, then fallback", () => {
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
    writeComponent(wf, a.id, "main", "script", "return 2;");
    expect(wf.steps[0].components).toHaveLength(1);
    renameComponent(wf, a.id, "main", "run.js");
    expect(a.entry).toBe("run.js");
    moveComponent(wf, a.id, GLOBAL, "run.js");
    expect(resolveComponent(wf, a.id, "run.js")?.scope).toBe(GLOBAL);
    expect(() => moveComponent(wf, GLOBAL, a.id, "config")).not.toThrow();
    deleteComponent(wf, GLOBAL, "run.js");
    expect(() => deleteComponent(wf, GLOBAL, "run.js")).toThrow(/No component/);
  });

  it("refuses loops and reconnects around removed steps", () => {
    const { wf, a, b } = sample();
    const c = addStep(wf, { title: "Show" });
    expect(() => addEdge(wf, c.id, a.id)).toThrow(/loop/);
    expect(() => addEdge(wf, a.id, a.id)).toThrow();
    removeStep(wf, b.id);
    expect(wf.edges).toEqual([{ from: a.id, to: c.id }]);
    expect(runOrder(wf).map((s) => s.title)).toEqual(["Log in", "Show"]);
  });

  it("keeps list order for unconnected steps", () => {
    const wf = emptyWorkflow();
    const x = addStep(wf, { title: "x" });
    wf.edges = [];
    const y = addStep(wf, { title: "y" });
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
    expect(back.steps.map((s) => s.title)).toEqual(["Log in", "Extract"]);
    expect(back.steps[0].id).not.toBe(a.id);
    expect(back.edges).toEqual([{ from: back.steps[0].id, to: back.steps[1].id }]);
    expect(back.steps[0].startUrl).toBe("https://a.example/login");
    expect(back.steps[1].backend).toBe("anthropic");
    expect(back.globals.map((c) => c.name)).toEqual(["style.css", "config"]);
    expect(back.steps[0].lastRun).toBeUndefined();
  });

  it("summarizes steps, components and requirements", () => {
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
    expect(bad((f) => (f.version = 2))).toThrow(/version/);
    expect(bad((f) => (f.apiKey = "sk-1"))).toThrow(/Unknown field/);
    expect(bad((f) => (f.workflow.steps[0].lastRun = {}))).toThrow(/Unknown field/);
    expect(bad((f) => (f.workflow.steps[0].components[0].kind = "exe"))).toThrow(/kind/);
    expect(bad((f) => (f.workflow.steps[0].startUrl = "javascript:alert(1)"))).toThrow(/http/);
    expect(bad((f) => (f.workflow.steps[0].entry = "missing"))).toThrow(/entry/);
    expect(bad((f) => (f.workflow.edges = [{ from: "x", to: "y" }]))).toThrow(/isn't in the file/);
    expect(bad((f) => f.workflow.edges.push({ from: f.workflow.steps[1].id, to: f.workflow.steps[0].id }))).toThrow(/loop/);
    expect(bad((f) => (f.workflow.globals[1].content = "{bad"))).toThrow(/JSON/);
  });
});

describe("step file", () => {
  it("round-trips one step with the workflow's globals, without values, files or ids", () => {
    const { wf, a, b } = sample();
    b.startUrl = "https://b.example/news";
    b.closeTabsAfter = true;
    b.files = [{ id: "f_1", name: "logo.png", mime: "image/png", size: 10, updatedAt: 1 }];
    defineVar(wf, b.id, "count", { kind: "persistent", initial: 0, description: "runs" });
    setVar(wf, b.id, "count", 5);
    defineVar(wf, GLOBAL, "site", { initial: "x" });
    const file = exportStep(wf, b.id);
    expect(file.format).toBe("agent-browser-toolkit/workflow-step");
    expect(file.requires.backends).toEqual(["anthropic"]);
    expect(file.summary).toContain("logo.png");
    expect(JSON.stringify(file)).not.toContain('"value"');
    expect(JSON.stringify(file)).not.toContain(a.title);
    expect(stepFileName(b)).toBe("extract.step.json");

    const back = importStep(JSON.stringify(file));
    expect(back.step.id).not.toBe(b.id);
    expect(back.step).toMatchObject({ title: "Extract", entry: "main", backend: "anthropic", startUrl: "https://b.example/news", closeTabsAfter: true });
    expect(back.step.files).toBeUndefined();
    expect(back.step.components.map((c) => c.name).sort()).toEqual(["config", "main"]);
    expect(back.step.vars?.[0]).toMatchObject({ name: "count", value: 0, initial: 0, kind: "persistent" });
    expect(back.globals.map((c) => c.name).sort()).toEqual(["config", "style.css"]);
    expect(back.vars.map((v) => v.name)).toEqual(["site"]);
  });

  it("merges globals by name, keeps existing ones and locks the workflow", () => {
    const { wf, b } = sample();
    defineVar(wf, GLOBAL, "site", { initial: "x" });
    const imported = importStep(JSON.stringify(exportStep(wf, b.id)));

    const target = emptyWorkflow("Other");
    writeComponent(target, GLOBAL, "style.css", "css", "body{color:blue}");
    const first = addStep(target, { title: "First" });
    target.autoRun = true;
    expect(autoRuns(target)).toBe(true);

    const r = insertImportedStep(target, imported);
    expect(r.addedGlobals).toEqual(["config"]);
    expect(r.skippedGlobals).toEqual(["style.css"]);
    expect(r.addedVars).toEqual(["site"]);
    expect(target.globals.find((c) => c.name === "style.css")?.content).toBe("body{color:blue}");
    expect(target.steps.map((s) => s.title)).toEqual(["First", "Extract"]);
    expect(r.step.position).toEqual({ x: first.position.x + 320, y: first.position.y });
    expect(target.edges).toEqual([]);
    expect(target.untrusted).toBe(true);
    expect(autoRuns(target)).toBe(false);
    expect(runOrder(target).length).toBe(2);
  });

  it("is strict and refuses the other format", () => {
    const { wf, b } = sample();
    const file = exportStep(wf, b.id);
    expect(() => importStep(JSON.stringify({ ...file, extra: 1 }))).toThrow(/Unknown field/);
    expect(() => importStep(JSON.stringify({ ...file, step: { ...file.step, lastRun: {} } }))).toThrow(/Unknown field/);
    expect(() => importStep(JSON.stringify({ ...file, untrusted: false }))).toThrow(/Unknown field/);
    expect(() => importStep(JSON.stringify({ ...file, version: 2 }))).toThrow(/version/);
    expect(() => importStep(JSON.stringify(exportWorkflow(wf)))).toThrow(/whole workflow/);
    expect(() => importWorkflow(JSON.stringify(file))).toThrow(/step file/);
  });

  it("enforces the step limit", () => {
    const { wf, b } = sample();
    const imported = importStep(JSON.stringify(exportStep(wf, b.id)));
    const full = emptyWorkflow();
    for (let i = 0; i < LIMITS.steps; i++) full.steps.push({ ...imported.step, id: `s_${i}` });
    expect(() => insertImportedStep(full, imported)).toThrow(/at most/);
    expect(full.untrusted).toBeUndefined();
  });
});

describe("app steps", () => {
  it("is an app step only with its own html index.html", () => {
    const wf = emptyWorkflow("w");
    const s = addStep(wf, { title: "Ask" });
    expect(isAppStep(wf, s)).toBe(false);
    // A global index.html is the workflow's app, not the step's.
    writeComponent(wf, GLOBAL, "index.html", "html", "<p>global</p>");
    expect(isAppStep(wf, s)).toBe(false);
    writeComponent(wf, s.id, "index.html", "html", "<form></form>");
    expect(isAppStep(wf, s)).toBe(true);
  });

  it("doesn't make the app's own scripts the step's entry", () => {
    const wf = emptyWorkflow("w");
    const s = addStep(wf, { title: "Ask" });
    // app.js first, then the html that loads it: app.js stops being the entry.
    syncEntry(s, writeComponent(wf, s.id, "app.js", "script", "1"));
    expect(s.entry).toBe("app.js");
    syncEntry(s, writeComponent(wf, s.id, "index.html", "html", '<script src="./app.js"></script>'));
    expect(s.entry).toBeUndefined();
    syncEntry(s, writeComponent(wf, s.id, "more.js", "script", "2"));
    expect(s.entry).toBe("more.js");
    // html that doesn't load the entry leaves it.
    syncEntry(s, writeComponent(wf, s.id, "index.html", "html", "<p>x</p>"));
    expect(s.entry).toBe("more.js");
  });

  it("carries appSize through export and import, and refuses unknown sizes", () => {
    const wf = emptyWorkflow("w");
    const s = addStep(wf, { title: "Draw" });
    s.appSize = "tab";
    const t = addStep(wf, { title: "Ask" });
    t.appSize = "panel";
    const file = exportWorkflow(wf);
    expect(file.workflow.steps.find((x) => x.title === "Ask")).not.toHaveProperty("appSize");
    const back = importWorkflow(JSON.stringify(file));
    expect(back.steps.find((x) => x.title === "Draw")?.appSize).toBe("tab");
    expect(back.steps.find((x) => x.title === "Ask")?.appSize).toBeUndefined();
    (file.workflow.steps[0] as { appSize?: string }).appSize = "huge";
    expect(() => importWorkflow(JSON.stringify(file))).toThrow(/appSize/);
  });
});

describe("runAppStep", () => {
  const surface = () => {
    const log: string[] = [];
    let events: AppRunEvents | null = null;
    const s: AppSurface & { log: string[]; events: () => AppRunEvents } = {
      log,
      events: () => events!,
      start: (run, e) => {
        events = e;
        log.push(`start ${run.size}`);
      },
      resize: (size) => log.push(`resize ${size}`),
      end: () => log.push("end"),
    };
    return s;
  };
  const run: AppStepRun = { step: { id: "s", title: "S", input: 1 }, size: "panel", handle: async () => null };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("resolves with done and ends the surface", async () => {
    const panel = surface();
    const p = runAppStep(run, new AbortController().signal, { panel, tab: surface() });
    await tick();
    panel.events().done({ ok: 1 });
    await expect(p).resolves.toEqual({ ok: 1 });
    expect(panel.log).toEqual(["start panel", "end"]);
  });

  it("moves between panel and tab, ignoring the surface it left", async () => {
    const panel = surface();
    const tab = surface();
    const p = runAppStep({ ...run, size: "tab" }, new AbortController().signal, { panel, tab });
    await tick();
    const old = tab.events();
    old.resize("full");
    await tick();
    old.done("stale");
    panel.events().resize("panel");
    panel.events().fail("nope");
    await expect(p).rejects.toThrow("nope");
    expect(tab.log).toEqual(["start tab", "end"]);
    expect(panel.log).toEqual(["start full", "resize panel", "end"]);
  });

  it("rejects with AbortError on Stop and on cancel", async () => {
    const ctrl = new AbortController();
    const panel = surface();
    const p = runAppStep(run, ctrl.signal, { panel, tab: surface() });
    await tick();
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    const q = runAppStep(run, new AbortController().signal, { panel, tab: surface() });
    await tick();
    panel.events().cancel();
    await expect(q).rejects.toMatchObject({ name: "AbortError" });
  });

  it("falls back to the panel when the tab can't open", async () => {
    const panel = surface();
    const tab = { start: () => Promise.reject(new Error("no tab")), end: () => {} };
    const p = runAppStep({ ...run, size: "tab" }, new AbortController().signal, { panel, tab });
    await tick();
    await tick();
    panel.events().done(2);
    await expect(p).resolves.toBe(2);
  });
});
