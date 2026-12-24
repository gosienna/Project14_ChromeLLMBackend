// Runs agent CLIs as plain models: one process per agent and model, one ACP session per
// conversation. Any setting that can't be applied ends the request with an error; it never goes
// on with the agent's tools on. Prompts and answers are never logged.

import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { AgentInfo, AgentModel } from "../../../src/shared/agents";
import { isModelId, type AgentMessage } from "../../../src/shared/agent-protocol";
import { AGENT_SPECS, findSpec, type AgentSpec, type Credential } from "./agents";
import { continuation, hashTurn, newTurns, split, transcript, type Block } from "./conversation";
import { Rpc } from "./rpc";
import type { Store } from "./store";

export class AgentError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
  }
}

export interface Emit {
  text(t: string): void;
  thought(t: string): void;
  /** The models the CLI offers, once it has started and when they change. */
  models?(m: AgentModel[]): void;
}

export interface RunnerOptions {
  /** Stop a CLI that has had no conversation for this long. */
  idleMs?: number;
  /** How long an aborted turn may take to end before the CLI is killed. */
  cancelMs?: number;
  /** Added to the CLI's environment: the mock-API test points it at a local server. */
  env?: Record<string, string>;
  /** The sandbox and tool settings under test (the mock-API test's trap check). */
  sessionMeta?: (meta: Record<string, any>) => Record<string, any>;
  /** Mutate the private config folder after `spec.prepare` (the mock-API test's trap check). */
  prepare?: (home: string) => void;
}

const START_MS = 30_000;
const LOGIN_MS = 300_000;
const MAX_IDLE_SESSIONS = 4;

