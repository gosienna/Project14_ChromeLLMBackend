// npm run test:agents: the real Grok CLI against a local mock of xAI's API. Proves that the
// helper's settings leave it without tools and with our system prompt. Run it before adding a
// version to `tested` in src/agents.ts. Needs no account; GROK_BIN names the program.

import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findSpec } from "../src/agents";
import { Runner, type RunnerOptions } from "../src/runner";
import { Store } from "../src/store";

const bin = process.env.GROK_BIN || findSpec("grok-cli")!.find(process.env.PATH ?? "");
if (!bin) throw new Error("Grok not found: install it or set GROK_BIN");

interface Seen { url: string; model?: string; system: boolean; text: string; auth: string; tools: string[] }
let refreshes: string[];
let server: Server;
let seen: Seen[];
let dir: string;
let runners: Runner[];
/** The mock model asks for this tool once, offered or not. */
let callTool: string | undefined;
/** How long the mock takes to list its models. */
let modelsMs: number;
const SYSTEM = "SYSTEM-MARKER answer briefly";

beforeEach(async () => {
  seen = [];
  refreshes = [];
  runners = [];
  callTool = undefined;
  modelsMs = 0;
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.url!.includes("models")) {
        res.setHeader("content-type", "application/json");
        return void setTimeout(() => res.end(JSON.stringify({ object: "list", data: ["grok-4.5", "grok-9-test"].map((id) => ({ id, object: "model", created: 1, owned_by: "xai" })) })), modelsMs);
      }
      if (req.url!.includes("openid-configuration")) {
        const at = `http://${req.headers.host}`;
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ issuer: at, authorization_endpoint: `${at}/authorize`, token_endpoint: `${at}/token` }));
      }
      if (req.url === "/token") {
        refreshes.push(body);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ access_token: "renewed-token", refresh_token: "refresh-2", token_type: "Bearer", expires_in: 3600 }));
      }
      if (!body || !body.startsWith("{")) return res.writeHead(404).end();
      const j = JSON.parse(body);
      seen.push({ url: req.url!, model: j.model, system: body.includes("SYSTEM-MARKER"), text: body, auth: req.headers.authorization ?? "", tools: (j.tools ?? []).map((t: any) => t.name ?? t.function?.name ?? t.type) });
      if (!req.url!.includes("chat/completions")) return res.writeHead(404).end("{}");
      res.setHeader("content-type", "text/event-stream");
      const say = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: j.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (callTool && body.includes("SYSTEM-MARKER")) {
        say({ role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: callTool, arguments: JSON.stringify({ command: "true", description: "x" }) } }] });
        callTool = undefined;
        say({}, "tool_calls");
      } else {
        say({ role: "assistant", content: "Hello " });
        say({ content: "there" });
        say({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  // Under the home folder, like the installed helper: the sandbox must still let it work there.
  mkdirSync(join(import.meta.dirname, "../../../test-results"), { recursive: true });
  dir = mkdtempSync(join(import.meta.dirname, "../../../test-results/agents-"));
  expect(dir.startsWith(homedir()) || process.platform !== "darwin").toBe(true);
});

afterEach(() => {
  for (const r of runners) r.close();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function runner(opts: RunnerOptions = {}) {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const store = new Store(dir);
  store.saveConfig({ extensions: [], agents: { "grok-cli": bin! } });
  store.saveKey("grok-cli", "xai-dummy-key");
  const r = new Runner(store, { ...opts, env: { GROK_XAI_API_BASE_URL: base, GROK_CLI_CHAT_PROXY_BASE_URL: base, GROK_MODELS_BASE_URL: base } });
  runners.push(r);
  return r;
}

async function ask(r: Runner, text: string, model?: string) {
  let out = "";
  await r.generate("grok-cli", model, [{ role: "system", content: SYSTEM }, { role: "user", content: text }], { text: (t) => (out += t), thought: () => {} }, new AbortController().signal);
  return out;
}
const main = () => seen.filter((s) => s.system);

it("offers no tools, sends our system prompt, and answers", async () => {
  expect(await ask(runner(), "USER-MARKER hi")).toBe("Hello there");
  expect(main().length).toBe(1);
  expect(main()[0].text).toContain("USER-MARKER");
  // The only other call is for the session's title, whose one "tool" is its answer's format (the
  // mock refuses it, so Grok tries again).
  for (const s of seen.filter((s) => !s.system)) expect([s.url, s.tools]).toEqual(["/v1/responses", ["session_title"]]);
  // It tells xAI its working folder: that must not name the user.
  expect(main()[0].text).toContain("Workspace Path");
  for (const s of seen) expect(s.text).not.toContain(userInfo().username);
});

it("the same for a named model, and lists the models", async () => {
  const r = runner();
  expect((await r.agents())[0]).toMatchObject({ state: "ready", models: [{ id: "grok-4.5" }, { id: "grok-9-test" }] });
  await ask(r, "hi", "grok-9-test");
  expect(main().map((s) => [s.model, s.tools])).toEqual([["grok-9-test", []]]);
  await expect(ask(r, "hi", "no-such-model")).rejects.toThrow("doesn't offer the model");
});

it("this test would notice a renamed tool: an unknown name brings every tool back", async () => {
  await ask(runner({ sessionMeta: (m) => ({ ...m, agentProfile: { ...m.agentProfile, tools: ["todo_write_renamed"] } }) }), "hi");
  expect(main()[0].tools).toContain("run_terminal_command");
});

/**
 * A made-up account. Nothing goes to the real xAI: its addresses are the mock's, and the proxy for
 * all others doesn't exist. `own`: signed in at the mock, which can renew it; but Grok asks for the
 * account's models only when the sign-in is xAI's.
 */
function signedIn(expires: number, own = false) {
  const r = runner();
  const store: Store = (r as any).store;
  const issuer = own ? `http://127.0.0.1:${(server.address() as AddressInfo).port}` : "https://auth.x.ai";
  Object.assign((r as any).opts.env, { GROK_OAUTH2_ISSUER: issuer, GROK_OAUTH2_CLIENT_ID: "client", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" });
  // With an address of its own for the model list, Grok never sends an account there.
  delete (r as any).opts.env.GROK_MODELS_BASE_URL;
  store.removeKey("grok-cli");
  const file = store.signInFile("grok-cli");
  writeFileSync(file, JSON.stringify({ [`${issuer}::client`]: { key: "first-token", auth_mode: "oidc", create_time: new Date(Date.now() - 7200_000).toISOString(), user_id: "u1", email: "me@example.com", refresh_token: "refresh-1", expires_at: new Date(Date.now() + expires).toISOString(), oidc_issuer: issuer, oidc_client_id: "client" } }), { mode: 0o600 });
  return { r, file };
}

// These name a model: for the ones Grok knows, an account uses an API this mock doesn't have.
it("with an account sign-in: the same, no tools and our system prompt", async () => {
  const { r, file } = signedIn(3600_000);
  expect(await ask(r, "hi", "grok-9-test")).toBe("Hello there");
  expect(main().map((s) => [s.auth, s.tools])).toEqual([["Bearer first-token", []]]);
  for (const s of seen) expect(s.text).not.toContain("me@example.com");
  expect(readFileSync(file, "utf8")).toContain("refresh-1");
});

it("with an account sign-in, runs the model asked for, still without tools and with our prompt", async () => {
  const { r } = signedIn(3600_000);
  expect(await ask(r, "hi", "grok-9-test")).toBe("Hello there");
  expect(main().map((s) => [s.model, s.tools])).toEqual([["grok-9-test", []]]);
  await expect(ask(r, "hi", "no-such-model")).rejects.toThrow("doesn't offer the model");
});

it("reports its models when it starts, but not the built-in list it uses when xAI's is late", async () => {
  const models = async (r: Runner) => {
    const got: string[][] = [];
    await r.generate("grok-cli", undefined, [{ role: "user", content: "hi" }], { text: () => {}, thought: () => {}, models: (m) => got.push(m.map((x) => x.id)) }, new AbortController().signal).catch(() => {});
    return got;
  };
  expect(await models(runner())).toEqual([["grok-4.5", "grok-9-test"]]);
  modelsMs = 8000;
  expect(await models(signedIn(3600_000).r)).toEqual([]);
});

it("renews an expired sign-in and keeps the new one for the next run", async () => {
  const { r, file } = signedIn(-60_000, true);
  expect(await ask(r, "hi", "grok-9-test")).toBe("Hello there");
  expect(refreshes.length).toBe(1);
  expect(main()[0].auth).toBe("Bearer renewed-token");
  expect(readFileSync(file, "utf8")).toContain("refresh-2");
  expect(statSync(file).mode & 0o077).toBe(0);
});

it("a tool the model asks for anyway ends the turn", async () => {
  callTool = "run_terminal_command";
  await expect(ask(runner(), "hi")).rejects.toThrow("tool of its own");
});

it("refuses to start without its sandbox", async () => {
  await expect(ask(runnerWithProfile("no-such-profile"), "hi")).rejects.toThrow(/sandbox/);
});

function runnerWithProfile(name: string) {
  const r = runner();
  (r as any).opts.env.GROK_SANDBOX = name;
  return r;
}

it("keeps nothing of the conversation once it ends", async () => {
  await ask(runner({ idleMs: 100 }), "USER-MARKER secret");
  const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
  await expect.poll(() => readdirSync(join(dir, "run")).length, { timeout: 10_000 }).toBe(0);
  expect(files(dir).filter((f) => readFileSync(f, "utf8").includes("USER-MARKER"))).toEqual([]);
});
