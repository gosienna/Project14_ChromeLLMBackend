import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseFromHelper, parseToHelper, type AgentTool, type FromHelper } from "../../../src/shared/agent-protocol";
import { AgentChats } from "../src/agent-chat";
import { findSpec } from "../src/agents";
import { McpServer } from "../src/mcp";
import { Runner, type RunnerOptions } from "../src/runner";
import { Store } from "../src/store";

const FAKE = join(import.meta.dirname, "../../../test/fake-acp-agent.mjs");
const TOOLS: AgentTool[] = [{ name: "read_file", description: "Read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }];
const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).reverse().forEach((f) => f()));

function setup(opts: RunnerOptions = {}, onCall?: (m: Extract<FromHelper, { type: "tool-call" }>, chats: AgentChats) => void) {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-"));
  const store = new Store(dir);
  store.saveConfig({ extensions: [], agents: { "grok-cli": FAKE } });
  store.saveKey("grok-cli", "xai-test-key");
  const runner = new Runner(store, opts);
  const got: FromHelper[] = [];
  const chats: AgentChats = runner.chats((m) => {
    // Everything the helper says passes the extension's strict check.
    expect(parseFromHelper(JSON.parse(JSON.stringify(m)))).toEqual(m);
    got.push(m);
    if (m.type === "tool-call" && m.last) onCall?.(m, chats);
  });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => (chats.close(), runner.close()));
  const open = (id = "chat", more = {}) => chats.open({ id, agent: "grok-cli", system: "SYSTEM", tools: TOOLS, ...more });
  const text = (id: string) => got.filter((m) => m.type === "text" && m.id === id).map((m) => (m as { text: string }).text).join("");
  return { dir, store, runner, chats, got, open, text };
}

describe("chat protocol", () => {
  const open = { type: "chat-open", id: "1", agent: "grok-cli", system: "s", tools: TOOLS };
  it("accepts only known fields, tools and sizes", () => {
    expect(parseToHelper(open)).toEqual(open);
    for (const extra of [{ command: "sh" }, { cwd: "/" }, { env: {} }, { mcpServers: [] }, { model: "--yolo" }]) expect(parseToHelper({ ...open, ...extra })).toBeNull();
    for (const tools of [[{ ...TOOLS[0], name: "a b" }], [TOOLS[0], TOOLS[0]], [{ ...TOOLS[0], command: "x" }], [{ ...TOOLS[0], inputSchema: "x" }], "x"]) expect(parseToHelper({ ...open, tools })).toBeNull();
    const result = { type: "tool-result", id: "1", chat: "c", call: "c1", text: "x", isError: false };
    expect(parseToHelper(result)).toEqual(result);
    expect(parseToHelper({ ...result, path: "/etc" })).toBeNull();
    const prompt = { type: "chat-prompt", id: "1", chat: "c", text: "hi" };
    expect(parseToHelper(prompt)).toEqual(prompt);
    expect(parseToHelper({ ...prompt, images: [{ mimeType: "text/html", data: "aa" }] })).toBeNull();
    expect(parseToHelper({ type: "chat-close", id: "1", chat: "../x" })).toBeNull();
  });
});

describe("MCP server", () => {
  const post = (url: string, headers: Record<string, string>, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }, method = "POST") =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const u = new URL(url);
      const req = request({ host: "127.0.0.1", port: u.port, path: u.pathname, method, headers }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
      });
      req.on("error", reject);
      req.end(method === "POST" ? JSON.stringify(body) : undefined);
    });

  it("answers only the token of an open chat, never a web page, and only offered tools", async () => {
    const mcp = new McpServer();
    cleanup.push(() => mcp.close());
    const calls: unknown[] = [];
    const a = await mcp.serve({ tools: TOOLS, call: async (name, args) => (calls.push([name, args]), { text: "ok", isError: false }) });
    const b = await mcp.serve({ tools: [], call: async () => ({ text: "", isError: false }) });
    const auth = { [a.entry.headers[0].name]: a.entry.headers[0].value };
    expect(new URL(a.entry.url).hostname).toBe("127.0.0.1");
    expect((await post(a.entry.url, auth)).body.result.tools).toEqual(TOOLS);
    await a.listed;
    expect((await post(a.entry.url, { Authorization: b.entry.headers[0].value })).body.result.tools).toEqual([]);
    expect((await post(a.entry.url, {})).status).toBe(401);
    expect((await post(a.entry.url, { Authorization: `Bearer ${"0".repeat(64)}` })).status).toBe(401);
    expect((await post(a.entry.url, { ...auth, Origin: "https://evil.example" })).status).toBe(403);
    expect((await post(a.entry.url, { ...auth, Host: "evil.example" })).status).toBe(403);
    expect((await post(a.entry.url, auth, null, "GET")).status).toBe(405);
    const call = (name: string, args: unknown) => post(a.entry.url, auth, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
    expect((await call("read_file", { path: "x" })).body.result).toEqual({ content: [{ type: "text", text: "ok" }], isError: false });
    expect((await call("run_command", {})).body.error.message).toBe("Unknown tool");
    expect(calls).toEqual([["read_file", { path: "x" }]]);
    a.close();
    expect((await post(a.entry.url, auth)).status).toBe(401);
  });
});

