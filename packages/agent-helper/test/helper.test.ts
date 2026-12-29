import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as esbuild from "esbuild";
import { parseFromHelper, parseToHelper, pieces, TEXT_PIECE, type AgentMessage, type FromHelper } from "../../../src/shared/agent-protocol";
import { AGENT_SPECS, findSpec, useKeychain } from "../src/agents";
import { continuation, hashTurn, transcript } from "../src/conversation";
import { callerId, frame, frames } from "../src/host";
import { Runner, type RunnerOptions } from "../src/runner";
import { Store } from "../src/store";
import pkg from "../package.json";

const FAKE = join(import.meta.dirname, "../../../test/fake-acp-agent.mjs");
const ID = "a".repeat(32);
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

function setup(opts: RunnerOptions = {}, { key = "xai-test-key", path = FAKE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-helper-"));
  const store = new Store(dir);
  store.saveConfig({ extensions: [ID], agents: { "grok-cli": path } });
  if (key) store.saveKey("grok-cli", key);
  const runner = new Runner(store, opts);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => runner.close());
  return { dir, store, runner };
}

const user = (content: string): AgentMessage => ({ role: "user", content });
const assistant = (content: string): AgentMessage => ({ role: "assistant", content });

async function ask(runner: Runner, messages: AgentMessage[], { model, signal, agent = "grok-cli" }: { model?: string; signal?: AbortSignal; agent?: string } = {}) {
  let text = "";
  let thought = "";
  await runner.generate(agent, model, messages, { text: (t) => (text += t), thought: (t) => (thought += t) }, signal ?? new AbortController().signal);
  return { text, thought };
}

describe("protocol", () => {
  const gen = { type: "generate", id: "1", agent: "grok-cli", messages: [{ role: "user", content: "hi" }] };

  it("accepts only known messages, without extra fields", () => {
    expect(parseToHelper(gen)).toEqual(gen);
    expect(parseToHelper({ ...gen, model: "grok-4.5" })).toMatchObject({ model: "grok-4.5" });
    for (const extra of [{ command: "sh" }, { args: ["x"] }, { env: {} }, { cwd: "/" }]) expect(parseToHelper({ ...gen, ...extra })).toBeNull();
    expect(parseToHelper({ type: "run", id: "1" })).toBeNull();
    expect(parseToHelper({ ...gen, messages: [{ role: "user", content: "hi", path: "/etc" }] })).toBeNull();
    expect(parseToHelper({ ...gen, messages: [{ role: "tool", content: "hi" }] })).toBeNull();
    expect(parseToHelper({ ...gen, messages: [] })).toBeNull();
    expect(parseToHelper(null)).toBeNull();
  });

  it("never takes a model that reads as a flag", () => {
    for (const model of ["--always-approve", "-m", "", "a b", "x\n"]) expect(parseToHelper({ ...gen, model })).toBeNull();
  });

  it("checks what comes from the helper", () => {
    expect(parseFromHelper({ type: "text", id: "1", text: "x" })).toEqual({ type: "text", id: "1", text: "x" });
    expect(parseFromHelper({ type: "text", id: "1", text: "x", html: 1 })).toBeNull();
    expect(parseFromHelper({ type: "agents", id: "1", agents: [{ id: "grok-cli", state: "wild", models: [] }] })).toBeNull();
    const models = { type: "models", id: "1", models: [{ id: "grok-4.5", name: "Grok 4.5", context: 1000 }] };
    expect(parseFromHelper(models)).toEqual(models);
    for (const bad of [{ models: [] }, { models: [{ id: "--x", name: "x" }] }, { agent: "x" }]) expect(parseFromHelper({ ...models, ...bad })).toBeNull();
  });

  it("splits long text under Chrome's 1 MB, whole characters only", () => {
    const text = "😀\u0001".repeat(100_000);
    const parts = pieces(text);
    expect(parts.join("")).toBe(text);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(TEXT_PIECE);
      expect(/[\ud800-\udbff]$/.test(p)).toBe(false);
      expect(frame({ type: "text", id: "1", text: p }).length).toBeLessThan(1_000_000);
    }
  });

  it("reassembles frames however the bytes arrive, and stops at an oversized one", () => {
    const got: unknown[] = [];
    let bad = 0;
    const read = frames((v) => got.push(v), () => bad++);
    const bytes = Buffer.concat([frame({ a: "é" }), frame({ b: 2 })]);
    for (const b of bytes) read(Buffer.from([b]));
    read(Buffer.concat([frame({ c: 3 }), frame({ d: 4 })]));
    expect(got).toEqual([{ a: "é" }, { b: 2 }, { c: 3 }, { d: 4 }]);
    read(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    expect(bad).toBe(1);
  });

  it("reads the caller only from an exact extension origin", () => {
    expect(callerId([`chrome-extension://${ID}/`])).toBe(ID);
    expect(callerId([`https://chrome-extension://${ID}/`])).toBeUndefined();
    expect(callerId(["install"])).toBeUndefined();
  });
});

