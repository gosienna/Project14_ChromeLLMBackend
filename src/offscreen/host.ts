// Offscreen host: owns the model. One WebGPU device, at most one loaded local model, the
// session map (chat history keyed by session id) and the generation loop. Streams tokens back
// to the service worker by request id. Shared by every tab and site.

import { toWireError, LLMError } from "../shared/errors";
import type { AdminOp, BackendSpec, FromHost, HostRequest, HostStatus, ToHost } from "../shared/host-protocol";
import { estimateTokens, MAX_TOOL_ROUNDS, randomId, type ChatMessage, type DistributiveOmit, type PageResponse, type SessionInfo, type ToolCall, type ToolDecl, type Usage } from "../shared/protocol";
import type { Backend } from "./backend";
import { checkInputs } from "./inputs";
import { AgentBackend, AgentCalls } from "./agent-backend";
import { CloudBackend } from "./cloud-backend";
import { nanoSupported } from "./engines/nano";
import { LocalBackend, LocalRuntime } from "./local-runtime";
import { withTools } from "./tools/with-tools";
import { installLargeFetch } from "./large-fetch";
import { sanitizeTrace } from "./trace";
import { fetchProviderModels } from "../shared/provider-models";
import type { TavilyOutcome } from "../shared/search";
import { receivedCap, toolRoundLimit } from "../shared/settings";
import { roundNote, withNote } from "./tool-rounds";
import { disposeModuleSandbox, moduleToolsRunning, runModuleTool } from "./module-tools";
import { DiagLog, errInfo } from "../shared/diag";

// Before any engine fetch: GGUFs over 2 GiB (MedGemma 27B) are downloaded in ranges.
installLargeFetch();

declare const __VERSION__: string;
declare const __TEST__: boolean;
/** The live-backend test build: test hooks, real timeouts. */
declare const __LIVE__: boolean;

interface Session {
  id: string;
  origin: string;
  owner: string;
  backendId: string;
  backend: Backend;
  history: ChatMessage[];
  /** Tools the page declared at create(); their execute() functions stay in the page. */
  tools?: ToolDecl[];
  temperature: number;
  topK: number;
  quota: number;
  /** Longest single reply, as reported to the extension UI; each prompt applies the current limits again. */
  maxOutput: number;
  /** Tokens the tool declarations take, which no engine's count includes; kept out of the history's share of the quota. */
  toolTokens: number;
  usage: number;
  running: Set<AbortController>;
  /** Prompts on one session run in order so history stays consistent. */
  chain: Promise<unknown>;
  /** Last create, clone or request on it: the session cap evicts the least recently used. */
  lastUsed: number;
}

const runtime = new LocalRuntime();
const capsReady = runtime.migrateStorage().catch(() => {}).then(() => runtime.probe());
const sessions = new Map<string, Session>();
/** Tool calls waiting for the page's result, keyed `${prompt rid}:${callId}`. */
const toolWaiters = new Map<string, { origin: string; resolve: (r: { result: string; isError: boolean }) => void }>();
/** Prompts at their tool-round limit waiting for the user's choice (extension chats), by prompt rid. */
const limitWaiters = new Map<string, { origin: string; resolve: (more: number) => void }>();
/** At most one live token-count update per this long while a reply streams. */
const LIVE_USAGE_MS = 250;
/**
 * A generation round with no output for this long is taken to be stuck (a wedged engine, a
 * stalled provider stream) and fails with an error instead of leaving the page waiting forever.
 * Local models get longer: a long prompt's prefill, or reloading an idle-unloaded model, is slow.
 */
const STALL_MS = __TEST__ && !__LIVE__ ? { local: 3_000, cloud: 3_000, agent: 3_000 } : ({ local: 300_000, cloud: 180_000, agent: 180_000 } as const);
/** In-flight requests by rid, with the origin that made them (for the popup's Force stop). */
const running = new Map<string, { controller: AbortController; origin: string }>();
let port: chrome.runtime.Port | null = null;
let busy = 0;
/** Request diagnostics (ids, kinds, timings; no content), read with the `diagnostics` admin op. */
const diag = new DiagLog("host");

function post(msg: FromHost): boolean {
  if (!port) return false;
  try {
    port.postMessage(msg);
    return true;
  } catch {
    /* worker restarting; it reconnects */
    return false;
  }
}

