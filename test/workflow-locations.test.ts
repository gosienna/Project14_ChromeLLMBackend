import { describe, expect, it } from "vitest";
import { addBlock, adoptWorkflow, defineVar, emptyWorkflow, GLOBAL, mergeWorkflow, setVar, writeComponent, type Workflow } from "../src/ui/workflow/model";
import { OWNER_TTL_MS, OwnerRegistry, parsePresence } from "../src/ui/workflow/presence";

const clone = (wf: Workflow) => structuredClone(wf);

function base() {
  const wf = emptyWorkflow("w");
  const a = addBlock(wf, { title: "Clock" });
  const b = addBlock(wf, { title: "Notes" });
  defineVar(wf, a.id, "time", { io: "output", type: "text" });
  defineVar(wf, GLOBAL, "city", { io: "input", type: "text", initial: "Paris" });
  writeComponent(wf, b.id, "notes", "dataset", "[]");
  return { wf, a: a.id, b: b.id };
}

const varValue = (wf: Workflow, scope: string, name: string) => (scope === GLOBAL ? wf.vars : wf.blocks.find((x) => x.id === scope)?.vars)?.find((v) => v.name === name)?.value;

describe("merging saves from several pages", () => {
  it("keeps what this page changed and takes what the other page wrote", () => {
    const { wf, a, b } = base();
    const start = clone(wf);
    // The block's tab writes its output and a global; the workflow tab edits a title and a dataset.
    const other = clone(start);
    setVar(other, a, "time", "12:00");
    setVar(other, GLOBAL, "city", "Tokyo");
    other.blocks[0].lastRun = { status: "ok", startedAt: 1, ms: 2, logs: [] };
    const local = clone(start);
    local.blocks[1].title = "Notebook";
    writeComponent(local, b, "notes", "dataset", '["milk"]');
    const merged = mergeWorkflow(start, local, other);
    expect(varValue(merged, a, "time")).toBe("12:00");
    expect(varValue(merged, GLOBAL, "city")).toBe("Tokyo");
    expect(merged.blocks[0].lastRun?.status).toBe("ok");
    expect(merged.blocks[1].title).toBe("Notebook");
    expect(merged.blocks[1].components[0].content).toBe('["milk"]');
  });

  it("lets this page's own change to a value win over the stored one", () => {
    const { wf } = base();
    const start = clone(wf);
    const other = clone(start);
    setVar(other, GLOBAL, "city", "Tokyo");
    const local = clone(start);
    setVar(local, GLOBAL, "city", "Rome");
    expect(varValue(mergeWorkflow(start, local, other), GLOBAL, "city")).toBe("Rome");
  });

  it("adds blocks added elsewhere and drops blocks removed elsewhere that this page left alone", () => {
    const { wf, a } = base();
    const start = clone(wf);
    const other = clone(start);
    const c = addBlock(other, { title: "New" });
    other.blocks = other.blocks.filter((x) => x.id !== a);
    other.edges = other.edges.filter((e) => e.from !== a && e.to !== a);
    const merged = mergeWorkflow(start, clone(start), other);
    expect(merged.blocks.map((x) => x.title)).toEqual(["Notes", "New"]);
    expect(merged.edges.every((e) => merged.blocks.some((x) => x.id === e.from) && merged.blocks.some((x) => x.id === e.to))).toBe(true);
    expect(merged.blocks.some((x) => x.id === c.id)).toBe(true);
  });

  it("takes workflow-level settings set elsewhere", () => {
    const { wf } = base();
    const start = clone(wf);
    const other = clone(start);
    other.blockLocation = "canvas";
    other.autoRun = true;
    const merged = mergeWorkflow(start, clone(start), other);
    expect(merged.blockLocation).toBe("canvas");
    expect(merged.autoRun).toBe(true);
    const local = clone(start);
    local.blockLocation = "tab";
    expect(mergeWorkflow(start, local, other).blockLocation).toBe("tab");
  });

  it("adopts a merge in place, keeping the block objects", () => {
    const { wf, a } = base();
    const blockObj = wf.blocks[0];
    const other = clone(wf);
    setVar(other, a, "time", "09:30");
    expect(adoptWorkflow(wf, mergeWorkflow(clone(wf), wf, other))).toBe(true);
    expect(wf.blocks[0]).toBe(blockObj);
    expect(varValue(wf, a, "time")).toBe("09:30");
    expect(adoptWorkflow(wf, clone(wf))).toBe(false);
  });
});

describe("presence messages", () => {
  it("accept only well-formed messages of known kinds", () => {
    expect(parsePresence({ type: "state", wf: "w", page: "p", block: "b", view: "block", location: "tab", state: "live", chromeTabId: 4 })).toEqual({ type: "state", wf: "w", page: "p", block: "b", view: "block", location: "tab", state: "live", chromeTabId: 4 });
    expect(parsePresence({ type: "state", wf: "w", page: "p", block: "b", view: "block", location: "moon", state: "live" })).toBeNull();
    expect(parsePresence({ type: "state", wf: "w", page: "p", block: "b", view: "x", location: "tab", state: "live" })).toBeNull();
    expect(parsePresence({ type: "run", wf: "w", page: "p", to: "q", block: "b", req: "r", input: { a: 1 }, location: "canvas" })).toMatchObject({ type: "run", location: "canvas", input: { a: 1 } });
    expect(parsePresence({ type: "run", wf: "w", page: "p", block: "b", req: "r" })).toBeNull();
    expect(parsePresence({ type: "stop", wf: "w", page: "p" })).toEqual({ type: "stop", wf: "w", page: "p" });
    expect(parsePresence({ type: "eval", wf: "w", page: "p" })).toBeNull();
    expect(parsePresence("stop")).toBeNull();
    expect(parsePresence({ type: "hello", wf: "", page: "p" })).toBeNull();
  });

  it("track which page runs which block until it ends, leaves or goes quiet", () => {
    const r = new OwnerRegistry();
    const state = (page: string, block: string, s: "live" | "idle") => ({ type: "state" as const, wf: "w", page, block, view: "block" as const, location: "tab" as const, state: s });
    expect(r.apply(state("p1", "b1", "live"), 0)).toBe(true);
    expect(r.apply(state("p1", "b1", "live"), 1)).toBe(false);
    expect(r.owner("b1")).toMatchObject({ page: "p1", location: "tab", state: "live" });
    // Another page's idle doesn't clear it.
    expect(r.apply(state("p2", "b1", "idle"), 2)).toBe(false);
    expect(r.apply(state("p1", "b1", "idle"), 3)).toBe(true);
    expect(r.owner("b1")).toBeUndefined();
    r.apply(state("p1", "b2", "live"), 10);
    expect(r.apply({ type: "bye", wf: "w", page: "p1" }, 11)).toBe(true);
    expect(r.owner("b2")).toBeUndefined();
    r.apply(state("p3", "b3", "live"), 100);
    expect(r.expire(100 + OWNER_TTL_MS)).toBe(false);
    expect(r.expire(101 + OWNER_TTL_MS)).toBe(true);
    expect(r.entries()).toEqual([]);
  });
});
