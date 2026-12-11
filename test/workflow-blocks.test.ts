import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BlockRunner, LlmGate } from "../src/ui/workflow/blocks";
import { addBlock, defineVar, emptyWorkflow, GLOBAL, setVar, writeComponent, type Workflow } from "../src/ui/workflow/model";

beforeAll(() => {
  // BlockRunner listens for frame messages; node has no window.
  (globalThis as { window?: unknown }).window ??= { addEventListener() {} };
});

describe("LlmGate", () => {
  afterEach(() => vi.useRealTimers());

  it("runs calls one at a time", async () => {
    const gate = new LlmGate(10, () => 0);
    const order: string[] = [];
    let release!: () => void;
    const first = gate.run(() => new Promise<string>((r) => (release = () => r("a"))).then((v) => (order.push(v), v)));
    const second = gate.run(async () => (order.push("b"), "b"));
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual([]);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["a", "b"]);
    expect(order).toEqual(["a", "b"]);
  });

  it("keeps going after a failed call", async () => {
    const gate = new LlmGate(10, () => 0);
    await expect(gate.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(gate.run(async () => 1)).resolves.toBe(1);
  });

  it("refuses calls beyond the per-minute cap, then lets them through again", async () => {
    let now = 0;
    const gate = new LlmGate(3, () => now);
    for (let i = 0; i < 3; i++) await gate.run(async () => i);
    await expect(gate.run(async () => 4)).rejects.toThrow(/at most 3/);
    now = 60_001;
    await expect(gate.run(async () => 5)).resolves.toBe(5);
  });
});

describe("BlockRunner change events", () => {
  function setup() {
    const wf: Workflow = emptyWorkflow("w");
    const a = addBlock(wf, { title: "A", mode: "live" });
    const b = addBlock(wf, { title: "B", mode: "live" });
    defineVar(wf, GLOBAL, "text", { io: "input", type: "longtext", initial: "" });
    defineVar(wf, b.id, "text", { initial: "mine" });
    writeComponent(wf, GLOBAL, "items", "dataset", "[]");
    const runner = new BlockRunner(
      { get: () => wf, modules: async () => [], handler: () => async () => null, log() {}, changed() {} },
      {} as HTMLElement,
    );
    const posted = new Map<string, unknown[]>();
    // Stand-ins for running frames: changed() only posts to their windows.
    const blocks = (runner as unknown as { blocks: Map<string, unknown> }).blocks;
    for (const blk of [a, b]) {
      posted.set(blk.id, []);
      blocks.set(blk.id, { id: blk.id, frame: { contentWindow: { postMessage: (m: unknown) => posted.get(blk.id)!.push(m) } } });
    }
    return { wf, a, b, runner, posted };
  }

  it("posts a variable change to the blocks whose name resolves to it", () => {
    const { wf, a, b, runner, posted } = setup();
    runner.changed();
    expect(posted.get(a.id)).toEqual([]);
    setVar(wf, GLOBAL, "text", "helo");
    runner.changed();
    expect(posted.get(a.id)).toEqual([{ type: "api-event", kind: "vars", name: "text", value: "helo" }]);
    // B's own "text" shadows the global one.
    expect(posted.get(b.id)).toEqual([]);
    setVar(wf, b.id, "text", "x");
    runner.changed();
    expect(posted.get(b.id)).toEqual([{ type: "api-event", kind: "vars", name: "text", value: "x" }]);
    expect(posted.get(a.id)).toHaveLength(1);
  });

  it("posts dataset changes and nothing when nothing changed", () => {
    const { wf, a, runner, posted } = setup();
    runner.changed();
    wf.globals.find((c) => c.name === "items")!.content = '["milk"]';
    runner.changed();
    runner.changed();
    expect(posted.get(a.id)).toEqual([{ type: "api-event", kind: "data", name: "items" }]);
  });
});