function respond(rid: string, res: DistributiveOmit<PageResponse, "id">, extra: Partial<Extract<FromHost, { type: "res" }>> = {}) {
  const sent = post({ type: "res", rid, res: { ...res, id: rid } as PageResponse, ...extra });
  const how = sent ? "sent" : "DROPPED (no worker port)";
  if (res.kind === "done" || res.kind === "result" || res.kind === "error") diag.end(`${how} ${res.kind}`, rid, res.kind === "error" ? `${res.name}: ${res.message}` : undefined);
  else diag.message(how, rid, res.kind, res.kind === "tool-call" ? res.name : undefined);
}

function sessionCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of sessions.values()) counts[s.origin] = (counts[s.origin] ?? 0) + 1;
  return counts;
}

const sessionsChanged = () => post({ type: "sessions", sessions: sessionCounts() });

// Keep the service worker alive while work is in flight (model downloads can be long and silent).
setInterval(() => {
  if (busy > 0 || runtime.downloadingKey || moduleToolsRunning() > 0) post({ type: "keepalive" });
}, 20_000);

/** Requests to agent CLIs, through the worker. */
const agentCalls = new AgentCalls((msg) => (msg.type === "generate" || msg.type === "abort") && post({ type: "agent", msg }));

function makeBackend(spec: BackendSpec, req: HostRequest): Backend {
  if (spec.kind === "agent") return new AgentBackend(spec, agentCalls);
  return spec.kind === "local"
    ? new LocalBackend(runtime, spec.model, spec.engine, req.idleUnloadMinutes, req.limits.maxContext, spec.reasoning)
    : new CloudBackend(spec);
}

async function pickBackend(req: HostRequest): Promise<{ id: string; backend: Backend } | null> {
  await capsReady;
  for (const { id, spec } of req.backends ?? []) {
    const backend = makeBackend(spec, req);
    if ((await backend.availability()) !== "unavailable") return { id, backend };
  }
  return null;
}

function getSession(req: HostRequest, sessionId: string): Session {
  const s = sessions.get(sessionId);
  // Sessions are bound to the origin that created them.
  if (!s || s.origin !== req.origin) throw new LLMError("InvalidStateError", "Unknown or destroyed session");
  // After a service worker restart the page reconnects under a new owner id.
  s.owner = req.owner;
  s.lastUsed = Date.now();
  return s;
}

const info = (s: Session): SessionInfo => ({ sessionId: s.id, temperature: s.temperature, topK: s.topK, inputUsage: s.usage, inputQuota: s.quota, maxOutputTokens: s.maxOutput });

function runningCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { origin } of running.values()) counts[origin] = (counts[origin] ?? 0) + 1;
  return counts;
}

function destroySession(s: Session) {
  for (const c of s.running) c.abort();
  sessions.delete(s.id);
}

/**
 * Make room under the origin's session cap. The least recently used idle session goes, so a
 * conversation in use outlives one-off sessions and ones left behind by a closed or restarted
 * page. A session in the middle of a reply is never evicted.
 */
function makeRoom(req: HostRequest) {
  const mine = [...sessions.values()].filter((s) => s.origin === req.origin);
  if (mine.length < req.limits.maxSessions) return;
  const idle = mine.filter((s) => s.running.size === 0).sort((a, b) => a.lastUsed - b.lastUsed);
  const evict = idle.slice(0, mine.length - req.limits.maxSessions + 1);
  if (!evict.length) throw new LLMError("QuotaExceededError", "Too many sessions are answering at once for this site");
  for (const s of evict) {
    diag.add("session limit: evicted least recently used session", req.rid, `${s.id} · ${s.backendId} · unused for ${Math.round((Date.now() - s.lastUsed) / 1000)} s`);
    destroySession(s);
  }
  sessionsChanged();
}

/**
 * Drop the oldest non-system turns until the conversation fits the quota. Turns from `keepFrom`
 * on are never dropped (by default the newest). A tool call goes together with its results, so
 * no result is left without the call it answers. What still does not fit is cut from the system
 * prompt, then from earlier turns: Gemini and the other cloud models reject the whole request
 * when the prompt is over the input cap.
 */
async function fitToQuota(s: Session, messages: ChatMessage[], keepFrom = messages.length - 1): Promise<{ messages: ChatMessage[]; tokens: number }> {
  return fitMessages(s.backend, messages, historyQuota(s.quota, s.toolTokens), keepFrom);
}

