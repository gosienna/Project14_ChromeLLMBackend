// npm run test:agents: the real Claude Code ACP adapter (@agentclientprotocol/claude-agent-acp)
// against a local mock of Anthropic's Messages API. Proves that the helper's settings leave it
// without tools, with auto mode off, and with our system prompt. Needs no account; CLAUDE_ACP_BIN
// names the `claude-agent-acp` program.

import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSpec } from "../src/agents";
import { Runner, type RunnerOptions } from "../src/runner";
import { Store } from "../src/store";

const bin = process.env.CLAUDE_ACP_BIN || findSpec("claude-code")!.find(process.env.PATH ?? "");

interface Seen {
  url: string;
  model?: string;
  apiKey: string;
  text: string;
  system: boolean;
  tools: string[];
}

describe.runIf(Boolean(bin))("Claude Code (@agentclientprotocol/claude-agent-acp)", () => {
  let server: Server;
  let seen: Seen[];
  let dir: string;
  let runners: Runner[];
  let callTool: string | undefined;
  const SYSTEM = "SYSTEM-MARKER answer briefly";

  beforeEach(async () => {
    seen = [];
    runners = [];
    callTool = undefined;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        if (!req.url?.includes("/v1/messages")) return res.writeHead(404).end("{}");
        const j = JSON.parse(body);
        seen.push({
          url: req.url!,
          model: j.model,
          apiKey: String(req.headers["x-api-key"] ?? ""),
          text: body,
          system: body.includes("SYSTEM-MARKER"),
          tools: (j.tools ?? []).map((t: any) => t.name ?? t.type),
        });
        res.setHeader("content-type", "text/event-stream");
        const ev = (event: string, data: object) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: j.model || "claude-sonnet-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
        if (callTool && body.includes("SYSTEM-MARKER")) {
          const name = callTool;
          callTool = undefined;
          ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name, input: {} } });
          ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"true"}' } });
          ev("content_block_stop", { type: "content_block_stop", index: 0 });
          ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } });
        } else {
          ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } });
          ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Claude" } });
          ev("content_block_stop", { type: "content_block_stop", index: 0 });
          ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
        }
        ev("message_stop", { type: "message_stop" });
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    mkdirSync(join(import.meta.dirname, "../../../test-results"), { recursive: true });
    dir = mkdtempSync(join(import.meta.dirname, "../../../test-results/agents-claude-"));
  });

  afterEach(() => {
    for (const r of runners) r.close();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  function runner(opts: RunnerOptions = {}) {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const store = new Store(dir);
    store.saveConfig({ extensions: [], agents: { "claude-code": bin! } });
    store.saveKey("claude-code", "sk-ant-dummy-key");
    const r = new Runner(store, { ...opts, env: { ANTHROPIC_BASE_URL: base, ...opts.env } });
    runners.push(r);
    return r;
  }

  async function ask(r: Runner, text: string, model?: string) {
    let out = "";
    await r.generate("claude-code", model, [{ role: "system", content: SYSTEM }, { role: "user", content: text }], { text: (t) => (out += t), thought: () => {} }, new AbortController().signal);
    return out;
  }
  const main = () => seen.filter((s) => s.system);

  it("offers no tools, disables auto mode, sends our system prompt without user info, and answers", async () => {
    expect(await ask(runner(), "USER-MARKER hi")).toBe("Hello Claude");
    expect(main().length).toBe(1);
    expect(main()[0].apiKey).toBe("sk-ant-dummy-key");
    expect(main()[0].tools).toEqual([]);
    expect(main()[0].text).toContain("USER-MARKER");
    expect(main()[0].text).not.toContain("While auto mode is active");
    for (const s of seen) expect(s.text).not.toContain(userInfo().username);
  });

  it("lists models, runs a named model with no tools, and refuses an unknown model", async () => {
    const r = runner();
    const info = (await r.agents()).find((a) => a.id === "claude-code")!;
    expect(info.state).toBe("ready");
    expect(info.models.some((m) => m.id === "haiku")).toBe(true);
    expect(await ask(r, "hi", "haiku")).toBe("Hello Claude");
    expect(main()[0].model).toContain("haiku");
    expect(main()[0].tools).toEqual([]);
    await expect(ask(r, "hi", "no-such-model")).rejects.toThrow("doesn't offer the model");
  });

  it("this test would notice if tools: [] stopped working: omitting it brings built-in tools back", async () => {
    await ask(runner({
      sessionMeta(m) {
        const next = structuredClone(m);
        delete next.claudeCode.options.tools;
        return next;
      },
    }), "hi", "haiku");
    expect(main()[0].tools).toContain("Bash");
    expect(main()[0].tools).toContain("Read");
  });

  it("a tool the model asks for anyway ends the turn", async () => {
    callTool = "Bash";
    await expect(ask(runner(), "hi", "haiku")).rejects.toThrow("tool of its own");
  });

  it("keeps nothing of the conversation once it ends", async () => {
    await ask(runner({ idleMs: 100 }), "USER-MARKER secret-claude-text", "haiku");
    const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
    await expect.poll(() => readdirSync(join(dir, "run")).length, { timeout: 10_000 }).toBe(0);
    expect(files(dir).filter((f) => readFileSync(f, "utf8").includes("USER-MARKER"))).toEqual([]);
  });
});
