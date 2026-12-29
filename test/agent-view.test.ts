import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { AppFs, appPath, applyChanges, filesOf, readLines, replaceOnce, searchFiles } from "../src/ui/agent/app-fs";
import { APP_TOOLS } from "../src/ui/agent/app-tools";
import { agentPrompt, appGuide, CHAT_GUIDE } from "../src/ui/agent/prompt";
import { transcriptText } from "../src/ui/agent/transcript";
import { rememberTurn, TurnRecord, undoCount, undoLast, undoTarget } from "../src/ui/agent/undo";
import { agentAppGuide } from "../src/ui/workflow/block-api";
import { addBlock, emptyWorkflow, GLOBAL, writeComponent, type Workflow } from "../src/ui/workflow/model";
import { getWorkflow, saveMerged, saveWorkflow } from "../src/ui/workflow/store";
import { parseToHelper, type FromHelper, type ToHelper } from "../src/shared/agent-protocol";
import { AGENTS, CHAT_AGENTS, isAgentId } from "../src/shared/agents";
import { serveAgentChats } from "../src/background/agent-chat";
import { forAgent } from "../src/ui/agent/app-session";

function app(): Workflow {
  const wf = emptyWorkflow("Counter");
  writeComponent(wf, GLOBAL, "style.css", "css", "body { color: red }");
  const a = addBlock(wf, { title: "Main" });
  writeComponent(wf, a.id, "index.html", "html", "<p>hi</p>");
  const p = addBlock(wf, { title: "Page helper" });
  writeComponent(wf, p.id, "main.js", "script", "api.log(1)");
  p.location = "page";
  p.page = { matches: ["https://example.com/*"], enabled: true };
  wf.autoRun = true;
  return wf;
}
const content = (wf: Workflow, path: string) => filesOf(wf).texts.get(path);

describe("an app as files", () => {
  it("takes only paths inside the app", () => {
    expect(appPath("./blocks/main/index.html")).toBe("blocks/main/index.html");
    for (const bad of ["../x", "/etc/passwd", "~/.zshrc", "a/../../b", "C:\\x", "a//b", "", 3, "a\0b"]) expect(() => appPath(bad), String(bad)).toThrow();
  });

  it("changes several files at once, and nothing when one is wrong", () => {
    const wf = app();
    const before = JSON.stringify(wf);
    const r = applyChanges(wf, {}, [
      { path: "blocks/main/index.html", content: "<p>new</p>" },
      { path: "globals/util.js", content: "const x = 1;" },
      { path: "blocks/timer/block.json", content: '{ "title": "Timer", "mode": "once" }' },
      { path: "blocks/timer/main.js", content: "return 1" },
    ]);
    expect(r.wf.blocks.map((b) => b.title)).toEqual(["Main", "Page helper", "Timer"]);
    expect(content(r.wf, "blocks/main/index.html")).toBe("<p>new</p>");
    expect(JSON.stringify(wf)).toBe(before);
    expect(() => applyChanges(wf, {}, [{ path: "globals/a.js", content: "1" }, { path: "app.json", content: "{ not json" }])).toThrow("Nothing was saved");
    for (const path of ["README.md", ".runs/x.json", "files/logo.png", "other/x.js", "blocks/x.js", "package.json"]) expect(() => applyChanges(wf, {}, [{ path, content: "x" }]), path).toThrow();
    expect(() => applyChanges(wf, {}, [{ path: "app.json", delete: true }])).toThrow("can't be deleted");
  });

  it("can't change trust, auto-run, or switch a page block on, and changed code switches it off", () => {
    const wf = app();
    const appJson = JSON.parse(content(wf, "app.json")!);
    const tryIt = (json: object) => {
      try {
        return applyChanges(wf, {}, [{ path: "app.json", content: JSON.stringify({ ...appJson, ...json }) }]).wf;
      } catch {
        return wf;
      }
    };
    expect(tryIt({ autoRun: false }).autoRun).toBe(true);
    expect(tryIt({ untrusted: false }).untrusted).toBe(wf.untrusted);
    const changed = applyChanges(wf, {}, [{ path: "blocks/page-helper/main.js", content: "api.log(2)" }]);
    expect(changed.switchedOff).toEqual(["Page helper"]);
    expect(changed.wf.blocks[1].page!.enabled).toBe(false);
    // A global component is part of its code too; another block's file isn't.
    expect(applyChanges(wf, {}, [{ path: "globals/style.css", content: "a{}" }]).switchedOff).toEqual(["Page helper"]);
    expect(applyChanges(wf, {}, [{ path: "blocks/main/index.html", content: "x" }]).switchedOff).toEqual([]);
    const off = app();
    off.blocks[1].page!.enabled = false;
    expect(() => {
      const json = JSON.parse(content(off, "blocks/page-helper/block.json")!);
      const r = applyChanges(off, {}, [{ path: "blocks/page-helper/block.json", content: JSON.stringify({ ...json, page: { ...json.page, enabled: true } }) }]);
      if (r.wf.blocks[1].page!.enabled) throw new Error("switched on");
    }).not.toThrow("switched on");
  });

  it("doesn't let the agent add modules or skills", () => {
    const wf = app();
    const appJson = JSON.parse(content(wf, "app.json")!);
    expect(() => applyChanges(wf, {}, [{ path: "app.json", content: JSON.stringify({ ...appJson, modules: [{ name: "lodash", version: "4", urls: ["https://x.example/l.js"], global: "_" }] }) }])).toThrow(/Nothing was saved/);
    const block = JSON.parse(content(wf, "blocks/main/block.json")!);
    expect(() => applyChanges(wf, {}, [{ path: "blocks/main/block.json", content: JSON.stringify({ ...block, skills: ["secret-skill"] }) }])).toThrow(/Nothing was saved/);
  });

  it("replaces text only when it is there exactly once; reads and searches", () => {
    expect(replaceOnce("a b c", "b", "x", "f")).toBe("a x c");
    expect(() => replaceOnce("a b b", "b", "x", "f")).toThrow("more than once");
    expect(() => replaceOnce("a", "z", "x", "f")).toThrow("isn't in the file");
    expect(replaceOnce("a", "a", "$&$1", "f")).toBe("$&$1");
    expect(readLines("1\n2\n3", 2, 1)).toBe("2\n[lines 2-2 of 3]");
    expect(searchFiles(filesOf(app()), "COLOR")).toBe("globals/style.css:1: body { color: red }");
  });

  it("reads and saves through the store, keeping what the user changed meanwhile", async () => {
    const wf = await saveWorkflow(app());
    const fs = new AppFs(wf.id, { get: getWorkflow, saveMerged });
    expect(await fs.read("blocks/main/index.html")).toBe("<p>hi</p>");
    const mine = (await getWorkflow(wf.id))!;
    writeComponent(mine, GLOBAL, "style.css", "css", "body { color: blue }");
    await saveWorkflow(mine);
    await fs.write(() => [{ path: "blocks/main/index.html", content: "<p>agent</p>" }]);
    const now = (await getWorkflow(wf.id))!;
    expect(content(now, "globals/style.css")).toContain("blue");
    expect(content(now, "blocks/main/index.html")).toBe("<p>agent</p>");
    expect(await fs.blockId("blocks/main/")).toBe(wf.blocks[0].id);
    await saveWorkflow({ ...now, untrusted: true });
    await expect(fs.read("app.json")).rejects.toThrow("allow its scripts");
  });
});