/** What the conversation may use once the tool declarations have their share (at least half the quota). */
const historyQuota = (quota: number, toolTokens: number) => Math.max(Math.floor(quota / 2), quota - toolTokens);

async function fitMessages(backend: Backend, messages: ChatMessage[], quota: number, keepFrom = messages.length - 1): Promise<{ messages: ChatMessage[]; tokens: number }> {
  let msgs = messages.map((m) => ({ ...m }));
  let tokens = await backend.countTokens(msgs);
  while (tokens > quota) {
    const i = msgs.findIndex((m, idx) => m.role !== "system" && idx < keepFrom - (messages.length - msgs.length));
    if (i < 0) break;
    let n = 1;
    while (msgs[i + n]?.role === "tool") n++;
    msgs = [...msgs.slice(0, i), ...msgs.slice(i + n)];
    tokens = await backend.countTokens(msgs);
  }
  const clipOrder = [
    ...msgs.map((m, i) => (m.role === "system" ? i : -1)).filter((i) => i >= 0),
    ...msgs.map((m, i) => (m.role === "system" ? -1 : i)).filter((i) => i >= 0),
  ];
  for (const index of clipOrder) {
    if (tokens <= quota) break;
    let content = msgs[index].content;
    for (let n = 0; n < 12 && tokens > quota && content.length > 0; n++) {
      const next = Math.floor(content.length * (quota / tokens) * 0.9);
      if (next >= content.length) break;
      content = content.slice(0, Math.max(0, next));
      msgs[index] = { ...msgs[index], content };
      tokens = await backend.countTokens(msgs);
    }
  }
  if (tokens > quota) throw new LLMError("QuotaExceededError", `Input (${tokens} tokens) exceeds the session quota (${quota})`);
  return { messages: msgs, tokens };
}

/** Why a round was given up: for cloud calls, the stage the provider call stopped at. */
function stallMessage(backend: Backend, stallMs: number, wire: string, sinceWire: number): string {
  const secs = Math.round(stallMs / 1000);
  if (backend.kind === "local") return `The model stopped responding (no output for ${secs} s). The conversation may be too long for it: try New chat.`;
  const name = backend.describe().backend;
  const ago = `${Math.round(sinceWire / 1000)} s`;
  if (wire === "request sent") return `${name} did not answer: no response ${ago} after the request was sent. Send again to retry.`;
  if (wire.startsWith("response ")) return `${name} answered (${wire.slice(9)}) but sent nothing for ${ago}. Send again to retry.`;
  if (wire === "first bytes") return `${name}'s reply stopped arriving (nothing for ${secs} s). Send again to retry.`;
  return `${name} stopped responding (no output for ${secs} s). Send again to retry.`;
}

/**
 * Extension chats: the prompt used its last tool round and the model wants more. Ask the user and
 * wait for how many more rounds to allow (0: answer now), or for the prompt to be aborted.
 */
function askToolLimit(rid: string, origin: string, limit: number, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (limitWaiters.delete(rid)) diag.add("tool-limit wait aborted", rid);
      reject(new LLMError("AbortError", "Aborted"));
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    limitWaiters.set(rid, {
      origin,
      resolve: (more) => {
        diag.add("tool-limit reply", rid, more ? `${more} more rounds` : "answer now");
        signal.removeEventListener("abort", onAbort);
        limitWaiters.delete(rid);
        resolve(more);
      },
    });
    respond(rid, { kind: "tool-limit", limit });
  });
}

/** Ask the page to run a tool and wait for its result, or for the prompt to be aborted. */
function callTool(rid: string, origin: string, call: ToolCall, signal: AbortSignal): Promise<string> {
  // The page sees a host-made id: provider ids vary in format, and the page never needs them.
  const callId = randomId();
  const key = `${rid}:${callId}`;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (toolWaiters.delete(key)) diag.add("tool wait aborted", rid, callId);
      reject(new LLMError("AbortError", "Aborted"));
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    toolWaiters.set(key, {
      origin,
      resolve: ({ result, isError }) => {
        diag.add("tool-result matched", rid, `${callId}${isError ? " · error" : ""}`);
        signal.removeEventListener("abort", onAbort);
        toolWaiters.delete(key);
        resolve(isError ? `Error: ${result}` : result);
      },
    });
    respond(rid, { kind: "tool-call", callId, name: call.name, arguments: call.arguments });
  });
}