describe("agent chats", () => {
  it("opens with our prompt, answers, and passes tool calls to the page and back", async () => {
    const { chats, open, got, text } = setup({}, (m, c) => c.result({ id: "r", chat: m.id, call: m.call, text: "content of a.txt", isError: false }));
    await open();
    expect(got[0]).toMatchObject({ type: "chat-opened", id: "chat", model: "fake-1", models: [{ id: "fake-1" }, { id: "fake-2" }] });
    await chats.prompt({ id: "p1", chat: "chat", text: "hello" });
    expect(text("p1")).toContain("system<SYSTEM> prompt<hello>");
    await chats.prompt({ id: "p2", chat: "chat", text: 'CALL read_file {"path":"a.txt"}' });
    expect(got.find((m) => m.type === "tool-call")).toEqual({ type: "tool-call", id: "chat", call: "c1", name: "read_file", args: '{"path":"a.txt"}', last: true });
    expect(text("p2")).toBe("Calling read_file. RESULT<content of a.txt> ");
    expect(got.at(-1)).toEqual({ type: "done", id: "p2" });
  });

  it("a tool of the agent's own ends the turn and the chat", async () => {
    const { chats, open, got, text } = setup();
    await open();
    await expect(chats.prompt({ id: "p", chat: "chat", text: "TOOL" })).rejects.toThrow("tool of its own (run_terminal_command)");
    await expect.poll(() => got.at(-1)?.type).toBe("chat-ended");
    expect(text("p")).toBe("before ");
    await expect(chats.prompt({ id: "q", chat: "chat", text: "hi" })).rejects.toThrow("has ended");
  });

  it("a call that never says what it is counts as not ours", async () => {
    const { chats, open } = setup();
    await open();
    await expect(chats.prompt({ id: "p", chat: "chat", text: "TOOL NAMELESS" })).rejects.toThrow("tool of its own");
  });

  it("a permission for anything unknown is refused and ends the chat", async () => {
    const { chats, open, text } = setup();
    await open();
    await expect(chats.prompt({ id: "p", chat: "chat", text: "PERMISSION" })).rejects.toThrow("tool of its own");
    expect(text("p")).not.toContain("selected");
  });

  it("stops during a tool call; the chat goes on", async () => {
    const { chats, open, got, text } = setup({}, (_m, c) => c.cancel("p"));
    await open();
    await expect(chats.prompt({ id: "p", chat: "chat", text: "CALL read_file {}" })).rejects.toMatchObject({ kind: "AbortError" });
    await chats.prompt({ id: "q", chat: "chat", text: "again" });
    expect(text("q")).toContain("prompt<again>");
    expect(got.some((m) => m.type === "chat-ended")).toBe(false);
  });

  it("a slow call says it still runs, and its result comes with wait_for_result", async () => {
    const { chats, open, got, text } = setup({ callMs: 100 }, (m, c) => void setTimeout(() => c.result({ id: "r", chat: m.id, call: m.call, text: "late", isError: false }), 250));
    await open();
    await chats.prompt({ id: "p", chat: "chat", text: 'CALL read_file {}\nCALL wait_for_result {"call":"c1"}\nCALL wait_for_result {"call":"c1"}\nCALL wait_for_result {"call":"c1"}' });
    const results = text("p").match(/RESULT<[^>]{0,13}/g)!;
    expect(results[0]).toBe("RESULT<Still running");
    // Given out once, however many waits it took on this machine.
    expect(results.filter((r) => r === "RESULT<late")).toHaveLength(1);
    expect(results.at(-1)).toBe("RESULT<ERROR No call");
    // The page gets the call once, and never the waiting.
    expect(got.filter((m) => m.type === "tool-call").length).toBe(1);
  });

  it("keeps a slow call's result that comes while the agent isn't waiting for it", async () => {
    // The second call takes longer than what is left of the first one.
    const { chats, open, text } = setup({ callMs: 100 }, (m, c) => void setTimeout(() => c.result({ id: "r", chat: m.id, call: m.call, text: `late ${m.call}`, isError: false }), m.call === "c1" ? 130 : 90));
    await open();
    await chats.prompt({ id: "p", chat: "chat", text: 'CALL read_file {}\nCALL read_file {}\nCALL wait_for_result {"call":"c1"}' });
    expect(text("p")).toContain("RESULT<late c1");
  });

  it("kills an agent that doesn't stop, and leaves no folder", async () => {
    const { chats, open, got, dir } = setup({ cancelMs: 100 });
    await open();
    const p = chats.prompt({ id: "p", chat: "chat", text: "HANG DEAF" });
    setTimeout(() => chats.cancel("p"), 50);
    await expect(p).rejects.toMatchObject({ kind: "AbortError" });
    await expect.poll(() => got.at(-1)?.type).toBe("chat-ended");
    expect(readdirSync(join(dir, "run"))).toEqual([]);
  });

  it("refuses an agent without a chat, a second chat with the same id, and an unknown model", async () => {
    const { chats, open } = setup();
    await expect(chats.open({ id: "x", agent: "unknown-cli", system: "", tools: [] })).rejects.toThrow("no chat of its own");
    await expect(open("y", { model: "nope" })).rejects.toThrow("doesn't offer the model nope");
    await open();
    await expect(open()).rejects.toThrow("open already");
  });

  it("closing ends the agent", async () => {
    const { chats, open, dir } = setup();
    await open();
    chats.closeChat("chat");
    await expect.poll(() => readdirSync(join(dir, "run")).length, { timeout: 5000 }).toBe(0);
  });
});

