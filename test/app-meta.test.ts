import { describe, expect, it } from "vitest";
import { appEntryBlock, appIcon, isAppIcon } from "../src/ui/workflow/app-meta";
import { emptyWorkflow, mergeWorkflow, type Block, type Workflow } from "../src/ui/workflow/model";
import { exportWorkflow, importWorkflow } from "../src/ui/workflow/portable";

let n = 0;
const block = (patch: Partial<Block>): Block => ({ id: `b${++n}`, title: "B", instruction: "", position: { x: 0, y: 0 }, components: [], ...patch } as Block);
const html = { id: "h", name: "index.html", kind: "html" as const, content: "<p>hi</p>", updatedAt: 0 };
const main = { id: "m", name: "main.js", kind: "script" as const, content: "return 1", updatedAt: 0 };
const wfWith = (blocks: Block[], patch: Partial<Workflow> = {}): Workflow => ({ ...emptyWorkflow(), name: "Notes", blocks, edges: [], ...patch });

describe("isAppIcon / appIcon", () => {
  it("takes short emoji or letters only", () => {
    expect(isAppIcon("📝")).toBe(true);
    expect(isAppIcon("AB")).toBe(true);
    expect(isAppIcon("👩‍💻")).toBe(true);
    for (const bad of ["", "toolong", "<b>", "a b", 3, null]) expect(isAppIcon(bad)).toBe(false);
  });

  it("falls back to the name's first letter", () => {
    expect(appIcon({ name: "notes", app: { icon: "📝" } })).toBe("📝");
    expect(appIcon({ name: " notes" })).toBe("N");
    expect(appIcon({ name: "" })).toBe("·");
  });
});

describe("appEntryBlock", () => {
  it("prefers the chosen block, then a UI, then I/O, then code; never a page block", () => {
    const script = block({ title: "Script", components: [main] });
    const io = block({ title: "IO", components: [main], vars: [{ id: "v", name: "x", kind: "persistent", initial: null, description: "", io: "input" } as never] });
    const ui = block({ title: "UI", components: [html] });
    const page = block({ title: "Page", components: [html], location: "page", page: { matches: [] } });
    expect(appEntryBlock(wfWith([page, script, io, ui]))?.title).toBe("UI");
    expect(appEntryBlock(wfWith([page, script, io]))?.title).toBe("IO");
    expect(appEntryBlock(wfWith([page, script]))?.title).toBe("Script");
    expect(appEntryBlock(wfWith([page]))).toBeNull();
    expect(appEntryBlock(wfWith([script, ui], { app: { mainBlock: script.id } }))?.title).toBe("Script");
    // A chosen block that is gone, or a page block, falls back.
    expect(appEntryBlock(wfWith([script, ui, page], { app: { mainBlock: page.id } }))?.title).toBe("UI");
  });
});

describe("workflow.app in files", () => {
  it("round-trips with the main block mapped to its new id", () => {
    const ui = block({ title: "UI", components: [html] });
    const other = block({ title: "Other", components: [main] });
    const file = exportWorkflow(wfWith([ui, other], { app: { icon: "📝", mainBlock: other.id } }));
    expect(file.workflow.app).toEqual({ icon: "📝", mainBlock: other.id });
    const back = importWorkflow(JSON.stringify(file));
    const mapped = back.blocks.find((b) => b.title === "Other")!;
    expect(mapped.id).not.toBe(other.id);
    expect(back.app).toEqual({ icon: "📝", mainBlock: mapped.id });
  });

  it("refuses bad app metadata", () => {
    const file = exportWorkflow(wfWith([block({ components: [main] })]));
    const withApp = (app: unknown) => JSON.stringify({ ...file, workflow: { ...file.workflow, app } });
    expect(() => importWorkflow(withApp({ icon: "<script>" }))).toThrow(/icon/);
    expect(() => importWorkflow(withApp({ mainBlock: "nope" }))).toThrow(/mainBlock/);
    expect(() => importWorkflow(withApp({ extra: 1 }))).toThrow();
    expect(importWorkflow(withApp({})).app).toBeUndefined();
  });

  it("merges like the other workflow fields", () => {
    const base = wfWith([]);
    const local = { ...base, app: { icon: "📝" } };
    expect(mergeWorkflow(base, local, base).app).toEqual({ icon: "📝" });
  });
});