async function handle(req: HostRequest): Promise<void> {
  const { rid } = req;
  const r = req.req;
  switch (r.kind) {
    case "availability": {
      const picked = await pickBackend(req);
      return respond(rid, { kind: "result", value: picked ? await picked.backend.availability() : "unavailable" });
    }
    case "params": {
      const picked = await pickBackend(req);
      if (!picked) throw new LLMError("NotSupportedError", "No backend available");
      return respond(rid, { kind: "result", value: picked.backend.params() });
    }
    case "info": {
      const picked = await pickBackend(req);
      const d = picked?.backend.describe() ?? { name: "none", backend: "unavailable" };
      return respond(rid, {
        kind: "result",
        value: { ...d, images: picked?.backend.acceptsImages() ?? false, inputs: picked?.backend.inputs() ?? ["text"], tools: picked?.backend.toolMode() ?? "prompted", version: __VERSION__ },
      });
    }
    case "create": {
      // Sites that start a "new chat" without destroying the old session would otherwise get
      // stuck at the cap forever; evict the least recently used one instead of leaking/throwing.
      makeRoom(req);
      const picked = await pickBackend(req);
      if (!picked) throw new LLMError("NotSupportedError", "The model is unavailable on this device");
      diag.add("create: backend picked", rid, picked.id);
      const { backend } = picked;
      const controller = new AbortController();
      running.set(rid, { controller, origin: req.origin });
      try {
        const progress = (f: number) => r.monitor && respond(rid, { kind: "progress", loaded: f });
        progress(0);
        await backend.prepare(progress);
        progress(1);
      } finally {
        running.delete(rid);
      }
      if (controller.signal.aborted) throw new LLMError("AbortError", "Aborted");
      const p = backend.params();
      const tools = r.options.tools?.length ? r.options.tools : undefined;
      const ready = tools ? withTools(backend) : backend;
      // The user's token limits apply to local models; API calls use the model's own window.
      const modelWindow = ready.maxInput?.() ?? ready.contextWindow();
      const quota = ready.kind === "local" ? Math.min(modelWindow, receivedCap(req.limits.maxContext)) : modelWindow;
      const toolTokens = tools ? estimateTokens(JSON.stringify(tools)) : 0;
      const initial = r.options.initialPrompts ?? [];
      const fitted = initial.length ? await fitMessages(ready, initial, historyQuota(quota, toolTokens), initial.length) : { messages: [], tokens: 0 };
      const s: Session = {
        id: randomId(),
        origin: req.origin,
        owner: req.owner,
        backendId: picked.id,
        backend: ready,
        history: fitted.messages,
        tools,
        temperature: r.options.temperature ?? p.defaultTemperature,
        topK: Math.min(r.options.topK ?? p.defaultTopK, p.maxTopK),
        quota,
        maxOutput: Math.min(ready.kind === "local" ? receivedCap(req.limits.maxOutputTokens) : Number.MAX_SAFE_INTEGER, ready.maxOutput?.() ?? Number.MAX_SAFE_INTEGER, quota),
        toolTokens,
        usage: fitted.tokens,
        running: new Set(),
        chain: Promise.resolve(),
        lastUsed: Date.now(),
      };
      sessions.set(s.id, s);
      sessionsChanged();
      return respond(rid, { kind: "result", value: info(s) }, { sessionBackend: s.backendId });
    }
    case "clone": {
      const src = getSession(req, r.sessionId);
      if ((sessionCounts()[req.origin] ?? 0) >= req.limits.maxSessions) {
        throw new LLMError("QuotaExceededError", "Too many open sessions for this site");
      }
      const s: Session = { ...src, id: randomId(), owner: req.owner, history: [...src.history], running: new Set(), chain: Promise.resolve(), lastUsed: Date.now() };
      sessions.set(s.id, s);
      sessionsChanged();
      return respond(rid, { kind: "result", value: info(s) }, { sessionBackend: s.backendId });
    }
    case "prompt": {
      const s = getSession(req, r.sessionId);
      checkInputs(s.backend, r.input);
      const controller = new AbortController();
      running.set(rid, { controller, origin: req.origin });
      s.running.add(controller);
      const run = async () => {
        diag.add("prompt: running (earlier prompts on the session are done)", rid);
        if (controller.signal.aborted) throw new LLMError("AbortError", "Aborted");
        let working = [...s.history, ...r.input];
        // The prompt's last message and the tool rounds after it are never trimmed.
        let keepFrom = working.length - 1;
        const usage: Usage = { inputTokens: 0, outputTokens: 0 };
        let used = 0;
        const reportUsage = (inputUsage: number) => {
          if (req.trace) respond(rid, { kind: "usage", inputUsage });
        };
        /** Rounds that may offer tools; a chat's Continue raises it. */
        let limit = toolRoundLimit(req.limits);
        // Generate; while the model calls tools, have the page run them and generate again.
        for (let round = 0; ; round++) {
          const before = working.length;
          const { messages, tokens } = await fitToQuota(s, working, keepFrom);
          keepFrom -= before - messages.length;
          // The extension UI's token meter: exact at the start of a round and at its end, estimated in between.
          reportUsage(tokens);
          let writtenChars = 0;
          let lastLive = 0;
          const writing = (chars: number) => {
            writtenChars += chars;
            const now = Date.now();
            if (now - lastLive >= LIVE_USAGE_MS) {
              lastLive = now;
              reportUsage(tokens + Math.ceil(writtenChars / 4));
            }
          };
          // At the limit, an extension chat asks the user; everyone else gets the answer without tools.
          if (s.tools && round === limit && req.askAtToolLimit) {
            const more = await askToolLimit(rid, s.origin, limit, controller.signal);
            limit += Math.min(Math.max(0, Math.floor(more)), MAX_TOOL_ROUNDS);
          }
          const offered = s.tools && round < limit ? s.tools : undefined;
          /** No more tool rounds: the tools are listed (where the provider needs them) but not callable. */
          const final = !!s.tools && !offered;
          const note = s.tools ? roundNote(round, limit, final) : null;
          const sent = withNote(messages, note);
          const reserved = s.tools ? s.toolTokens : 0;
          if (offered) respond(rid, { kind: "tool-round", round: round + 1, limit });
          // This round's own signal: the prompt's abort, or the stall watchdog.
          const roundCtl = new AbortController();
          const stopRound = () => roundCtl.abort();
          if (controller.signal.aborted) roundCtl.abort();
          else controller.signal.addEventListener("abort", stopRound, { once: true });
          const stallMs = STALL_MS[s.backend.kind];
          let stalled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const alive = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              stalled = true;
              roundCtl.abort();
            }, stallMs);
          };
          let out = "";
          let result;
          /** The provider call's last stage, for the stall message (cloud backends). */
          let wire = "";
          let wireAt = Date.now();
          diag.add(`round ${round}: generate`, rid, `${s.backend.kind} ${s.backendId} · ${messages.length} msgs · ${tokens} tok${offered ? ` · ${offered.length} tools · round ${round + 1}/${limit}` : final ? " · tool limit reached" : ""}`);
          try {
            alive();
            const gen = s.backend.generate(
              sent,
              {
                temperature: s.temperature,
                topK: s.topK,
                maxTokens: Math.min(
                  s.backend.kind === "local" ? receivedCap(req.limits.maxOutputTokens) : Number.MAX_SAFE_INTEGER,
                  s.backend.maxOutput?.() ?? Number.MAX_SAFE_INTEGER,
                  Math.max(16, s.quota - tokens - reserved - (note ? estimateTokens(note) : 0)),
                ),
                onReasoning: (text) => {
                  alive();
                  writing(text.length);
                  respond(rid, { kind: "reasoning", text });
                },
                // A long tool call is output too: it keeps the round alive and shows in the extension UI.
                onToolInput: (index, name, text) => {
                  alive();
                  writing(text.length);
                  respond(rid, { kind: "tool-input", round, index, name, text });
                },
                ...(offered ? { tools: offered } : final ? { tools: s.tools, toolChoice: "none" as const } : {}),
                onActivity: alive,
                onWire: (stage, info) => {
                  wire = stage;
                  wireAt = Date.now();
                  diag.add(`round ${round}: wire ${stage}`, rid, info);
                },
                ...(req.trace ? { onTrace: (t) => respond(rid, { kind: "trace", round, trace: sanitizeTrace(t) as typeof t }) } : {}),
              },
              roundCtl.signal,
            );
            let step = await gen.next();
            while (!step.done) {
              alive();
              out += step.value;
              writing(step.value.length);
              respond(rid, { kind: "chunk", text: step.value });
              step = await gen.next();
            }
            result = step.value;
            diag.add(`round ${round}: generate finished`, rid, `${result.toolCalls?.length ?? 0} tool calls · out ${result.outputTokens} tok`);
          } catch (e) {
            diag.add(`round ${round}: generate threw`, rid, `${stalled ? "stalled · " : ""}${errInfo(e)}`);
            if (stalled && !controller.signal.aborted) {
              throw new LLMError("OperationError", stallMessage(s.backend, stallMs, wire, Date.now() - wireAt));
            }
            throw e;
          } finally {
            clearTimeout(timer);
            controller.signal.removeEventListener("abort", stopRound);
          }
          usage.inputTokens += result.inputTokens;
          usage.outputTokens += result.outputTokens;
          used = tokens + result.outputTokens;
          reportUsage(used);
          const calls = offered ? (result.toolCalls ?? []) : [];
          working = [...messages, { role: "assistant", content: out, ...(calls.length ? { toolCalls: calls } : {}) }];
          if (!calls.length) break;
          const results = await Promise.all(calls.map((c) => callTool(rid, s.origin, c, controller.signal)));
          diag.add(`round ${round}: all tool results in`, rid);
          working.push(...calls.map((c, i): ChatMessage => ({ role: "tool", toolCallId: c.id, name: c.name, content: results[i] })));
          reportUsage(used + estimateTokens(results.join("")));
        }
        s.history = working;
        s.usage = used;
        respond(rid, { kind: "done", inputUsage: s.usage }, { usage: { ...usage, origin: s.origin, backendId: s.backendId, ...(s.backend.kind !== "local" ? { model: s.backend.describe().name } : {}) } });
      };
      diag.add("prompt: queued on session", rid, r.sessionId);
      const p = s.chain.then(run, run);
      s.chain = p.catch(() => {});
      try {
        await p;
      } finally {
        running.delete(rid);
        s.running.delete(controller);
      }
      return;
    }
    case "append": {
      const s = getSession(req, r.sessionId);
      checkInputs(s.backend, r.input);
      const { messages, tokens } = await fitToQuota(s, [...s.history, ...r.input]);
      s.history = messages;
      s.usage = tokens;
      return respond(rid, { kind: "result", value: s.usage });
    }
    case "measure": {
      const s = getSession(req, r.sessionId);
      return respond(rid, { kind: "result", value: await s.backend.countTokens(r.input) });
    }
    case "destroy": {
      const s = sessions.get(r.sessionId);
      if (s && s.origin === req.origin) {
        destroySession(s);
        sessionsChanged();
      }
      return;
    }
    case "abort":
      diag.add(running.has(r.target) ? "abort" : "abort (not running)", r.target);
      running.get(r.target)?.controller.abort();
      return;
    case "tool-result": {
      const w = toolWaiters.get(`${r.target}:${r.callId}`);
      if (w?.origin === req.origin) w.resolve(r);
      else diag.add("tool-result UNMATCHED (prompt gone or wrong id)", r.target, r.callId);
      return;
    }
    case "tool-limit-reply": {
      const w = limitWaiters.get(r.target);
      if (w?.origin === req.origin) w.resolve(r.more);
      else diag.add("tool-limit-reply UNMATCHED (prompt gone or not asking)", r.target);
      return;
    }
  }
}

