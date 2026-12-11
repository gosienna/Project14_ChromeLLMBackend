import { describe, expect, it } from "vitest";
import type { ToolContext } from "../src/ui/tools/builtin";
import { describeWorkflow, WORKFLOW_TOOLS, type WorkflowHost } from "../src/ui/tools/workflow";
import {
  addBlock,
  defineVar,
  deleteVar,
  emptyWorkflow,
  GLOBAL,
  LIMITS,
  moveVar,
  previewValue,
  resetVars,
  resolveVar,
  setVar,
  visibleVars,
  type Scope,
} from "../src/ui/workflow/model";
import { exportWorkflow, importWorkflow } from "../src/ui/workflow/portable";

describe("workflow variables: model", () => {
  it("defines, resolves private first and lists visible ones", () => {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    defineVar(wf, GLOBAL, "runs", { kind: "persistent", initial: 0 });
    defineVar(wf, GLOBAL, "status", { initial: "idle" });
    defineVar(wf, block.id, "status", { initial: "waiting", description: "block status" });
    expect(resolveVar(wf, block.id, "status")).toMatchObject({ scope: block.id, variable: { value: "waiting", kind: "dynamic" } });
    expect(resolveVar(wf, GLOBAL, "status")?.variable.value).toBe("idle");
    expect(visibleVars(wf, block.id).map((v) => [v.variable.name, v.scope])).toEqual([["status", block.id], ["runs", GLOBAL]]);
  });

  it("redefining keeps the value and changes only what is given", () => {
    const wf = emptyWorkflow();
    const v = defineVar(wf, GLOBAL, "n", { initial: 1 });
    setVar(wf, GLOBAL, "n", 5);
    const again = defineVar(wf, GLOBAL, "n", { kind: "persistent" });
    expect(again.id).toBe(v.id);
    expect(again).toMatchObject({ kind: "persistent", initial: 1, value: 5 });
  });

  it("sets where the name resolves, else creates a private dynamic variable", () => {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    defineVar(wf, GLOBAL, "url", { initial: "" });
    expect(setVar(wf, block.id, "url", "https://example.com")).toMatchObject({ scope: GLOBAL, created: false });
    const r = setVar(wf, block.id, "count", 3);
    expect(r).toMatchObject({ scope: block.id, created: true, variable: { kind: "dynamic", value: 3, initial: null } });
  });

  it("holds JSON only, within the size limit", () => {
    const wf = emptyWorkflow();
    expect(() => setVar(wf, GLOBAL, "f", () => 1)).toThrow(/JSON/);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => setVar(wf, GLOBAL, "c", cyc)).toThrow(/JSON/);
    expect(() => setVar(wf, GLOBAL, "big", "x".repeat(LIMITS.varBytes))).toThrow(/at most/);
    expect(setVar(wf, GLOBAL, "d", { when: new Date(0) }).variable.value).toEqual({ when: "1970-01-01T00:00:00.000Z" });
    expect(() => defineVar(wf, GLOBAL, "1bad")).toThrow(/Names/);
  });

  it("resets only dynamic variables of the given scope", () => {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    defineVar(wf, GLOBAL, "g", { initial: 0 });
    defineVar(wf, GLOBAL, "keep", { kind: "persistent", initial: 0 });
    defineVar(wf, block.id, "page", { initial: 1 });
    setVar(wf, GLOBAL, "g", 9);
    setVar(wf, GLOBAL, "keep", 9);
    setVar(wf, block.id, "page", 9);
    expect(resetVars(wf, block.id)).toBe(1);
    expect(resolveVar(wf, block.id, "page")?.variable.value).toBe(1);
    expect(resolveVar(wf, GLOBAL, "g")?.variable.value).toBe(9);
    expect(resetVars(wf, GLOBAL)).toBe(1);
    expect(resolveVar(wf, GLOBAL, "g")?.variable.value).toBe(0);
    expect(resolveVar(wf, GLOBAL, "keep")?.variable.value).toBe(9);
    expect(resetVars(wf, GLOBAL)).toBe(0);
  });

  it("moves and deletes; previews values", () => {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    defineVar(wf, block.id, "x", { initial: 1 });
    moveVar(wf, block.id, GLOBAL, "x");
    expect(resolveVar(wf, block.id, "x")?.scope).toBe(GLOBAL);
    deleteVar(wf, GLOBAL, "x");
    expect(resolveVar(wf, block.id, "x")).toBeUndefined();
    expect(previewValue("abc")).toBe('"abc"');
    expect(previewValue({ a: 1 })).toBe('{"a":1}');
    expect(previewValue("x".repeat(100), 10)).toHaveLength(10);
  });
});

