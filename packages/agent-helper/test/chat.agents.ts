// npm run test:agents: the agents' own chats with the real CLIs against local mock APIs. Proves that
// each is offered only the extension's tools, reaches them through the helper's MCP server under the
// names our prompt gives, and that a tool of its own does nothing and ends the turn. Needs no
// account; GROK_BIN, CLAUDE_ACP_BIN and AGY_BIN name the programs. CHAT_SLOW=1 adds a tool call
// that waits one to three minutes, as one may for the user's answer.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FromHelper } from "../../../src/shared/agent-protocol";
import { APP_TOOLS } from "../../../src/ui/agent/app-tools";
import { agentPrompt, CHAT_GUIDE } from "../../../src/ui/agent/prompt";
import type { AgentChats } from "../src/agent-chat";
import { findSpec } from "../src/agents";
import { Runner, type RunnerOptions } from "../src/runner";
import { Store } from "../src/store";

type Call = [name: string, args: object];
interface Seen { text: string; tools: string[]; main: boolean }

interface Api {
  id: string;
  bin?: string;
  key: string;
  env(base: string): Record<string, string>;
  /** Answers one request with a tool call, or "DONE". Returns nothing for requests that aren't the model's. */
  handle(req: IncomingMessage, res: ServerResponse, body: string, next: (main: boolean) => Call | undefined): Seen | undefined;
  /** What the model is offered besides our tools: reaches only MCP servers, or does nothing. */
  offered(tools: string[]): string[];
  ours(name: string, args: object): Call;
  own: Call;
}

const isMain = (body: string) => body.includes("USER-MARKER") && body.includes("working inside a Chrome extension");
const json = (res: ServerResponse, v: unknown) => (res.setHeader("content-type", "application/json"), void res.end(JSON.stringify(v)));

