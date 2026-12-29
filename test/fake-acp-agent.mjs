#!/usr/bin/env node
// A stand-in for an agent CLI: speaks ACP on stdin/stdout and does what the last user text asks
// for (THINK, PERMISSION, TOOL, HANG, CRASH, BIG); else it echoes what it was sent. With MCP servers
// (an agent's own chat), each line "CALL <tool> <json arguments>" calls a tool and says its result.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("grok 1.0.116 (fake)");
  process.exit(0);
}
const signIn = process.env.GROK_AUTH_PATH;
if (process.argv[2] === "login") {
  writeFileSync(signIn, JSON.stringify({ "https://auth.x.ai::fake": { key: "token", auth_mode: "oidc", user_id: "u1", email: "me@example.com" } }), { mode: 0o600 });
  process.exit(0);
}
if (process.argv[2] === "logout") {
  rmSync(signIn, { force: true });
  process.exit(0);
}
const signedIn = !!signIn && existsSync(signIn);
const at = process.argv.indexOf("-m");
// Like Grok, falls back silently to its default for a model it doesn't have.
const models = ["fake-1", "fake-2"];
const known = (m) => (models.includes(m) ? m : undefined);
// Like Grok, ignores -m when signed in with an account; session/new's modelId always works.
const launched = (!signedIn && at > 0 && known(process.argv[at + 1])) || "fake-1";
const sessions = new Map();
const waiting = new Map();
let asked = 0;
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const say = (id, text, kind = "agent_message_chunk") => update(id, { sessionUpdate: kind, content: { type: "text", text } });

async function mcp(server, method, params, id) {
  const headers = { "content-type": "application/json", ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])) };
  const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...(id ? { id } : {}), method, params }) });
  return id ? (await res.json()).result : null;
}

/** As Grok calls an MCP tool: reported, permission asked, called. */
async function callTool(sessionId, server, name, args) {
  const toolCallId = `call${++asked}`;
  const _meta = { "x.ai/tool": { name: "use_tool" } };
  const rawInput = { tool_name: `${server.name}__${name}`, tool_input: args };
  update(sessionId, { sessionUpdate: "tool_call", toolCallId, title: "use_tool", rawInput, _meta });
  const rid = `ask${++asked}`;
  send({ id: rid, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId, title: name, rawInput, _meta }, options: [{ optionId: "always", kind: "allow_always" }, { optionId: "yes", kind: "allow_once" }] } });
  const r = await new Promise((resolve) => waiting.set(rid, resolve));
  if (r.result?.outcome?.optionId !== "yes") return "not allowed";
  const out = await mcp(server, "tools/call", { name, arguments: args }, asked);
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  return `${out.isError ? "ERROR " : ""}${out.content[0].text}`;
}

async function prompt(id, p) {
  const s = sessions.get(p.sessionId);
  s.prompts++;
  const all = p.prompt.map((b) => (b.type === "text" ? b.text : `<${b.type} ${b.mimeType}>`)).join("");
  // Only the new message says what to do, not the transcript before it (ui/agent/transcript.ts).
  const text = all.split("The user's new message:]").pop();
  const end = (stopReason = "end_turn") => send({ id, result: { stopReason } });
  const calls = [...text.matchAll(/^CALL (\w+) (.*)$/gm)];
  if (s.server && calls.length) {
    let stopped = false;
    s.cancel = () => (stopped = true);
    for (const [, name, args] of calls) {
      say(p.sessionId, `Calling ${name}. `);
      const result = await callTool(p.sessionId, s.server, name, JSON.parse(args));
      if (stopped) return end("cancelled");
      say(p.sessionId, `RESULT<${result}> `);
    }
    return end();
  }
  if (text.includes("THINK")) say(p.sessionId, "pondering", "agent_thought_chunk");
  if (text.includes("CRASH")) process.exit(3);
  if (text.includes("HANG")) return void (s.cancel = text.includes("DEAF") ? () => {} : () => end("cancelled"));
  if (text.includes("BIG")) return say(p.sessionId, "é\u0001".repeat(600_000)), end();
  if (text.includes("PERMISSION")) {
    const rid = `ask${++asked}`;
    send({ id: rid, method: "session/request_permission", params: { sessionId: p.sessionId, options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] } });
    const r = await new Promise((resolve) => waiting.set(rid, resolve));
    say(p.sessionId, `permission: ${r.result?.outcome?.outcome}`);
    return end();
  }
  if (text.includes("TOOL")) {
    say(p.sessionId, "before ");
    update(p.sessionId, { sessionUpdate: "tool_call", toolCallId: "t", title: "run_terminal_command", ...(text.includes("NAMELESS") ? {} : { _meta: { "x.ai/tool": { name: "run_terminal_command" } } }) });
    say(p.sessionId, "after");
    if (text.includes("NAMELESS")) return end();
    s.cancel = () => end("cancelled");
    return;
  }
  say(p.sessionId, `[${s.model} session ${s.n} prompt ${s.prompts}] `);
  say(p.sessionId, `system<${s.system}> prompt<${all}>`);
  end();
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (!m.method) return waiting.get(m.id)?.(m);
  switch (m.method) {
    case "initialize":
      return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: signedIn ? [{ id: "cached_token" }] : process.env.FAKE_EXPIRED ? [{ id: "grok.com" }] : [{ id: "xai.api_key" }] } });
    case "authenticate":
      return (m.params.methodId === "cached_token" ? signedIn : process.env.XAI_API_KEY) ? send({ id: m.id, result: {} }) : send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
    case "session/new": {
      const sessionId = `s${sessions.size + 1}`;
      // Like Grok while it waits for its provider's model list.
      if (process.env.FAKE_LATE) send({ method: "_x.ai/session/setup", params: { method: "session/new", phase: "model_catalog", sessionId } });
      const model = known(m.params._meta.modelId) ?? launched;
      const server = m.params.mcpServers[0];
      if (server) void mcp(server, "initialize", { protocolVersion: "2025-06-18" }, 1).then(() => mcp(server, "notifications/initialized")).then(() => mcp(server, "tools/list", {}, 2));
      sessions.set(sessionId, { server, model, n: sessions.size + 1, prompts: 0, system: m.params._meta.systemPromptOverride });
      return send({ id: m.id, result: { sessionId, configOptions: [{ id: "model", currentValue: model, options: models.map((v) => ({ value: v, name: v })) }] } });
    }
    case "session/prompt":
      return void prompt(m.id, m.params);
    case "session/cancel":
      return sessions.get(m.params.sessionId)?.cancel?.();
    case "session/close":
      return send({ id: m.id, result: {} });
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});
