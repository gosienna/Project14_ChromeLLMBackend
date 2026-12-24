// The extension UI's client for the router's `llm-playground` port, shared by the playground and
// the workflow canvas. Each request names its backend; keys never reach these pages.

import { findModel } from "../shared/catalog";
import { findMergedCloudModel, getProviderModelLists, mergedCloudModels, type ProviderModelLists } from "../shared/provider-models";
import { randomId, type DistributiveOmit, type ModelInfo, type PageRequest, type PageResponse, type PlaygroundEnvelope, type PortNotice, type UiPing } from "../shared/protocol";
import { allProviders, getSettings } from "../shared/settings";
import { AGENTS, getAgentFacts } from "../shared/agents";
import type { TraceEntry } from "./playground/raw";
import { DiagLog, timeline, type DiagDump } from "../shared/diag";

/** This page's request diagnostics (shared/diag.ts). */
export const diag = new DiagLog("page");


export interface Handlers {
  onChunk?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onProgress?: (loaded: number) => void;
  onTrace?: (t: TraceEntry) => void;
  onToolCall?: (call: Extract<PageResponse, { kind: "tool-call" }>) => void;
  /** A tool call's arguments while the model is still writing them. */
  onToolInput?: (input: Extract<PageResponse, { kind: "tool-input" }>) => void;
  /** Tokens the conversation takes right now, while a prompt runs. */
  onUsage?: (inputUsage: number) => void;
  /** A generation round that offers tools starts: round `round` of `limit`. */
  onToolRound?: (round: number, limit: number) => void;
  /**
   * Set on a prompt to be asked at the tool-round limit: the model used all `limit` rounds and wants
   * more. Answer with `toolLimitReply`. Without it the model answers without more tools.
   */
  onToolLimit?: (limit: number) => void;
}

interface Pending extends Handlers {
  resolve: (value: unknown) => void;
  reject: (e: Error) => void;
  /** Sent on the current port (a request waiting for the liveness check is not yet). */
  posted: boolean;
}

export type Request = DistributiveOmit<PageRequest, "id">;

declare const __TEST__: boolean;
declare const __LIVE__: boolean;
const FAST = __TEST__ && !__LIVE__;

/**
 * Chrome stops an idle service worker after 30 s, and the port to it can then go dead without a
 * disconnect event: whatever is sent on it is lost and the page waits forever. So a port that has
 * been quiet this long is pinged before it carries a request.
 */
const STALE_MS = FAST ? 1_500 : 20_000;
/** A live router answers a ping at once; no pong in this time means the port is dead. */
const PING_MS = FAST ? 1_000 : 3_000;
/** While a request runs, or this long after the last one, a ping every HEARTBEAT_MS keeps the worker up. */
const KEEP_WARM_MS = 10 * 60_000;
const HEARTBEAT_MS = 20_000;

export class LlmClient {
  /** The backend used when a request doesn't name one. */
  backend = "local";
  /** Called when the port drops (extension restart, dead port, idle close): sessions are gone. */
  onDisconnect?: () => void;
  private port: chrome.runtime.Port | null = null;
  private pending = new Map<string, Pending>();
  /** Last message received on the port (or when it was opened). */
  private lastHeard = 0;
  /** Last request this page made. */
  private lastUse = 0;
  private pongWaiters = new Set<() => void>();
  private checking: Promise<void> | null = null;
  /** Posts go out in order, each after the liveness check. */
  private queue: Promise<void> = Promise.resolve();
  private heartbeat: ReturnType<typeof setInterval> | undefined;

