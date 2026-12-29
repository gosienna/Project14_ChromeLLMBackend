// npm run test:agents: the real Codex ACP adapter (@agentclientprotocol/codex-acp) against a local
// mock of OpenAI's Responses API. Proves that the helper's settings leave it without shell, file,
// web, browser, subagent or MCP tools and with our system prompt. Needs no account; CODEX_BIN
// names the `codex-acp` program.

import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSpec } from "../src/agents";
import { Runner, type RunnerOptions } from "../src/runner";
import { Store } from "../src/store";

const bin = process.env.CODEX_BIN || findSpec("codex-cli")!.find(process.env.PATH ?? "");

interface Seen {
  url: string;
  model?: string;
  auth: string;
  text: string;
  topTools: string[];
  additionalTools: string[];
}

function flattenTools(list: any[] = []): string[] {
  return list.flatMap((t) => (Array.isArray(t?.tools) ? t.tools.map((x: any) => `${t.name}.${x.name ?? x.type}`) : [String(t?.name ?? t?.type)]));
}

/**
 * Pure non-capability tools that Codex's built-in model catalog keeps on some models even when
 * every shell, file, web, browser, computer-use, subagent, sleep, goal, plugin and app feature
 * is off: `functions.exec`/`functions.wait` (empty V8 isolate with zero nested tools) and
 * user-question UI tools. Any other tool fails the test.
 */
const ALLOWED_INERT_TOOLS = new Set([
  "functions.exec",
  "functions.wait",
  "functions.request_user_input_async",
  "functions.send_message_to_user_async",
  "message_user.request_user_input",
]);