describe("conversations", () => {
  it("sends one message as it is, more as a transcript", () => {
    expect(transcript([user("hi")])).toEqual([{ type: "text", text: "hi" }]);
    const text = transcript([user("one"), assistant("two"), user("three")]).map((b) => (b.type === "text" ? b.text : "")).join("");
    expect(text).toMatch(/\[User\]\none\n[\s\S]*\[Assistant\]\ntwo\n[\s\S]*\[User\]\nthree\n/);
  });

  it("goes on only from exactly what a session has seen", () => {
    const seen = [user("a"), assistant("b")].map(hashTurn);
    expect(continuation(seen, [user("a"), assistant("b"), user("c")])).toEqual([user("c")]);
    expect(continuation(seen, [user("a"), assistant("edited"), user("c")])).toBeNull();
    expect(continuation(seen, [user("a"), assistant("b")])).toBeNull();
    expect(continuation(seen, [user("a"), assistant("b"), assistant("x"), user("c")])).toBeNull();
    expect(continuation([], [user("a")])).toBeNull();
  });
});

describe("runner", () => {
  it("streams the answer and the thinking, with the system prompt", async () => {
    const { runner } = setup();
    const r = await ask(runner, [{ role: "system", content: "Be brief" }, user("THINK hello")]);
    expect(r.thought).toBe("pondering");
    expect(r.text).toBe("[fake-1 session 1 prompt 1] system<Be brief> prompt<THINK hello>");
  });

  it("lists agents with their models", async () => {
    const { runner } = setup();
    const list = await runner.agents();
    expect(list.map((a) => [a.id, a.state])).toEqual([
      ["grok-cli", "ready"],
      ["codex-cli", "missing"],
      ["claude-code", "missing"],
      ["antigravity", "missing"],
    ]);
    expect(list[0]).toEqual({ id: "grok-cli", state: "ready", version: "1.0.116", models: [{ id: "fake-1", name: "fake-1" }, { id: "fake-2", name: "fake-2" }] });
  });

  it("runs the model asked for, and fails when the CLI falls back to another", async () => {
    const { runner } = setup();
    expect((await ask(runner, [user("x")], { model: "fake-2" })).text).toContain("[fake-2 ");
    await expect(ask(runner, [user("x")], { model: "nope" })).rejects.toThrow("doesn't offer the model nope");
  });

  it("reports the models once per CLI start, and not a list that may be the built-in one", async () => {
    const list = async (runner: Runner, model?: string) => {
      const got: string[][] = [];
      await runner.generate("grok-cli", model, [user(`x${Math.random()}`)], { text: () => {}, thought: () => {}, models: (m) => got.push(m.map((x) => x.id)) }, new AbortController().signal);
      return got;
    };
    const { runner } = setup();
    expect(await list(runner)).toEqual([["fake-1", "fake-2"]]);
    expect(await list(runner)).toEqual([]);
    expect(await list(runner, "fake-2")).toEqual([["fake-2", "fake-1"]]);
    expect(await list(setup({ env: { FAKE_LATE: "1" } }).runner)).toEqual([]);
  });

  it("refuses unknown agents, untested versions, a missing CLI and a missing key", async () => {
    await expect(ask(setup().runner, [user("x")], { agent: "sh" })).rejects.toThrow("Unknown agent");
    await expect(ask(setup({}, { path: "/bin/echo" }).runner, [user("x")])).rejects.toThrow("hasn't been tested");
    await expect(ask(setup({}, { path: "/no/such/grok" }).runner, [user("x")])).rejects.toThrow("no longer at");
    const { runner } = setup({}, { key: "" });
    await expect(ask(runner, [user("x")])).rejects.toMatchObject({ kind: "NotAllowedError" });
    expect((await runner.agents())[0].state).toBe("no-key");
  });

  it("uses the account sign-in before a key, and says so when it is no longer accepted", async () => {
    const auth = (r: ReturnType<typeof setup>) => writeFileSync(r.store.signInFile("grok-cli"), JSON.stringify({ s: { key: "token", auth_mode: "oidc", user_id: "u" } }));
    const a = setup({}, { key: "" });
    writeFileSync(a.store.signInFile("grok-cli"), "{}");
    expect((await a.runner.agents())[0].state).toBe("no-key");
    auth(a);
    expect((await a.runner.agents())[0].state).toBe("ready");
    expect((await ask(a.runner, [user("x")], { model: "fake-2" })).text).toContain("[fake-2 ");
    // Nothing of the account goes to the extension.
    expect(JSON.stringify(await a.runner.agents())).not.toContain("token");
    const b = setup({ env: { GROK_AUTH_PATH: "/nowhere", FAKE_EXPIRED: "1" } });
    auth(b);
    await expect(ask(b.runner, [user("x")])).rejects.toThrow('did not accept the saved sign-in. Sign in again: run the helper\'s "login grok-cli" command');
  });

  it("rejects permission requests", async () => {
    expect((await ask(setup().runner, [user("PERMISSION")])).text).toBe("permission: cancelled");
  });

  it("ends the turn with an error when the agent uses a tool, and passes nothing after it", async () => {
    const { runner } = setup();
    let text = "";
    await expect(runner.generate("grok-cli", undefined, [user("TOOL")], { text: (t) => (text += t), thought: () => {} }, new AbortController().signal)).rejects.toThrow(/tool of its own \(run_terminal_command\)/);
    expect(text).toBe("before ");
  });

  it("aborts a turn; an agent that ignores it is killed", async () => {
    const { runner } = setup({ cancelMs: 200 });
    for (const text of ["HANG", "HANG DEAF"]) {
      const c = new AbortController();
      const p = ask(runner, [user(text)], { signal: c.signal });
      setTimeout(() => c.abort(), 300);
      await expect(p).rejects.toMatchObject({ kind: "AbortError" });
    }
    expect((await ask(runner, [user("again")])).text).toContain("prompt<again>");
  });

  it("reports a crash, then starts a new process", async () => {
    const { runner } = setup();
    await expect(ask(runner, [user("CRASH")])).rejects.toThrow("Grok CLI stopped (exit code 3)");
    expect((await ask(runner, [user("ok")])).text).toContain("session 1 prompt 1");
  });

  it("goes on in the same session, and never mixes branches", async () => {
    const { runner } = setup();
    const one = [user("first")];
    const a1 = (await ask(runner, one)).text;
    const two = [...one, assistant(a1), user("second")];
    expect((await ask(runner, two)).text).toBe("[fake-1 session 1 prompt 2] system<You are a helpful assistant. Answer the user directly.> prompt<second>");
    // The other branch: the same start, another second message. Session 1 has moved on.
    const other = (await ask(runner, [...one, assistant(a1), user("other")])).text;
    expect(other).toContain("session 2 prompt 1");
    expect(other).toContain("first");
    expect(other).not.toContain("second");
    // An edited reply, and another system prompt, start over too.
    expect((await ask(runner, [...one, assistant("edited"), user("third")])).text).toContain("session 3 prompt 1");
    expect((await ask(runner, [{ role: "system", content: "S" }, ...one, assistant(a1), user("x")])).text).toContain("session 4 prompt 1");
  });

  it("does not share a session between two conversations at once", async () => {
    const { runner } = setup();
    const a1 = (await ask(runner, [user("first")])).text;
    const next = (t: string) => ask(runner, [user("first"), assistant(a1), user(t)]);
    const [x, y] = await Promise.all([next("x"), next("y")]);
    expect(new Set([x, y].map((r) => /session \d+/.exec(r.text)![0])).size).toBe(2);
  });

  it("leaves no files behind once the CLI ends", async () => {
    const { runner, dir } = setup({ idleMs: 50 });
    await ask(runner, [user("x")]);
    expect(readdirSync(join(dir, "run")).length).toBe(1);
    await expect.poll(() => readdirSync(join(dir, "run")).length).toBe(0);
  });
});