async function handleAdmin(rid: string, op: AdminOp): Promise<unknown> {
  await capsReady;
  switch (op.op) {
    case "status": {
      const status: HostStatus = {
        caps: runtime.caps,
        loaded: runtime.loaded,
        downloading: runtime.downloadingKey,
        downloaded: runtime.downloaded(),
        nano: nanoSupported(),
        sessions: sessionCounts(),
        running: runningCounts(),
        crossOriginIsolated: self.crossOriginIsolated,
      };
      return status;
    }
    case "download":
      busy++;
      try {
        await runtime.ensure(op.model, op.engine, op.maxContext, (loaded) => post({ type: "admin-progress", rid, loaded }));
        runtime.touch(10);
      } finally {
        busy--;
      }
      return runtime.loaded;
    case "deleteModel":
      await runtime.deleteModel(op.model);
      return null;
    case "unload":
      await runtime.unload();
      return null;
    case "revokeOrigin":
      for (const s of [...sessions.values()]) if (s.origin === op.origin) destroySession(s);
      sessionsChanged();
      disposeModuleSandbox(op.origin);
      return null;
    case "webSearch":
      return tavilySearch(op.apiKey, op.query, op.maxResults, op.includeImages);
    case "runModuleTool":
      return runModuleTool(op);
    case "listModels":
      return fetchProviderModels(op.provider, op.apiKey, fetch, AbortSignal.timeout(20_000));
    case "stop": {
      // The user's Force stop: abort in-flight and queued requests, even ones whose page is stuck.
      let stopped = 0;
      for (const { controller, origin } of running.values()) {
        if (op.origin && origin !== op.origin) continue;
        controller.abort();
        stopped++;
      }
      return stopped;
    }
    case "releaseOwner":
      for (const s of [...sessions.values()]) if (s.owner === op.owner) destroySession(s);
      sessionsChanged();
      return null;
    case "diagnostics":
      return diag.dump({
        workerPort: !!port,
        busy,
        running: [...running.keys()],
        toolWaiters: [...toolWaiters.keys()],
        limitWaiters: [...limitWaiters.keys()],
        sessions: [...sessions.values()].map((s) => ({ id: s.id, origin: s.origin, owner: s.owner, backend: s.backendId, messages: s.history.length, usage: s.usage, running: s.running.size, unusedMs: Date.now() - s.lastUsed })),
        loaded: runtime.loaded,
      });
  }
}