describe("undo", () => {
  it("takes back the agent's changes of a turn, not the user's, and leaves page blocks off", async () => {
    const wf = await saveWorkflow(app());
    const turn = new TurnRecord("make it green");
    const fs = new AppFs(wf.id, { get: getWorkflow, saveMerged }, {}, (b, a) => turn.wrote(b, a));
    await fs.write(() => [{ path: "blocks/main/index.html", content: "<p>one</p>" }]);
    // The user edits between two writes of the agent.
    const mine = (await getWorkflow(wf.id))!;
    mine.description = "by the user";
    await saveWorkflow(mine);
    await fs.write(() => [{ path: "globals/style.css", content: "body { color: green }" }, { path: "globals/new.js", content: "1" }]);
    await rememberTurn(wf.id, turn.result!);
    expect(await undoCount(wf.id)).toBe(1);
    expect(await undoLast(wf.id)).toBe("make it green");
    const now = (await getWorkflow(wf.id))!;
    expect(content(now, "blocks/main/index.html")).toBe("<p>hi</p>");
    expect(content(now, "globals/style.css")).toContain("red");
    expect(content(now, "globals/new.js")).toBeUndefined();
    expect(now.description).toBe("by the user");
    expect(now.blocks[1].page!.enabled).toBe(false);
    expect(await undoLast(wf.id)).toBeNull();
  });

  it("keeps ten turns", async () => {
    const wf = await saveWorkflow(app());
    for (let i = 0; i < 12; i++) await rememberTurn(wf.id, { time: i, label: String(i), before: wf, after: wf });
    expect(await undoCount(wf.id)).toBe(10);
    expect(undoTarget({ time: 0, label: "", before: wf, after: wf }).blocks[1].page!.enabled).toBe(true);
  });
});