describe("the installed host", () => {
  async function start(caller: string) {
    const { dir } = setup();
    await esbuild.build({ entryPoints: [join(import.meta.dirname, "../src/cli.ts")], bundle: true, platform: "node", format: "esm", outfile: join(dir, "helper.mjs"), logLevel: "error" });
    const child = spawn(process.execPath, [join(dir, "helper.mjs"), caller]);
    cleanup.push(() => child.kill());
    const got: FromHelper[] = [];
    child.stdout.on("data", frames((v) => got.push(parseFromHelper(v)!), () => {}));
    const exit = new Promise<number | null>((r) => child.on("exit", r));
    return { child, dir, got, exit, send: (m: unknown) => child.stdin.write(frame(m)) };
  }

  it("answers its extension, carries a long answer whole, and ends with Chrome", async () => {
    const h = await start(`chrome-extension://${ID}/`);
    h.send({ type: "hello", id: "h" });
    h.send({ type: "generate", id: "g", agent: "grok-cli", messages: [{ role: "user", content: "BIG" }] });
    h.send({ type: "generate", id: "bad", agent: "grok-cli", messages: [{ role: "user", content: "x" }], command: "sh" });
    await expect.poll(() => h.got.some((m) => m.type === "done" && m.id === "g"), { timeout: 15_000 }).toBe(true);
    expect(h.got).toContainEqual({ type: "hello", id: "h", protocol: 1, version: pkg.version });
    expect(h.got.find((m) => m.id === "bad")).toMatchObject({ type: "error", name: "DataError" });
    expect(h.got.flatMap((m) => (m.type === "text" && m.id === "g" ? [m.text] : [])).join("")).toBe("é\u0001".repeat(600_000));
    h.child.stdin.end();
    expect(await h.exit).toBe(0);
    expect(existsSync(join(h.dir, "run")) ? readdirSync(join(h.dir, "run")) : []).toEqual([]);
  }, 20_000);

  it("refuses any other extension", async () => {
    const h = await start(`chrome-extension://${"b".repeat(32)}/`);
    expect(await h.exit).toBe(1);
    expect(h.got).toEqual([]);
  });
});