  private connect(): chrome.runtime.Port {
    if (this.port) return this.port;
    const p = chrome.runtime.connect({ name: "llm-playground" });
    diag.add("port opened");
    this.lastHeard = Date.now();
    p.onMessage.addListener((res: PageResponse | PortNotice) => {
      if (this.port === p) this.lastHeard = Date.now();
      if (res.kind === "pong") {
        for (const w of this.pongWaiters) w();
        this.pongWaiters.clear();
        return;
      }
      if (!("id" in res)) return;
      const w = this.pending.get(res.id);
      if (!w) {
        if (res.kind === "result" || res.kind === "done" || res.kind === "error") diag.add(`late ${res.kind} (request already settled)`, res.id);
        return;
      }
      if (res.kind === "result" || res.kind === "done" || res.kind === "error") diag.end(`got ${res.kind}`, res.id, res.kind === "error" ? `${res.name}: ${res.message}` : undefined);
      else diag.message("got", res.id, res.kind, res.kind === "tool-call" ? res.name : undefined);
      switch (res.kind) {
        case "chunk":
          return w.onChunk?.(res.text);
        case "reasoning":
          return w.onReasoning?.(res.text);
        case "trace":
          return w.onTrace?.({ round: res.round, trace: res.trace });
        case "tool-call":
          return w.onToolCall?.(res);
        case "tool-input":
          return w.onToolInput?.(res);
        case "usage":
          return w.onUsage?.(res.inputUsage);
        case "tool-round":
          return w.onToolRound?.(res.round, res.limit);
        case "tool-limit":
          return w.onToolLimit?.(res.limit);
        case "progress":
          return w.onProgress?.(res.loaded);
        case "result":
          this.pending.delete(res.id);
          return w.resolve(res.value);
        case "done":
          this.pending.delete(res.id);
          return w.resolve(res.inputUsage);
        case "error":
          this.pending.delete(res.id);
          return w.reject(Object.assign(new Error(res.message), { name: res.name }));
      }
    });
    p.onDisconnect.addListener(() => {
      diag.add(this.port === p ? "port disconnected by the extension" : "old port disconnected", undefined, chrome.runtime.lastError?.message);
      if (this.port === p) this.dropPort("The extension restarted; the conversation was reset");
    });
    this.heartbeat ??= setInterval(() => void this.beat(), HEARTBEAT_MS);
    return (this.port = p);
  }

  /**
   * The port is gone: requests sent on it fail, sessions are forgotten, the next request connects
   * afresh. Requests still waiting for the liveness check go out on the new port.
   */
  private dropPort(reason: string) {
    // The router releases this port's sessions when it goes away.
    this.port = null;
    const lost = [...this.pending].filter(([, w]) => w.posted);
    if (lost.length) diag.add("port dropped", undefined, `${lost.length} pending requests fail: ${lost.map(([id]) => id).join(" ")}`);
    for (const [id, w] of lost) {
      this.pending.delete(id);
      w.reject(Object.assign(new Error(reason), { name: "OperationError" }));
    }
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.onDisconnect?.();
  }

  /** Close the port and start over: it went silent, or the page has been idle for long. */
  private closePort(reason: string) {
    const p = this.port;
    if (!p) return;
    this.dropPort(reason);
    try {
      p.disconnect();
    } catch {
      /* already dead */
    }
  }

  /** Close a port that went silent (a stopped service worker doesn't always disconnect it) and start over. */
  reconnect() {
    if (!this.port) return;
    diag.add("reconnect: port went silent");
    this.closePort("No response from the extension; the connection was reset");
  }