describe("what an agent is told", () => {
  it.each(CHAT_AGENTS.map((a) => a.id))("%s: names every offered tool, no other, and how to call them", (agent) => {
    const text = agentPrompt({ agent, tools: APP_TOOLS, guide: appGuide({ name: "Counter", description: "" }, "REF") });
    for (const t of APP_TOOLS) expect(text).toContain(`- ${t.name}(`);
    expect(text).toContain({ antigravity: '"ServerName":"browser","ToolName":"list_files"', "codex-cli": 'EXTENSION_TOOL {"name":"list_files","args":{}}' , "claude-code": "mcp__browser__list_files", "grok-cli": '"tool_name":"browser__list_files"' }[agent]!);
    expect(agentPrompt({ agent, tools: APP_TOOLS.slice(0, 1), guide: "" })).not.toContain("run_app");
    expect(agentPrompt({ agent, tools: [], guide: CHAT_GUIDE })).toContain("You have no tools");
  });

  it("has a guide to the app format that never sends the agent to the disk or the user to run things", () => {
    const g = agentAppGuide();
    expect(g).toContain("block.json");
    expect(g).toContain("api.llm");
    expect(g).not.toContain(".runs/");
    expect(g.length).toBeLessThan(200_000);
  });

  it("turns advice for test files into advice for run_app", () => {
    expect(forAgent('Tool "x" was called but not mocked. Add t.mock.tool("x", result) before it, or t.real("tool") to run it')).toBe('Tool "x" was called but not mocked. Call run_app with real: ["tool"] to ask the user to allow it');
    expect(forAgent('tabs are real browser tabs. Use t.real("tabs") to allow it')).toBe('tabs are real browser tabs. Call run_app with real: ["tabs"] to ask the user to allow it');
  });

  it("continues a chat from a transcript that keeps the newest turns", () => {
    expect(transcriptText([])).toBe("");
    const t = transcriptText([{ role: "user", text: "hello" }, { role: "agent", text: "hi", calls: [{ name: "read_file", args: { path: "a" }, text: "body", isError: false }] }]);
    expect(t).toContain('(called read_file {"path":"a"} → body)');
    const long = transcriptText([{ role: "user", text: "OLD" }, { role: "agent", text: "x".repeat(70_000) }, { role: "user", text: "NEW" }]);
    expect(long).toContain("NEW");
    expect(long).not.toContain("OLD");
  });
});

describe("the worker's agent-chat port", () => {
  function setup(why: string | null = null) {
    const got: FromHelper[] = [];
    let onMessage!: (m: unknown) => void;
    let onDisconnect!: () => void;
    const port = { postMessage: (m: FromHelper) => void got.push(m), onMessage: { addListener: (f: typeof onMessage) => (onMessage = f) }, onDisconnect: { addListener: (f: typeof onDisconnect) => (onDisconnect = f) } };
    const link = { request: vi.fn(async (_m: ToHelper, _on: (r: FromHelper) => void) => {}), abort: vi.fn(), post: vi.fn() };
    serveAgentChats(port as never, link as never, async () => why);
    return { got, link, say: (m: unknown) => onMessage(m), leave: () => onDisconnect() };
  }
  const open = (id: string, more = {}) => ({ type: "chat-open", id, agent: "grok-cli", system: "s", tools: [], ...more });

  it("passes only chat messages, for its own chats, and only for agents with a chat", async () => {
    const a = setup();
    const b = setup();
    a.say(open("c1"));
    await vi.waitFor(() => expect(a.link.request).toHaveBeenCalledTimes(1));
    a.say({ type: "generate", id: "g", agent: "grok-cli", messages: [{ role: "user", content: "x" }] });
    a.say({ type: "agents", id: "x" });
    a.say(open("c2", { command: "sh" }));
    a.say(open("c3", { agent: "unknown-cli" }));
    b.say(open("c1"));
    b.say({ type: "chat-prompt", id: "p", chat: "c1", text: "hi" });
    b.say({ type: "tool-result", id: "r", chat: "c1", call: "c", text: "", isError: false });
    b.say({ type: "chat-close", id: "z", chat: "c1" });
    b.say({ type: "abort", id: "z", target: "p" });
    expect(a.link.request).toHaveBeenCalledTimes(1);
    expect(b.link.request).not.toHaveBeenCalled();
    expect(b.link.post).not.toHaveBeenCalled();
    expect(b.link.abort).not.toHaveBeenCalled();
    expect(b.got.every((m) => m.type === "error")).toBe(true);
    a.leave();
    expect(a.link.post).toHaveBeenCalledWith(expect.objectContaining({ type: "chat-close", chat: "c1" }));
  });

  it("refuses while agents are off", async () => {
    const a = setup("Local agents are off");
    a.say(open("off"));
    await vi.waitFor(() => expect(a.got).toEqual([{ type: "error", id: "off", name: "NotAllowedError", message: "Local agents are off" }]));
    expect(a.link.request).not.toHaveBeenCalled();
  });
});

it("Antigravity is never a backend", () => {
  expect(AGENTS.some((a) => a.id === "antigravity")).toBe(false);
  expect(isAgentId("antigravity")).toBe(false);
  expect(parseToHelper({ type: "chat-open", id: "1", agent: "antigravity", system: "", tools: APP_TOOLS })).not.toBeNull();
});