describe("the commands", () => {
  it("installs for named extensions only, takes a key, and removes everything", async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-home-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const cli = join(home, "cli.mjs");
    await esbuild.build({ entryPoints: [join(import.meta.dirname, "../src/cli.ts")], bundle: true, platform: "node", format: "esm", outfile: cli, logLevel: "error" });
    mkdirSync(join(home, "bin"));
    const { XDG_CONFIG_HOME: _a, XDG_DATA_HOME: _b, AGENT_HELPER_DIR: _c, ...env } = process.env;
    const run = (args: string[], input = "") => new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn(process.execPath, [cli, ...args], { env: { ...env, HOME: home, PATH: `${join(home, "bin")}:/usr/bin:/bin` } });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (out += d));
      c.on("close", (code) => resolve({ code, out }));
      c.stdin.end(input);
    });
    expect((await run(["install", "--extension-id", "nope"])).code).toBe(1);
    expect((await run(["install", "--extension-id", ID])).out).toContain("Installed in");
    const base = process.platform === "darwin" ? join(home, "Library/Application Support/Google/Chrome") : join(home, ".config/google-chrome");
    const file = join(base, "NativeMessagingHosts/com.local_llm.agent_helper.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    expect(manifest.allowed_origins).toEqual(["chrome-extension://chhoefopddonlgkjdgcgkdmiofkpjmof/", `chrome-extension://${ID}/`]);
    expect(statSync(manifest.path).mode & 0o111).not.toBe(0);
    const saved = await run(["key", "grok-cli"], "xai-secret-123\n");
    expect(saved.out).toContain("Key saved");
    expect(saved.out).not.toContain("xai-secret-123");
    const key = join(manifest.path, "../keys/grok-cli");
    expect(readFileSync(key, "utf8")).toBe("xai-secret-123");
    expect(statSync(key).mode & 0o077).toBe(0);
    expect((await run(["key", "sh"], "xai-secret-123\n")).code).toBe(1);
    expect((await run(["login", "grok-cli"])).out).toContain("not found");
    const config = join(manifest.path, "../config.json");
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), agents: { "grok-cli": FAKE } }));
    expect((await run(["login", "grok-cli"])).out).toContain("not the saved API key");
    const signIn = join(manifest.path, "../sign-in/grok-cli/auth.json");
    expect(statSync(signIn).mode & 0o077).toBe(0);
    expect((await run(["doctor"])).out).toContain("ready");
    expect((await run(["key", "grok-cli"], "xai-secret-123\n")).out).toContain("while you are signed in");
    expect((await run(["logout", "grok-cli"])).out).toContain("uses the saved API key");
    expect(existsSync(signIn)).toBe(false);
    await run(["login", "grok-cli"]);
    await run(["uninstall"]);
    expect(existsSync(signIn)).toBe(false);
    expect([existsSync(file), existsSync(key), existsSync(manifest.path)]).toEqual([false, false, false]);
  }, 20_000);
});