/** What the CLI may see of the environment: no keys or tokens of the user's shell. */
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: homedir(), TMPDIR: tmpdir() };
  for (const k of ["LANG", "LC_ALL", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  return env;
}

interface Session {
  id: string;
  system: string;
  /** Hashes of the turns it has seen, its own replies included. */
  seen: string[];
  busy: boolean;
  lastUsed: number;
}

interface Turn {
  emit: Emit;
  reply: string;
  /** Set when the agent used a tool of its own: the turn is cancelled and fails. */
  tool?: string;
  cancel(): void;
}

class AgentProcess {
  private rpc: Rpc;
  private child: ChildProcess;
  private run: { root: string; home: string; tmp: string; tempHome: string; work: string };
  private home: string;
  private sessions: Session[] = [];
  private turns = new Map<string, Turn>();
  private idle?: NodeJS.Timeout;
  private stderr = "";
  private opened = 0;
  private opening: Promise<unknown> = Promise.resolve();
  dead = false;
  models: AgentModel[] = [];
  /** The provider's list didn't arrive in time: `models` may be the CLI's short built-in one. */
  late = false;
  private told = "";

  private constructor(private spec: AgentSpec, private model: string | undefined, bin: string, private cred: Credential, private store: Store, private opts: RunnerOptions, private onEnd: () => void) {
    this.run = store.newRun();
    // Sandbox rules match real paths.
    this.home = realpathSync(spec.tempHome ? this.run.tempHome : this.run.home);
    spec.prepare(this.home, cred, model);
    opts.prepare?.(this.home);
    this.child = spawn(bin, spec.args(model), { cwd: realpathSync(this.run.work), env: { ...baseEnv(), ...spec.env(this.home, cred), ...opts.env }, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr!.on("data", (d: Buffer) => (this.stderr = (this.stderr + d).slice(-4000)));
    this.rpc = new Rpc(this.child, {
      notify: (method, params) => this.notified(method, params),
      // Every permission is rejected; files, terminals and everything else don't exist here.
      request: (method) => (method === "session/request_permission" ? { outcome: { outcome: "cancelled" } } : undefined),
    });
    const ended = (why: string) => {
      if (this.dead) return;
      this.dead = true;
      clearTimeout(this.idle);
      this.rpc.close(new AgentError("OperationError", why));
      spec.cleanup?.(this.home, cred);
      store.endRun(this.run.root, this.run.tmp);
      onEnd();
    };
    this.child.on("error", (e) => ended(`${spec.name} could not be started: ${e.message}`));
    // "close", not "exit": its last words on stderr say why it refused to start.
    this.child.on("close", (code, signal) => ended(`${spec.name} stopped (${signal ?? `exit code ${code}`})${this.reason()}`));
  }

  /** The CLI's own error line, without anything else it printed. */
  private reason(): string {
    const line = this.stderr.split("\n").reverse().find((l) => /^\s*error\b/i.test(l));
    return line ? `: ${line.trim().slice(0, 300)}` : "";
  }

  static async start(spec: AgentSpec, model: string | undefined, bin: string, cred: Credential, store: Store, opts: RunnerOptions, onEnd: () => void): Promise<AgentProcess> {
    const p = new AgentProcess(spec, model, bin, cred, store, opts, onEnd);
    try {
      const init = await p.rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "chrome-llm-platform", version: "1" } }, START_MS);
      if (init.protocolVersion !== 1) throw new AgentError("NotSupportedError", `${spec.name} speaks another version of the agent protocol`);
      const again = "key" in cred ? "" : ` Sign in again: run the helper's "login ${spec.id}" command in a terminal.`;
      const methodId = spec.authMethod(cred);
      if (methodId !== null) {
        if (!(init.authMethods ?? []).some((m: { id?: unknown }) => m.id === methodId)) throw new AgentError("NotAllowedError", `${spec.name} did not accept ${"key" in cred ? "an API key" : "the saved sign-in"}.${again}`);
        await p.rpc.request("authenticate", { methodId, ...(spec.authMeta ? { _meta: spec.authMeta } : {}) }, START_MS).catch((e: Error) => {
          throw new AgentError("NotAllowedError", `${spec.name} could not sign in: ${e.message}.${again}`);
        });
      } else if (spec.verifyAuthStatus) {
        const status = await p.rpc.request("auth/status", {}, START_MS).catch(() => null);
        if (status && status.state !== "authenticated") {
          throw new AgentError("NotAllowedError", `${spec.name} did not accept ${"key" in cred ? "an API key" : "the saved sign-in"}.${again}`);
        }
      }
      return p;
    } catch (e) {
      p.stop();
      throw e;
    }
  }

  stop() {
    if (this.dead) return;
    this.child.kill("SIGTERM");
    const child = this.child;
    setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"), 2000).unref();
  }

  /** Ends at once, for the helper's own exit: no timers run after it. */
  kill() {
    this.child.kill("SIGKILL");
    this.spec.cleanup?.(this.home, this.cred);
    this.store.endRun(this.run.root, this.run.tmp);
  }

  private touch() {
    clearTimeout(this.idle);
    if (!this.turns.size) this.idle = setTimeout(() => this.stop(), this.opts.idleMs ?? 5 * 60_000);
  }

  private notified(method: string, params: Record<string, any>) {
    if (this.spec.modelsLate(method, params)) this.late = true;
    if (method !== "session/update") return;
    const turn = this.turns.get(params.sessionId);
    const u = params.update ?? {};
    if (!turn || turn.tool) return;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content?.type === "text" && typeof u.content.text === "string") {
          turn.reply += u.content.text;
          turn.emit.text(u.content.text);
        }
        return;
      case "agent_thought_chunk":
        if (u.content?.type === "text" && typeof u.content.text === "string") turn.emit.thought(u.content.text);
        return;
      case "tool_call":
      case "tool_call_update":
        // A second check, not a sandbox: the settings should have left it without tools.
        turn.tool = String(u.title ?? u.kind ?? "a tool").slice(0, 100);
        turn.cancel();
    }
  }

  private open(system: string): Promise<Session> {
    // Serialized per process so CLIs that read their system prompt from a file (Gemini) never race.
    const next = this.opening.then(() => this.openOne(system), () => this.openOne(system));
    this.opening = next.catch(() => {});
    return next;
  }

  private async openOne(system: string): Promise<Session> {
    const cwd = join(realpathSync(this.run.work), String(++this.opened));
    mkdirSync(cwd, { mode: 0o700 });
    const extra = this.spec.sessionParams(this.home, system, this.model);
    let meta = extra._meta;
    if (meta && this.opts.sessionMeta) meta = this.opts.sessionMeta(meta);
    const res = await this.rpc.request("session/new", {
      cwd,
      mcpServers: [],
      ...(extra.systemPrompt ? { systemPrompt: extra.systemPrompt } : {}),
      ...(meta ? { _meta: meta } : {}),
    }, START_MS);
    if (typeof res.sessionId !== "string") throw new AgentError("OperationError", `${this.spec.name} did not open a session`);
    if (this.spec.enforceMode && res.modes?.currentModeId !== this.spec.enforceMode) {
      await this.rpc.request("session/set_mode", { sessionId: res.sessionId, modeId: this.spec.enforceMode }, START_MS);
    }
    this.readModels(res);
    if (this.spec.selectModelOption && this.model) {
      await this.rpc.request("session/set_config_option", { sessionId: res.sessionId, configId: "model", value: this.model }, START_MS);
    }
    return { id: res.sessionId, system, seen: [], busy: false, lastUsed: Date.now() };
  }

  /** The model list, and a check that the CLI runs the model it was started with: it falls back silently. */
  private readModels(res: Record<string, any>) {
    const option = (res.configOptions ?? []).find((o: { id?: unknown }) => o.id === "model");
    const avail: Array<{ modelId?: unknown; name?: unknown; _meta?: { totalContextTokens?: unknown } }> = res.models?.availableModels ?? [];
    const context = new Map<string, number>(avail.map((m) => [String(m.modelId), Number(m._meta?.totalContextTokens)]));
    const current: string | undefined = option ? option.currentValue : res.models?.currentModelId;
    const rawOptions: Array<{ value: unknown; name?: unknown }> = option
      ? (option.options ?? [])
      : avail.map((m) => ({ value: m.modelId, name: m.name ?? m.modelId }));
    const list: AgentModel[] = rawOptions
      .filter((o) => isModelId(o.value))
      .map((o) => {
        const id = o.value as string;
        const size = context.get(id);
        return { id, name: String(o.name ?? id).slice(0, 200), ...(Number.isInteger(size) && size! > 0 ? { context: size } : {}) };
      });
    const availIds = avail.map((m) => m.modelId).filter(isModelId);
    const inAvail = !this.spec.checkAvailableModels || !availIds.length || availIds.some((id) => id === this.model || id.replace(/\[[^\]]+\]$/, "") === this.model);
    const known = list.some((m) => m.id === this.model) && inAvail;
    const mismatch = this.spec.selectModelOption ? !known : current !== this.model || !known;
    if (this.model && mismatch) {
      // Grok keeps a short built-in list for its whole run when xAI's took over 5 s: start afresh next time.
      this.stop();
      throw new AgentError("DataError", `${this.spec.name} doesn't offer the model ${this.model} now (it would use ${current ?? "its default"}). Try again, or choose another model.`);
    }
    const active = this.spec.selectModelOption && this.model ? this.model : current;
    this.models = [...list.filter((m) => m.id === active), ...list.filter((m) => m.id !== active)].slice(0, 200);
  }

  private tellModels(emit: Emit) {
    const now = JSON.stringify(this.models);
    if (this.late || !this.models.length || now === this.told) return;
    this.told = now;
    emit.models?.(this.models);
  }

  private close(s: Session) {
    this.sessions = this.sessions.filter((x) => x !== s);
    this.rpc.request("session/close", { sessionId: s.id }, 5000).catch(() => {});
  }

  /** Opens and closes one session, to read the model list. */
  async probe(): Promise<AgentModel[]> {
    this.close(await this.open("Answer."));
    // A late list stays short for the whole run: the next check starts the CLI afresh.
    if (this.late && !this.turns.size) this.stop();
    else this.touch();
    return this.models;
  }

  async generate(messages: AgentMessage[], emit: Emit, signal: AbortSignal): Promise<void> {
    const { system, turns } = split(messages);
    if (!turns.length) throw new AgentError("DataError", "The conversation has no message to answer");
    let session: Session | undefined;
    let prompt: Block[] = [];
    for (const s of this.sessions) {
      const rest = !s.busy && s.system === system ? continuation(s.seen, turns) : null;
      if (rest) {
        session = s;
        prompt = newTurns(rest);
        break;
      }
    }
    // Marked busy before anything is awaited, so no other conversation picks it.
    if (session) session.busy = true;
    clearTimeout(this.idle);
    if (!session) {
      session = await this.open(system);
      session.busy = true;
      this.tellModels(emit);
      prompt = transcript(turns);
      this.sessions.push(session);
    }
    const s = session;
    let killer: NodeJS.Timeout | undefined;
    const cancel = () => {
      this.rpc.notify("session/cancel", { sessionId: s.id });
      killer ??= setTimeout(() => this.child.kill("SIGKILL"), this.opts.cancelMs ?? 3000);
    };
    const turn: Turn = { emit, reply: "", cancel };
    this.turns.set(s.id, turn);
    let ok = false;
    try {
      if (signal.aborted) throw new AgentError("AbortError", "Aborted");
      signal.addEventListener("abort", cancel, { once: true });
      let res: Record<string, any> | undefined;
      let failure: unknown;
      try {
        res = await this.rpc.request("session/prompt", { sessionId: s.id, prompt });
      } catch (e) {
        failure = e;
      }
      if (turn.tool) throw new AgentError("NotAllowedError", `${this.spec.name} tried to use a tool of its own (${turn.tool}), which is off here. The answer was stopped.`);
      if (signal.aborted) throw new AgentError("AbortError", "Aborted");
      if (failure) throw failure;
      if (res!.stopReason === "refusal" && !turn.reply) throw new AgentError("OperationError", `${this.spec.name} refused to answer`);
      if (res!.stopReason === "cancelled") throw new AgentError("AbortError", "The agent cancelled the turn");
      s.seen = [...turns.map(hashTurn), hashTurn({ role: "assistant", content: turn.reply })];
      ok = true;
    } finally {
      clearTimeout(killer);
      signal.removeEventListener("abort", cancel);
      this.turns.delete(s.id);
      s.busy = false;
      s.lastUsed = Date.now();
      // After a failed or stopped turn nobody knows what the session holds.
      if (!ok) this.close(s);
      const idle = this.sessions.filter((x) => !x.busy).sort((a, b) => b.lastUsed - a.lastUsed);
      for (const old of idle.slice(MAX_IDLE_SESSIONS)) this.close(old);
      this.touch();
    }
  }
}