  /** Whether the router answers on the current port within PING_MS. */
  private ping(): Promise<boolean> {
    const p = this.port;
    if (!p) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.pongWaiters.delete(onPong);
        resolve(ok);
      };
      const onPong = () => done(true);
      const timer = setTimeout(() => done(false), PING_MS);
      this.pongWaiters.add(onPong);
      try {
        p.postMessage({ type: "ping" } satisfies UiPing);
      } catch {
        done(false);
      }
    });
  }

  /**
   * Make sure the port is alive before relying on it: one that has been quiet for STALE_MS is
   * pinged, and replaced when the router does not answer. Callers that hold a session id should
   * call this before reading it, since a replaced port forgets sessions (onDisconnect).
   */
  ensureLive(): Promise<void> {
    if (!this.port || Date.now() - this.lastHeard < STALE_MS) return Promise.resolve();
    this.checking ??= this.ping()
      .then((ok) => {
        if (ok) return;
        diag.add("port dead: no answer to a ping; reconnecting", undefined, `quiet for ${Date.now() - this.lastHeard} ms`);
        this.closePort("The connection to the extension was lost; send again");
      })
      .finally(() => (this.checking = null));
    return this.checking;
  }

  /** Every HEARTBEAT_MS: keep the worker up while the page is in use, else let the port go. */
  private async beat() {
    if (!this.port || this.checking) return;
    if (this.pending.size === 0 && Date.now() - this.lastUse > KEEP_WARM_MS) {
      diag.add("idle: closing the port");
      this.closePort("Idle");
      return;
    }
    if (!(await this.ping()) && this.port) {
      diag.add("port dead: heartbeat got no answer; reconnecting");
      this.closePort("The connection to the extension was lost; send again");
    }
  }

  /** Send after the liveness check, in call order. */
  private post(env: PlaygroundEnvelope, id?: string) {
    this.lastUse = Date.now();
    this.queue = this.queue
      .then(() => this.ensureLive())
      .then(() => {
        const w = id ? this.pending.get(id) : undefined;
        if (id && !w) return; // aborted while waiting
        this.connect().postMessage(env);
        if (w) w.posted = true;
      })
      .catch((e) => {
        diag.add("send FAILED", id, String((e as Error)?.message ?? e));
        if (id) {
          this.pending.get(id)?.reject(Object.assign(new Error("Could not reach the extension; send again"), { name: "OperationError" }));
          this.pending.delete(id);
        }
      });
  }

  request<T>(req: Request, handlers: Handlers = {}, backend = this.backend): { id: string; promise: Promise<T> } {
    const id = randomId();
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, posted: false, ...handlers });
    });
    diag.add(`send ${req.kind}`, id, backend);
    const askAtToolLimit = req.kind === "prompt" && !!handlers.onToolLimit;
    this.post({ backend, req: { ...req, id } as PageRequest, ...(askAtToolLimit ? { askAtToolLimit } : {}) }, id);
    return { id, promise };
  }

  /** Fire and forget (destroy, abort, tool-result, tool-limit-reply). */
  send(req: Request, backend = this.backend) {
    const target = req.kind === "abort" || req.kind === "tool-result" || req.kind === "tool-limit-reply" ? req.target : undefined;
    diag.add(`send ${req.kind}`, target, req.kind === "tool-result" ? `call ${req.callId}${this.pending.has(req.target) ? "" : " · prompt no longer pending"}` : undefined);
    this.post({ backend, req: { ...req, id: randomId() } as PageRequest });
  }

  /** The router drops replies to aborted requests, so settle the request here. */
  abort(target: string) {
    this.send({ kind: "abort", target });
    this.pending.get(target)?.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    this.pending.delete(target);
  }

  isPending(id: string) {
    return this.pending.has(id);
  }

  /** For diagnostics. */
  get connected() {
    return this.port !== null;
  }

  pendingIds() {
    return [...this.pending.keys()];
  }
}

/**
 * This page's, the service worker's and the offscreen host's request logs: ids, message kinds,
 * backends and timings, never prompt or reply text. `text` is one merged timeline.
 */