/**
 * Tavily Search, basic depth (1 credit). Ported from Project05's web_search tool. Failures come
 * back with their status so the router can decide whether to fall back to Google.
 */
async function tavilySearch(apiKey: string, query: string, maxResults: number, includeImages = false): Promise<TavilyOutcome> {
  let res: Response;
  try {
    res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query,
        search_depth: "basic",
        max_results: maxResults,
        include_answer: false,
        ...(includeImages ? { include_images: true, include_image_descriptions: true } : {}),
      }),
    });
  } catch (e) {
    return { ok: false, status: "network", message: String((e as Error)?.message ?? e) };
  }
  const body = (await res.json().catch(() => null)) as {
    query?: string;
    results?: Array<{ title: string; url: string; content: string; score?: number }>;
    images?: Array<string | { url: string; description?: string }>;
    detail?: unknown;
    error?: unknown;
  } | null;
  if (!res.ok) return { ok: false, status: res.status, message: `Tavily: ${JSON.stringify(body?.detail ?? body?.error ?? res.status)}` };
  const results = (body?.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content, score: r.score ?? null }));
  if (!includeImages) return { ok: true, query: body?.query ?? query, results };
  // Plain urls, or { url, description } with include_image_descriptions.
  const images = (body?.images ?? [])
    .map((i) => (typeof i === "string" ? { url: i } : { url: i.url, ...(i.description ? { description: i.description } : {}) }))
    .filter((i) => typeof i.url === "string" && /^https?:\/\//.test(i.url))
    .slice(0, maxResults);
  return { ok: true, query: body?.query ?? query, results, images };
}