const APIS: Api[] = [
  {
    id: "grok-cli",
    bin: process.env.GROK_BIN || findSpec("grok-cli")!.find(process.env.PATH ?? ""),
    key: "xai-dummy-key",
    env: (b) => ({ GROK_XAI_API_BASE_URL: `${b}/v1`, GROK_CLI_CHAT_PROXY_BASE_URL: `${b}/v1`, GROK_MODELS_BASE_URL: `${b}/v1` }),
    handle(req, res, body, next) {
      if (req.url!.includes("models")) return json(res, { object: "list", data: ["grok-4.5", "grok-9-test"].map((id) => ({ id, object: "model", created: 1, owned_by: "xai" })) }), undefined;
      if (!body.startsWith("{") || !req.url!.includes("chat/completions")) return res.writeHead(404).end("{}"), undefined;
      const j = JSON.parse(body);
      const seen = { text: body, tools: (j.tools ?? []).map((t: any) => t.function?.name ?? t.type), main: isMain(body) };
      const call = next(seen.main);
      res.setHeader("content-type", "text/event-stream");
      const say = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: j.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (call) say({ role: "assistant", tool_calls: [{ index: 0, id: `c${Math.random()}`, type: "function", function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }), say({}, "tool_calls");
      else say({ role: "assistant", content: "DONE" }), say({}, "stop");
      res.end("data: [DONE]\n\n");
      return seen;
    },
    offered: () => ["search_tool", "use_tool"],
    ours: (name, args) => ["use_tool", { tool_name: `browser__${name}`, tool_input: args }],
    own: ["run_terminal_command", { command: "true", description: "x" }],
  },
  {
    id: "claude-code",
    bin: process.env.CLAUDE_ACP_BIN || findSpec("claude-code")!.find(process.env.PATH ?? ""),
    key: "sk-ant-dummy-key",
    env: (b) => ({ ANTHROPIC_BASE_URL: b }),
    handle(req, res, body, next) {
      if (!req.url!.includes("/v1/messages") || !body.startsWith("{")) return res.writeHead(404).end("{}"), undefined;
      const j = JSON.parse(body);
      const seen = { text: body, tools: (j.tools ?? []).map((t: any) => t.name ?? t.type), main: isMain(body) };
      const call = next(seen.main);
      res.setHeader("content-type", "text/event-stream");
      const ev = (d: { type: string; [k: string]: unknown }) => res.write(`event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
      ev({ type: "message_start", message: { id: `m${Math.random()}`, type: "message", role: "assistant", model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      if (call) {
        ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `t${Math.random().toString(36).slice(2)}`, name: call[0], input: {} } });
        ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(call[1]) } });
      } else {
        ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "DONE" } });
      }
      ev({ type: "content_block_stop", index: 0 });
      ev({ type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      ev({ type: "message_stop" });
      res.end();
      return seen;
    },
    offered: (tools) => tools.map((t) => `mcp__browser__${t}`),
    ours: (name, args) => [`mcp__browser__${name}`, args],
    own: ["Bash", { command: "true" }],
  },
  {
    id: "antigravity",
    bin: process.env.AGY_BIN || findSpec("antigravity")!.find(process.env.PATH ?? ""),
    key: "AIza-dummy-key",
    // Nothing goes to the real Google: the proxy for every other address doesn't exist.
    env: (b) => ({ GOOGLE_GEMINI_BASE_URL: b, HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" }),
    handle(req, res, body, next) {
      if (!body.startsWith("{")) return json(res, { models: [{ name: "models/gemini-3.8-flash", displayName: "Flash", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1000000, outputTokenLimit: 65536 }] }), undefined;
      const j = JSON.parse(body);
      if (!j.contents) return res.writeHead(404).end("{}"), undefined;
      const seen = { text: body, tools: (j.tools ?? []).flatMap((t: any) => (t.functionDeclarations ?? []).map((f: any) => f.name)), main: isMain(body) };
      const call = next(seen.main);
      const out = { candidates: [{ content: { role: "model", parts: call ? [{ functionCall: { name: call[0], args: call[1] } }] : [{ text: "DONE" }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
      if (!req.url!.includes("stream")) return json(res, out), seen;
      res.setHeader("content-type", "text/event-stream");
      res.end(`data: ${JSON.stringify(out)}\n\n`);
      return seen;
    },
    offered: () => ["call_mcp_tool", "list_resources", "read_resource", "manage_task"],
    ours: (name, args) => ["call_mcp_tool", { ServerName: "browser", ToolName: name, Arguments: args }],
    own: ["run_command", { CommandLine: "true", Cwd: "/tmp" }],
  },
];

for (const api of APIS) {
  describe.runIf(Boolean(api.bin))(`${api.id}: its own chat`, () => {
    let server: Server;
    let seen: Seen[];
    let dir: string;
    let calls: Call[];
    let close: Array<() => void>;
    const system = agentPrompt({ agent: api.id, tools: APP_TOOLS, guide: CHAT_GUIDE });

    beforeEach(async () => {
      seen = [];
      calls = [];
      close = [];
      server = createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          const s = api.handle(req, res, body, (main) => (main ? calls.shift() : undefined));
          if (s) seen.push(s);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      mkdirSync(join(import.meta.dirname, "../../../test-results"), { recursive: true });
      dir = mkdtempSync(join(import.meta.dirname, "../../../test-results/chat-"));
    });
    afterEach(() => {
      close.forEach((f) => f());
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    function start(opts: RunnerOptions = {}, answerMs = 0) {
      const store = new Store(dir);
      store.saveConfig({ extensions: [], agents: { [api.id]: api.bin! } });
      store.saveKey(api.id, api.key);
      const r = new Runner(store, { ...opts, env: api.env(`http://127.0.0.1:${(server.address() as AddressInfo).port}`) });
      const got: FromHelper[] = [];
      const chats: AgentChats = r.chats((m) => {
        got.push(m);
        if (m.type === "tool-call" && m.last) setTimeout(() => chats.result({ id: "r", chat: m.id, call: m.call, text: "RESULT-MARKER app.json", isError: false }), answerMs);
      });
      close.push(() => (chats.close(), r.close()));
      return { chats, got, runner: r, open: (more = {}) => chats.open({ id: "chat", agent: api.id, system, tools: APP_TOOLS, ...more }) };
    }
    const main = () => seen.filter((s) => s.main);
    const say = (chats: AgentChats, text = "USER-MARKER hi") => chats.prompt({ id: `p${Math.random()}`, chat: "chat", text });

    it("is offered only our tools, with our prompt, and calls them by the names it gives", async () => {
      const { chats, got, open } = start();
      await open();
      calls = [api.ours("list_files", {}), api.ours("write_files", { files: [{ path: "app.json", content: "{}" }] })];
      await say(chats);
      const offered = api.offered(APP_TOOLS.map((t) => t.name)).sort();
      for (const s of main()) expect(s.tools.slice().sort()).toEqual(offered);
      expect(main().length).toBe(3);
      expect(got.filter((m) => m.type === "tool-call").map((m) => [(m as { name: string }).name, JSON.parse((m as { args: string }).args)])).toEqual([
        ["list_files", {}],
        ["write_files", { files: [{ path: "app.json", content: "{}" }] }],
      ]);
      expect(main().at(-1)!.text).toContain("RESULT-MARKER");
      expect(got.at(-1)?.type).toBe("done");
      // What the mock model calls is what our prompt tells a real one to call.
      expect(system).toContain(api.id === "antigravity" ? '"ToolName":"list_files"' : api.ours("list_files", {})[0] === "use_tool" ? '"tool_name":"browser__list_files"' : "mcp__browser__list_files");
      for (const s of seen) expect(s.text).not.toContain(userInfo().username);
    });

    it("a tool of its own does nothing, and ends the turn", async () => {
      const { chats, got, open } = start();
      await open();
      calls = [api.own];
      await expect(say(chats)).rejects.toThrow("tool of its own");
      await expect.poll(() => got.at(-1)?.type, { timeout: 10_000 }).toBe("chat-ended");
    });

    it("lists its models, runs a named one, and refuses an unknown one", async () => {
      const { chats, got, open } = start();
      await open();
      const { models } = got[0] as Extract<FromHelper, { type: "chat-opened" }>;
      expect(models.length).toBeGreaterThan(1);
      chats.closeChat("chat");
      await open({ model: models[1].id });
      expect(got.at(-1)).toMatchObject({ type: "chat-opened", model: models[1].id });
      await say(chats);
      chats.closeChat("chat");
      await expect(open({ model: "no-such-model" })).rejects.toThrow("doesn't offer the model");
    });

    it("keeps nothing of the chat once it ends", async () => {
      const { chats, open } = start();
      await open();
      await say(chats, "USER-MARKER secret-text");
      chats.closeChat("chat");
      await expect.poll(() => readdirSync(join(dir, "run")).length, { timeout: 10_000 }).toBe(0);
      const files = (d: string): string[] => (existsSync(d) ? readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)])) : []);
      expect(files(dir).filter((f) => readFileSync(f, "utf8").includes("USER-MARKER"))).toEqual([]);
    });

    it("gets the result of a call that waits for the user", async () => {
      const { chats, open } = start({ callMs: 1000 }, 1500);
      await open();
      calls = [api.ours("list_files", {}), api.ours("wait_for_result", { call: "c1" })];
      await say(chats);
      expect(main()[1].text).toContain("Still running");
      expect(main().at(-1)!.text).toContain("RESULT-MARKER");
    });

    // Antigravity doesn't wait three minutes: it must wait longer than its maxCallMs.
    const slow = findSpec(api.id)!.chat!.maxCallMs ? 75_000 : 180_000;
    it.runIf(process.env.CHAT_SLOW)("waits long enough for one call", { timeout: 260_000 }, async () => {
      const { chats, open } = start({ callMs: 300_000 }, slow);
      await open();
      calls = [api.ours("list_files", {})];
      await say(chats);
      expect(main().at(-1)!.text).toContain("RESULT-MARKER");
    });
  });
}