describe("agent specs (codex, claude)", () => {
  // Claude Code couldn't save its sign-in: macOS looks for the keychain in HOME, which is ours.
  it.runIf(process.platform === "darwin")("a home of its own still finds the user's keychain", () => {
    const [user, home] = [0, 1].map(() => mkdtempSync(join(tmpdir(), "keychain-")));
    const security = (HOME: string, ...args: string[]) => execFileSync("/usr/bin/security", args, { env: { HOME }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    try {
      mkdirSync(join(user, "Library/Keychains"), { recursive: true });
      security(user, "create-keychain", "-p", "x", join(user, "Library/Keychains/login.keychain-db"));
      expect(() => security(home, "default-keychain")).toThrow();
      useKeychain(home, user);
      expect(security(home, "default-keychain")).toBe(security(user, "default-keychain"));
      security(home, "add-generic-password", "-a", "unknown", "-s", "test", "-w", "saved");
      expect(security(user, "find-generic-password", "-s", "test", "-w")).toBe("saved");
    } finally {
      for (const d of [user, home]) rmSync(d, { recursive: true, force: true });
    }
  });

  it("parses versions and auth methods for the CLIs", () => {
    expect(AGENT_SPECS.map((s) => s.id)).toEqual(["grok-cli", "codex-cli", "claude-code", "antigravity"]);
    expect(findSpec("codex-cli")!.version("@agentclientprotocol/codex-acp 2.18.0\n")).toBe("2.18.0");
    expect(findSpec("claude-code")!.version("0.119.2\n")).toBe("0.119.2");

    const acct = { dir: "/tmp", file: "/tmp/auth.json", account: "u" };
    expect(findSpec("codex-cli")!.authMethod({ key: "k" })).toBe("api-key");
    expect(findSpec("codex-cli")!.authMethod(acct)).toBeNull();
    expect(findSpec("claude-code")!.authMethod({ key: "k" })).toBeNull();
    expect(findSpec("claude-code")!.verifyAuthStatus).toBe(true);
  });

  // The sign-in is saved under the name in USER; the login runs without one, so the check must too.
  it("checks Claude Code's sign-in in the environment it was made in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-login-"));
    try {
      const bin = join(dir, "claude-agent-acp");
      writeFileSync(bin, `#!/bin/sh\n[ -z "$USER" ] && [ "$CLAUDE_CONFIG_DIR" = '${dir}' ] && echo '{"loggedIn":true,"email":"a@example.com"}'\n`, { mode: 0o755 });
      const claude = findSpec("claude-code")!;
      await claude.loginCommand!(bin, dir, dir, false).afterSuccess!();
      expect(claude.account(dir)).toBe("a@example.com");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects saved sign-in files and syncs refreshed tokens back on cleanup", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-creds-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);

    // Codex
    const codex = findSpec("codex-cli")!;
    const codexDir = store.signInDir("codex-cli");
    expect(codex.account(codexDir)).toBeUndefined();
    writeFileSync(join(codexDir, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
    expect(codex.account(codexDir)).toBeUndefined();
    writeFileSync(join(codexDir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "t1", account_id: "acct-1" } }));
    expect(codex.account(codexDir)).toBe("acct-1");
    const codexRun = store.newRun();
    const codexCred = { dir: codexDir, file: join(codexDir, "auth.json"), account: "acct-1" };
    codex.prepare(codexRun.tempHome, codexCred);
    expect(readFileSync(join(codexRun.tempHome, "auth.json"), "utf8")).toContain("t1");
    writeFileSync(join(codexRun.tempHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "t2", account_id: "acct-1" } }));
    codex.cleanup!(codexRun.tempHome, codexCred);
    expect(readFileSync(join(codexDir, "auth.json"), "utf8")).toContain("t2");
    store.endRun(codexRun.root, codexRun.tmp);

    // Claude Code
    const claude = findSpec("claude-code")!;
    const claudeDir = store.signInDir("claude-code");
    expect(claude.account(claudeDir)).toBeUndefined();
    writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }));
    expect(claude.account(claudeDir)).toBe("claude.ai");
    writeFileSync(join(claudeDir, "account.json"), JSON.stringify({ account: "user@example.com" }));
    expect(claude.account(claudeDir)).toBe("user@example.com");
  });
});
