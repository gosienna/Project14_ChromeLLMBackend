// Starts one agent CLI in a private folder and gets it ready to take sessions: shared by the plain
// models (runner.ts) and the agents' own chats (agent-chat.ts).

import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname } from "node:path";
import { isModelId } from "../../../src/shared/agent-protocol";
import type { AgentModel } from "../../../src/shared/agents";
import type { AgentSpec, Credential } from "./agents";
import { Rpc, type RpcHandlers } from "./rpc";
import type { Store } from "./store";

export class AgentError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
  }
}

export interface RunnerOptions {
  /** Stop a CLI that has had no conversation for this long. */
  idleMs?: number;
  /** How long an aborted turn may take to end before the CLI is killed. */
  cancelMs?: number;
  /** Instead of the agent's own `chat.maxCallMs`. */
  callMs?: number;
  /** Added to the CLI's environment: the mock-API test points it at a local server. */
  env?: Record<string, string>;
  /** The sandbox and tool settings under test (the mock-API test's trap check). */
  sessionMeta?: (meta: Record<string, any>) => Record<string, any>;
  /** Mutate the private config folder after `spec.prepare` (the mock-API test's trap check). */
  prepare?: (home: string) => void;
}

export const START_MS = 30_000;

export const INITIALIZE = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "chrome-llm-platform", version: "1" } };

/** What the CLI may see of the environment: no keys or tokens of the user's shell. */
export function baseEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: homedir(), TMPDIR: tmpdir() };
  for (const k of ["LANG", "LC_ALL", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  return env;
}

export interface Launch {
  spec: AgentSpec;
  model?: string;
  bin: string;
  cred: Credential;
  /** For an agent's own chat: its system prompt. Absent for a plain model. */
  chat?: { system: string };
}

/** One running CLI. */
export class Cli {
  readonly rpc: Rpc;
  readonly home: string;
  readonly work: string;
  private child: ChildProcess;
  private run: { root: string; home: string; tmp: string; tempHome: string; work: string };
  private stderr = "";
  /** What `initialize` answered. */
  init: Record<string, any> = {};
  dead = false;

  private constructor(private at: Launch, private store: Store, opts: RunnerOptions, handlers: RpcHandlers, onEnd: (why: AgentError) => void) {
    const { spec, cred, model, bin, chat } = at;
    this.run = store.newRun();
    // Sandbox rules match real paths.
    this.home = realpathSync(spec.tempHome ? this.run.tempHome : this.run.home);
    this.work = realpathSync(this.run.work);
    spec.prepare(this.home, cred, model, chat?.system);
    opts.prepare?.(this.home);
    this.child = spawn(bin, spec.args(model), { cwd: this.work, env: { ...baseEnv(), ...spec.env(this.home, cred), ...(chat ? spec.chat?.env : {}), ...opts.env }, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr!.on("data", (d: Buffer) => (this.stderr = (this.stderr + d).slice(-4000)));
    this.rpc = new Rpc(this.child, handlers);
    const ended = (text: string) => {
      if (this.dead) return;
      this.dead = true;
      const why = new AgentError("OperationError", text);
      this.rpc.close(why);
      this.clean();
      onEnd(why);
    };
    this.child.on("error", (e) => ended(`${spec.name} could not be started: ${e.message}`));
    // "close", not "exit": its last words on stderr say why it refused to start.
    this.child.on("close", (code, signal) => ended(`${spec.name} stopped (${signal ?? `exit code ${code}`})${this.reason()}`));
  }

  private clean() {
    this.at.spec.cleanup?.(this.home, this.at.cred);
    this.store.endRun(this.run.root, this.run.tmp);
  }

  /** The CLI's own error line, without anything else it printed. */
  private reason(): string {
    const line = this.stderr.split("\n").reverse().find((l) => /^\s*error\b/i.test(l));
    return line ? `: ${line.trim().slice(0, 300)}` : "";
  }

  /** Started and signed in, or an error and no process left. */
  static async start(at: Launch, store: Store, opts: RunnerOptions, handlers: RpcHandlers, onEnd: (why: AgentError) => void): Promise<Cli> {
    const c = new Cli(at, store, opts, handlers, onEnd);
    try {
      await c.handshake();
      return c;
    } catch (e) {
      c.stop();
      throw e;
    }
  }

  private async handshake() {
    const { spec, cred } = this.at;
    const init = (this.init = await this.rpc.request("initialize", INITIALIZE, START_MS));
    if (init.protocolVersion !== 1) throw new AgentError("NotSupportedError", `${spec.name} speaks another version of the agent protocol`);
    const again = "key" in cred ? "" : ` Sign in again: run the helper's "login ${spec.id}" command in a terminal.`;
    const methodId = spec.authMethod(cred);
    if (methodId !== null) {
      if (!(init.authMethods ?? []).some((m: { id?: unknown }) => m.id === methodId)) throw new AgentError("NotAllowedError", `${spec.name} did not accept ${"key" in cred ? "an API key" : "the saved sign-in"}.${again}`);
      await this.rpc.request("authenticate", { methodId, ...(spec.authMeta ? { _meta: spec.authMeta } : {}) }, START_MS).catch((e: Error) => {
        throw new AgentError("NotAllowedError", `${spec.name} could not sign in: ${e.message}.${again}`);
      });
    } else if (spec.verifyAuthStatus) {
      const status = await this.rpc.request("auth/status", {}, START_MS).catch(() => null);
      if (status && status.state !== "authenticated") {
        throw new AgentError("NotAllowedError", `${spec.name} did not accept ${"key" in cred ? "an API key" : "the saved sign-in"}.${again}`);
      }
    }
  }

  stop() {
    if (this.dead) return;
    const child = this.child;
    child.kill("SIGTERM");
    setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"), 2000).unref();
  }

  /** Ends without waiting for it to clean up after itself. */
  end() {
    this.child.kill("SIGKILL");
  }

  /** Ends at once, for the helper's own exit: no timers run after it. */
  kill() {
    this.child.kill("SIGKILL");
    this.clean();
  }
}

/**
 * The models a new session offers, the one it runs first. Checks that the CLI runs the model it
 * was asked for: it falls back silently. `mismatch` says what it would use instead.
 */
export function readModels(spec: AgentSpec, res: Record<string, any>, model: string | undefined): { models: AgentModel[]; current?: string; mismatch?: string } {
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
  const inAvail = !spec.checkAvailableModels || !availIds.length || availIds.some((id) => id === model || id.replace(/\[[^\]]+\]$/, "") === model);
  const known = list.some((m) => m.id === model) && inAvail;
  const wrong = !!model && (spec.selectModelOption ? !known : current !== model || !known);
  const active = spec.selectModelOption && model ? model : current;
  return {
    models: [...list.filter((m) => m.id === active), ...list.filter((m) => m.id !== active)].slice(0, 200),
    ...(isModelId(active) ? { current: active } : {}),
    ...(wrong ? { mismatch: `${spec.name} doesn't offer the model ${model} now (it would use ${current ?? "its default"}). Try again, or choose another model.` } : {}),
  };
}