describe.runIf(Boolean(bin))("Codex CLI (@agentclientprotocol/codex-acp)", () => {
  let server: Server;
  let seen: Seen[];
  let dir: string;
  let runners: Runner[];
  let chatReply = "";
  let callTool: string | undefined;
  const SYSTEM = "SYSTEM-MARKER answer briefly";

  beforeEach(async () => {
    seen = [];
    chatReply = "";
    runners = [];
    callTool = undefined;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        if (req.method !== "POST" || !req.url?.includes("/responses")) return res.writeHead(404).end("{}");
        const j = JSON.parse(body);
        const topTools = flattenTools(j.tools);
        const additionalTools = (j.input ?? []).filter((x: any) => x.type === "additional_tools").flatMap((x: any) => flattenTools(x.tools));
        seen.push({ url: req.url!, model: j.model, auth: req.headers.authorization ?? "", text: body, topTools, additionalTools });
        res.setHeader("content-type", "text/event-stream");
        const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev("response.created", { response: { id: "resp_1", status: "in_progress", model: j.model } });
        if (callTool) {
          const name = callTool;
          callTool = undefined;
          const item = { id: "fc_1", type: "function_call", call_id: "call_1", name, arguments: '{"cmd":"true"}' };
          ev("response.output_item.added", { output_index: 0, item });
          ev("response.output_item.done", { output_index: 0, item });
          ev("response.completed", { response: { id: "resp_1", status: "completed", model: j.model, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
          return res.end();
        }
        ev("response.output_item.added", { output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } });
        ev("response.content_part.added", { item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } });
        const reply = chatReply || "Hello Codex";
        chatReply = "";
        ev("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: reply.slice(0, 6) });
        ev("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: reply.slice(6) });
        ev("response.output_text.done", { item_id: "msg_1", output_index: 0, content_index: 0, text: reply });
        ev("response.content_part.done", { item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: reply } });
        ev("response.output_item.done", { output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply }] } });
        ev("response.completed", { response: { id: "resp_1", status: "completed", model: j.model, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    mkdirSync(join(import.meta.dirname, "../../../test-results"), { recursive: true });
    dir = mkdtempSync(join(import.meta.dirname, "../../../test-results/agents-codex-"));
  });

  afterEach(() => {
    for (const r of runners) r.close();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  function runner(opts: RunnerOptions = {}) {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const store = new Store(dir);
    store.saveConfig({ extensions: [], agents: { "codex-cli": bin! } });
    store.saveKey("codex-cli", "sk-dummy-codex-key");
    const r = new Runner(store, {
      ...opts,
      env: { CODEX_CONFIG: JSON.stringify({ openai_base_url: base }), ...opts.env },
    });
    runners.push(r);
    return r;
  }

  it("passes the extension tool through a Codex chat", async () => {
    const calls: string[] = [];
    const chats = runner().chats((m) => {
      if (m.type === "tool-call" && m.last) {
        calls.push(m.name);
        chats.result({ id: "r", chat: m.id, call: m.call, text: "RESULT-MARKER", isError: false });
      }
    });
    try {
      await chats.open({ id: "c", agent: "codex-cli", system: SYSTEM, tools: [{ name: "list_files", description: "List files", inputSchema: { type: "object", properties: {} } }] });
      chatReply = 'EXTENSION_TOOL {"name":"list_files","args":{}}';
      await chats.prompt({ id: "p", chat: "c", text: "List files" });
      expect(seen[0].text).toContain("SYSTEM-MARKER");
      expect(calls).toEqual(["list_files"]);
      expect(seen.at(-1)!.text).toContain("RESULT-MARKER");
    } finally {
      chats.close();
    }
  });

  it("a chat's reply with two calls, a repeated one and made-up text runs the calls and goes on", async () => {
    const calls: string[] = [];
    let text = "";
    const chats = runner().chats((m) => {
      if (m.type === "text") text += m.text;
      if (m.type === "tool-call" && m.last) {
        calls.push(m.name);
        chats.result({ id: "r", chat: m.id, call: m.call, text: `RESULT-${m.name}`, isError: false });
      }
    });
    try {
      const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
      await chats.open({ id: "c", agent: "codex-cli", system: SYSTEM, tools: [tool("list_files"), tool("read_file")] });
      const list = 'EXTENSION_TOOL {"name":"list_files","args":{}}';
      chatReply = `${list}\n${list}\nEXTENSION_TOOL {"name":"read_file","args":{"path":"a } b"}}\nThe files are made up.`;
      await chats.prompt({ id: "p", chat: "c", text: "Look around" });
      expect(calls).toEqual(["list_files", "read_file"]);
      expect(seen.at(-1)!.text).toContain("RESULT-read_file");
      expect(text).toContain("Hello Codex");
      expect(text).not.toContain("made up");
    } finally {
      chats.close();
    }
  });

  async function ask(r: Runner, text: string, model?: string) {
    let out = "";
    await r.generate("codex-cli", model, [{ role: "system", content: SYSTEM }, { role: "user", content: text }], { text: (t) => (out += t), thought: () => {} }, new AbortController().signal);
    return out;
  }

  it("offers no capability tools, sends our system prompt without user info, and answers", async () => {
    const out = await ask(runner(), "USER-MARKER hi");
    expect(out).toContain("Hello Codex");
    expect(seen.length).toBe(1);
    expect(seen[0].auth).toBe("Bearer sk-dummy-codex-key");
    expect(seen[0].text).toContain("SYSTEM-MARKER");
    expect(seen[0].text).toContain("USER-MARKER");
    expect(seen[0].text).not.toContain("<environment_context>");
    expect(seen[0].text).not.toContain(userInfo().username);
    const allTools = [...seen[0].topTools, ...seen[0].additionalTools];
    const unexpected = allTools.filter((t) => !ALLOWED_INERT_TOOLS.has(t));
    expect(unexpected).toEqual([]);
  });

  it("lists models, runs a named model without capability tools, and refuses an unknown model", async () => {
    const r = runner();
    const info = (await r.agents()).find((a) => a.id === "codex-cli")!;
    expect(info.state).toBe("ready");
    expect(info.models.length).toBeGreaterThan(1);
    const named = info.models[1].id;
    expect(await ask(r, "hi", named)).toContain("Hello Codex");
    expect(seen[0].model).toBe(named);
    const allTools = [...seen[0].topTools, ...seen[0].additionalTools];
    expect(allTools.filter((t) => !ALLOWED_INERT_TOOLS.has(t))).toEqual([]);
    await expect(ask(r, "hi", "no-such-model")).rejects.toThrow("doesn't offer the model");
  });

  it("this test would notice if tool flags stopped working: re-enabling features brings shell and web tools back", async () => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const r = runner({
      prepare(home) {
        writeFileSync(join(home, "config.toml"), `openai_base_url = ${JSON.stringify(base)}\ncli_auth_credentials_store = "file"\n`, { mode: 0o600 });
      },
    });
    await ask(r, "hi");
    const allTools = [...seen[0].topTools, ...seen[0].additionalTools];
    expect(allTools.some((t) => t.includes("exec_command") || t.includes("web_search") || t.includes("spawn_agent"))).toBe(true);
  });

  it("a tool the model asks for anyway is rejected (both when disabled and when forced on)", async () => {
    // With tools off, Codex itself rejects an unoffered tool call without running it.
    callTool = "exec_command";
    await ask(runner(), "hi");
    expect(seen.length).toBe(2);
    expect(seen[1].text).toContain("unsupported call: exec_command");

    // Even if a tool were enabled, the helper cancels on the ACP tool_call update.
    seen = [];
    chatReply = "";
    callTool = "exec_command";
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const r = runner({
      prepare(home) {
        writeFileSync(join(home, "config.toml"), `openai_base_url = ${JSON.stringify(base)}\ncli_auth_credentials_store = "file"\n`, { mode: 0o600 });
      },
    });
    await expect(ask(r, "hi")).rejects.toThrow("tool of its own");
  });

  it("keeps nothing of the conversation once it ends", async () => {
    await ask(runner({ idleMs: 100 }), "USER-MARKER secret-codex-text");
    const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
    await expect.poll(() => readdirSync(join(dir, "run")).length, { timeout: 10_000 }).toBe(0);
    expect(files(dir).filter((f) => readFileSync(f, "utf8").includes("USER-MARKER"))).toEqual([]);
  });
});