export async function collectDiagnostics(client?: LlmClient): Promise<{ text: string; dumps: DiagDump[] }> {
  const page = diag.dump(client ? { portOpen: client.connected, pending: client.pendingIds() } : undefined);
  let remote: DiagDump[];
  try {
    const res = (await Promise.race([
      chrome.runtime.sendMessage({ type: "diagnostics" }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the service worker did not answer within 5 s")), 5000)),
    ])) as { ok: boolean; value?: DiagDump[]; error?: string };
    remote = res?.ok && res.value ? res.value : [{ where: "worker", boot: 0, events: [], error: res?.error ?? "no answer" }];
  } catch (e) {
    remote = [{ where: "worker", boot: 0, events: [], error: String((e as Error)?.message ?? e) }];
  }
  const dumps = [page, ...remote];
  const header = dumps.map((d) => `# ${d.where}: ${d.error ?? `started ${new Date(d.boot).toISOString()}`}${d.state ? ` · state ${JSON.stringify(d.state)}` : ""}`).join("\n");
  return { text: `${header}\n\n${timeline(dumps)}`, dumps };
}

/**
 * One backend choice: [id, label, group, off]. The group is the provider (or "Local"), for an
 * <optgroup>; `off`: the provider is switched off in Settings (listed with `all`, never a default).
 */
export type BackendOption = [id: string, label: string, group?: string, off?: boolean];

/**
 * Every backend the extension UI can use: downloaded local models, then for each enabled provider
 * its model from settings (the bare provider id) followed by every model it offers as
 * "<provider>:<model>" (curated, fetched, and for Ollama the server's tags).
 */
/**
 * The backends to choose from: local models, then each provider switched on in Settings with its
 * models. `all`: also the providers that are off, grouped as "needs setup" (the chat and Build show
 * them, with the setup next to the picker or in the backend check). `agents: false`: no agent CLIs
 * (page blocks can't use them).
 */
export async function backendOptions(client: LlmClient, opts: { all?: boolean; agents?: boolean } = {}): Promise<BackendOption[]> {
  const [settings, lists] = await Promise.all([getSettings(), getProviderModelLists().catch(() => ({}) as ProviderModelLists)]);
  // Every downloaded local model ("local:<catalog id>"); the configured one is first.
  const local = await client.request<ModelInfo[]>({ kind: "models" }).promise.catch(() => [] as ModelInfo[]);
  const options: BackendOption[] = local.map((m) => [m.id, `Local · ${m.name}`, "Local"]);
  if (!local.some((m) => m.id === `local:${settings.local.modelId}`)) {
    // Not downloaded yet: "local" runs the configured model, which downloads on first message.
    const model = findModel(settings.local.modelId);
    options.unshift(["local", `Local · ${model?.name ?? settings.local.modelId}`, "Local"]);
  }
  for (const p of allProviders(settings)) {
    const cfg = settings.providers[p.id];
    if (!cfg?.enabled && !opts.all) continue;
    const group = cfg?.enabled ? p.name : `${p.name} (needs setup)`;
    const id = cfg?.model || p.defaultModel;
    const models = mergedCloudModels(p.id, lists[p.id]).filter((m) => m.offered !== false && m.id !== id);
    const off = !cfg?.enabled;
    if (id) options.push([p.id, `${p.name} · ${findMergedCloudModel(p.id, id, lists[p.id])?.name ?? id}${off ? "" : " (settings)"}`, group, off]);
    else options.push([p.id, p.name, group, off]);
    for (const m of models) options.push([`${p.id}:${m.id}`, `${p.name} · ${m.name}`, group, off]);
    if (p.id === "ollama") {
      for (const tag of settings.ollama.models) if (tag !== id && !models.some((m) => m.id === tag)) options.push([`ollama:${tag}`, `${p.name} · ${tag}`, group, off]);
    }
  }
  if (opts.agents !== false) {
    const facts = await getAgentFacts(settings.agents.enabled);
    for (const a of AGENTS) {
      const info = facts.on && !facts.status?.error ? facts.status?.agents.find((x) => x.id === a.id) : undefined;
      const off = info?.state !== "ready";
      if (off && !opts.all) continue;
      const group = off ? "Local agents (needs setup)" : "Local agents";
      options.push([a.id, off ? a.name : `${a.name} · ${info!.models[0]?.name ?? "default model"} (default)`, group, off]);
      for (const m of off ? [] : info!.models.slice(1)) options.push([`${a.id}:${m.id}`, `${a.name} · ${m.name}`, group, off]);
    }
  }
  return options;
}

/** A readable name for a backend id: its option label, else the id. */
export function backendLabel(options: BackendOption[], id: string): string {
  return options.find(([o]) => o === id)?.[1] ?? id;
}