describe("Antigravity", () => {
  const spec = findSpec("antigravity")!;

  it("is never a plain model", async () => {
    const { runner } = setup();
    await expect(runner.generate("antigravity", undefined, [{ role: "user", content: "x" }], { text: () => {}, thought: () => {} }, new AbortController().signal)).rejects.toThrow("its terms allow only a chat of its own");
  });

  it("keeps a sign-in only when it works from the helper's own folder, and brings back only its files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const signIn = join(dir, "sign-in");
    const home = join(dir, "home");
    mkdirSync(signIn);
    mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true });
    // Stands in for `agy login --status`.
    const bin = join(dir, "agy");
    writeFileSync(bin, '#!/bin/sh\ntest -f "$HOME/.gemini/antigravity-cli/token.json"\n');
    chmodSync(bin, 0o755);
    const login = () => spec.loginCommand!(bin, signIn, home, false).afterSuccess!();
    await login();
    expect(spec.account(signIn)).toBeUndefined();
    writeFileSync(join(home, ".gemini/antigravity-cli/token.json"), "one");
    await login();
    expect(spec.account(signIn)).toBe("google");
    const cred = { dir: signIn, file: join(signIn, "auth.json"), account: "google" };
    const run = join(dir, "run");
    mkdirSync(run);
    spec.prepare(run, cred, undefined, "SYSTEM");
    const token = join(run, ".gemini/antigravity-cli/token.json");
    expect(readFileSync(token, "utf8")).toBe("one");
    writeFileSync(token, "two");
    writeFileSync(join(run, ".gemini/antigravity-cli/conversation.db"), "secret");
    spec.cleanup!(run, cred);
    expect(readFileSync(join(signIn, "home/.gemini/antigravity-cli/token.json"), "utf8")).toBe("two");
    expect(existsSync(join(signIn, "home/.gemini/antigravity-cli/conversation.db"))).toBe(false);
  });

  it("knows our calls from its own", () => {
    const ours = (call: Record<string, unknown>) => spec.chat!.ours(call);
    expect(ours({ rawInput: { ServerName: "browser", ToolName: "x" } })).toBe("ours");
    expect(ours({ rawInput: { ServerName: "other", ToolName: "x" } })).toBe("no");
    expect(ours({ title: "ls", rawInput: { CommandLine: "ls" } })).toBe("no");
    expect(ours({ title: "ls" })).toBe("unknown");
    const grok = (name: string, rawInput: object) => findSpec("grok-cli")!.chat!.ours({ _meta: { "x.ai/tool": { name } }, rawInput });
    expect(grok("use_tool", { tool_name: "browser__a" })).toBe("ours");
    expect(grok("use_tool", { tool_name: "browser__a", tool_input_file: "/etc/passwd" })).toBe("no");
    expect(grok("use_tool", { tool_name: "other__a" })).toBe("no");
    expect(grok("read_file", {})).toBe("no");
  });
});