chrome.runtime.onConnect.addListener((p) => {
  if (p.name !== "llm-host") return;
  diag.add(port ? "worker connected (replacing an open port)" : "worker connected");
  port = p;
  p.onMessage.addListener((msg: ToHost) => {
    if (msg.type === "req") {
      busy++;
      diag.add(`got ${msg.req.kind}`, msg.rid, "sessionId" in msg.req ? msg.req.sessionId : msg.req.kind === "abort" || msg.req.kind === "tool-result" || msg.req.kind === "tool-limit-reply" ? msg.req.target : undefined);
      handle(msg)
        .catch((e) => respond(msg.rid, { kind: "error", ...toWireError(e) }))
        .finally(() => busy--);
    } else if (msg.type === "agent-reply") {
      agentCalls.receive(msg.msg);
    } else if (msg.type === "admin") {
      handleAdmin(msg.rid, msg.admin).then(
        (value) => post({ type: "admin-res", rid: msg.rid, ok: true, value }),
        (e) => post({ type: "admin-res", rid: msg.rid, ok: false, error: String(e?.message ?? e) }),
      );
    }
  });
  p.onDisconnect.addListener(() => {
    diag.add(port === p ? "worker disconnected" : "old worker port disconnected");
    if (port !== p) return;
    port = null;
    agentCalls.failAll();
  });
  sessionsChanged();
});

chrome.runtime.sendMessage({ type: "host-ready" }).catch(() => {});