describe("workflow variables: export and import", () => {
  it("exports definitions without values, and imports them reset", () => {
    const wf = emptyWorkflow();
    const block = addBlock(wf, { title: "A" });
    defineVar(wf, GLOBAL, "lastId", { kind: "persistent", initial: null, description: "last processed id" });
    setVar(wf, GLOBAL, "lastId", "secret-123");
    defineVar(wf, block.id, "page", { initial: 1 });
    setVar(wf, block.id, "page", 7);
    const file = exportWorkflow(wf);
    const text = JSON.stringify(file);
    expect(text).not.toContain("secret-123");
    expect(file.workflow.vars).toEqual([{ name: "lastId", kind: "persistent", initial: null, description: "last processed id" }]);
    expect(file.workflow.blocks[0].vars).toEqual([{ name: "page", kind: "dynamic", initial: 1, description: "" }]);
    expect(file.summary).toContain("**Global variables:** `lastId` (persistent: last processed id)");
    expect(file.summary).toContain("- Variables: `page` (dynamic)");
    const back = importWorkflow(text);
    expect(back.vars?.[0]).toMatchObject({ name: "lastId", value: null });
    expect(back.blocks[0].vars?.[0]).toMatchObject({ name: "page", value: 1, initial: 1 });
  });

  it("refuses bad variables in a file", () => {
    const file = exportWorkflow(emptyWorkflow());
    const bad = (vars: unknown) => JSON.stringify({ ...file, workflow: { ...file.workflow, vars } });
    expect(() => importWorkflow(bad([{ name: "a", kind: "dynamic", initial: 1, value: 2 }]))).toThrow(/Unknown field "value"/);
    expect(() => importWorkflow(bad([{ name: "a", kind: "sticky", initial: 1 }]))).toThrow(/kind/);
    expect(() => importWorkflow(bad([{ name: "a", kind: "dynamic" }, { name: "a", kind: "dynamic" }]))).toThrow(/twice/);
  });
});

describe("workflow variables: tools", () => {
  function setup() {
    const wf = emptyWorkflow();
    const block = addBlock(wf);
    const scope = { current: block.id as Scope };
    let commits = 0;
    const host: WorkflowHost = {
      get: () => wf,
      scope: () => scope.current,
      commit: () => void commits++,
      runBlock: async () => ({ status: "ok", startedAt: 0, ms: 1, logs: [] }),
      openTab: async (_id, url) => ({ tabId: 1, url }),
      previewBlock: async () => "ok",
      stopBlock: () => {},
      backends: async () => [],
      fileBlob: async () => undefined,
      deleteFile: async () => {},
    };
    const ctx = { webSearch: async () => null, registry: {} as ToolContext["registry"], workflow: host } as ToolContext;
    const run = (name: string, args: Record<string, unknown> = {}) => WORKFLOW_TOOLS.find((t) => t.name === name)!.run(args, ctx);
    return { wf, block, run, commits: () => commits };
  }

  it("define, set, list and delete; delete asks first; the overview shows them", async () => {
    const { wf, block, run, commits } = setup();
    expect(await run("var_define", { name: "runs", kind: "persistent", initial: 0, scope: "global", description: "times run" })).toMatchObject({ ok: true, kind: "persistent", value: 0 });
    expect(await run("var_define", { name: "page", initial: 1 })).toMatchObject({ kind: "dynamic", value: 1 });
    expect(() => run("var_define", { name: "x", kind: "sticky" })).toThrow(/persistent/);
    expect(await run("var_set", { name: "page", value: 4 })).toMatchObject({ value: 4 });
    expect(await run("var_set", { name: "fresh", value: "hi" })).toMatchObject({ created: true, kind: "dynamic" });
    expect(await run("var_list")).toEqual([
      { name: "page", kind: "dynamic", value: 4, initial: 1, description: "", scope: "private" },
      { name: "fresh", kind: "dynamic", value: "hi", initial: null, description: "", scope: "private" },
      { name: "runs", kind: "persistent", value: 0, initial: 0, description: "times run", scope: "global" },
    ]);
    expect(WORKFLOW_TOOLS.find((t) => t.name === "var_delete")!.confirm).toBe(true);
    await run("var_delete", { name: "fresh" });
    expect(resolveVar(wf, block.id, "fresh")).toBeUndefined();
    expect(commits()).toBeGreaterThanOrEqual(4);
    const overview = describeWorkflow(wf, block.id);
    expect(overview.globalVars).toEqual([{ name: "runs", kind: "persistent", value: "0", description: "times run" }]);
    expect(overview.blocks[0].vars).toEqual([{ name: "page", kind: "dynamic", value: "4" }]);
  });
});