export class Runner {
  private processes = new Map<string, Promise<AgentProcess>>();
  private live = new Set<AgentProcess>();
  private versions = new Map<string, string | undefined>();

  constructor(private store: Store, private opts: RunnerOptions = {}) {}

  /** Whether the CLI may run, and why not. Never starts it beyond `--version`. */
  private async check(spec: AgentSpec): Promise<{ bin: string; cred: Credential; version: string } | AgentInfo> {
    const no = (state: AgentInfo["state"], detail: string, version?: string): AgentInfo => ({ id: spec.id, state, detail, ...(version ? { version } : {}), models: [] });
    const bin = this.store.config().agents[spec.id];
    if (!bin) return no("missing", `${spec.name} was not found on this computer. Install it, then run the helper's install command again.`);
    let version: string | undefined;
    try {
      version = await this.version(spec, bin);
    } catch {
      return no("missing", `${spec.name} is no longer at ${bin}. Run the helper's install command again.`);
    }
    if (!version || !spec.tested.includes(version)) {
      return no("untested", `${spec.name} ${version ?? "(unknown version)"} hasn't been tested with this helper, so it won't run. Tested: ${spec.tested.join(", ")}.`, version);
    }
    // A sign-in wins over a key: the user made it on purpose, and "logout" goes back to the key.
    const dir = this.store.signInDir(spec.id);
    const account = spec.account(dir);
    if (account) return { bin, cred: { dir, file: join(dir, "auth.json"), account }, version };
    const key = this.store.key(spec.id);
    if (!key) return no("no-key", `Sign in to ${spec.name}: run the helper's "login ${spec.id}" command in a terminal (or "key ${spec.id}" to use an API key).`, version);
    return { bin, cred: { key }, version };
  }

  /** `--version`, asked again whenever the file changes: a CLI may update itself. */
  private async version(spec: AgentSpec, bin: string): Promise<string | undefined> {
    const real = realpathSync(bin);
    const { mtimeMs, size } = statSync(real);
    const id = `${real}:${mtimeMs}:${size}`;
    if (!this.versions.has(id)) {
      const run = this.store.newRun();
      const home = spec.tempHome ? run.tempHome : run.home;
      try {
        const { stdout } = await promisify(execFile)(bin, ["--version"], { cwd: run.work, timeout: 15_000, env: { ...baseEnv(), ...spec.env(home, { key: "" }) } });
        this.versions.set(id, spec.version(stdout));
      } finally {
        this.store.endRun(run.root, run.tmp);
      }
    }
    return this.versions.get(id);
  }

  /**
   * Signs in to an agent CLI in the user's terminal. Its non-auth files go to a throwaway folder;
   * only the sign-in folder is kept.
   */
  async login(spec: AgentSpec, device: boolean): Promise<number | null> {
    const c = await this.check(spec);
    if ("state" in c && c.state !== "no-key") throw new Error(c.detail);
    const bin = this.store.config().agents[spec.id];
    const signInDir = this.store.signInDir(spec.id);
    const run = this.store.newRun();
    const home = realpathSync(spec.tempHome ? run.tempHome : run.home);
    try {
      if (spec.loginCommand) {
        const cmd = spec.loginCommand(bin, signInDir, home, device);
        const code = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(cmd.bin, cmd.args, { cwd: run.work, env: { ...baseEnv(), ...cmd.env, ...this.opts.env }, stdio: "inherit" });
          child.on("error", reject);
          child.on("close", resolve);
        });
        if (code === 0) await cmd.afterSuccess?.();
        return code;
      }
      if (spec.loginAcp) {
        const acp = spec.loginAcp(signInDir, home, device);
        const child = spawn(bin, acp.args, { cwd: run.work, env: { ...baseEnv(), ...acp.env, ...this.opts.env }, stdio: ["pipe", "pipe", "inherit"] });
        const rpc = new Rpc(child, { notify: () => {}, request: () => undefined });
        child.on("error", (e) => rpc.close(e));
        child.on("close", (code) => rpc.close(new Error(`${spec.name} stopped (exit code ${code})`)));
        try {
          await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "chrome-llm-platform", version: "1" } }, START_MS);
          await rpc.request("authenticate", { methodId: acp.methodId }, LOGIN_MS);
          await acp.afterSuccess?.();
          return 0;
        } finally {
          child.kill("SIGTERM");
        }
      }
      throw new Error(`${spec.name} does not support account sign-in`);
    } finally {
      this.store.endRun(run.root, run.tmp);
    }
  }

  /** Signs out of an agent CLI using its own logout command when it has one. */
  async logout(spec: AgentSpec): Promise<void> {
    if (!spec.logoutCommand) return;
    const c = await this.check(spec);
    if ("state" in c && c.state !== "no-key") throw new Error(c.detail);
    const bin = this.store.config().agents[spec.id];
    const signInDir = this.store.signInDir(spec.id);
    const run = this.store.newRun();
    const home = realpathSync(spec.tempHome ? run.tempHome : run.home);
    try {
      const cmd = spec.logoutCommand(bin, signInDir, home);
      await new Promise<number | null>((resolve, reject) => {
        const child = spawn(cmd.bin, cmd.args, { cwd: run.work, env: { ...baseEnv(), ...cmd.env, ...this.opts.env }, stdio: "inherit" });
        child.on("error", reject);
        child.on("close", resolve);
      });
    } finally {
      this.store.endRun(run.root, run.tmp);
    }
  }

  private process(spec: AgentSpec, model: string | undefined, bin: string, cred: Credential): Promise<AgentProcess> {
    // A changed key, account or CLI gets a new process.
    const id = JSON.stringify([spec.id, model ?? "", bin, cred]);
    const running = this.processes.get(id);
    if (running) return running;
    let self: AgentProcess | undefined;
    const started = AgentProcess.start(spec, model, bin, cred, this.store, this.opts, () => {
      if (this.processes.get(id) === started) this.processes.delete(id);
      if (self) this.live.delete(self);
    });
    this.processes.set(id, started);
    started.then((p) => {
      self = p;
      if (!p.dead) this.live.add(p);
    }, () => this.processes.get(id) === started && this.processes.delete(id));
    return started;
  }

  async agents(): Promise<AgentInfo[]> {
    return Promise.all(AGENT_SPECS.map(async (spec): Promise<AgentInfo> => {
      const c = await this.check(spec);
      if ("state" in c) return c;
      try {
        const p = await this.process(spec, undefined, c.bin, c.cred);
        return { id: spec.id, state: "ready", version: c.version, models: await p.probe() };
      } catch (e) {
        return { id: spec.id, state: "error", version: c.version, detail: (e as Error).message.slice(0, 1000), models: [] };
      }
    }));
  }

  async generate(agent: string, model: string | undefined, messages: AgentMessage[], emit: Emit, signal: AbortSignal): Promise<void> {
    const spec = findSpec(agent);
    if (!spec) throw new AgentError("NotSupportedError", `Unknown agent ${agent}`);
    const c = await this.check(spec);
    if ("state" in c) throw new AgentError(c.state === "no-key" ? "NotAllowedError" : "NotSupportedError", c.detail!);
    if (signal.aborted) throw new AgentError("AbortError", "Aborted");
    const p = await this.process(spec, model, c.bin, c.cred);
    if (signal.aborted) throw new AgentError("AbortError", "Aborted");
    await p.generate(messages, emit, signal);
  }

  /** Every CLI ends with the helper. */
  close() {
    for (const p of this.live) p.kill();
    this.live.clear();
    this.processes.clear();
  }
}
