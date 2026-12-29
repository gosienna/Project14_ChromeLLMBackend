// Service worker: the trust boundary. Reads the caller's origin from port.sender.origin only,
// applies the consent gate, rate limits and spend caps, ensures the offscreen host exists, and
// routes requests to it. Pages never see keys, other tabs or anything but model output.

import { installGallery } from "./gallery";
import { serveAgentChats } from "./agent-chat";
import { AgentLink } from "./agent-link";
import { AGENT_STATUS_KEY, findAgent, getAgentFacts, isAgentId, withModels, type AgentModel, type AgentStatus } from "../shared/agents";
import type { FromHelper } from "../shared/agent-protocol";
import type { BridgeEnvelope } from "../bridge/bridge";
import { findModel, type EngineId } from "../shared/catalog";
import { BUILTIN_PROVIDERS, hostPatternFor, ollamaModelNames } from "../shared/providers";
import { LLMError, toWireError } from "../shared/errors";
import type { AdminOp, BackendSpec, FromHost, HostRequest, HostStatus } from "../shared/host-protocol";
import { getKey, keystoreStatus, setKey } from "../shared/keystore";
import {
  estimateMessageTokens,
  estimateTokens,
  MAX_SEARCH_RESULTS,
  parsePageRequest,
  randomId,
  type ModelInfo,
  type PageRequest,
  type PageRequestKind,
  type PageResponse,
  type PlaygroundEnvelope,
  type PortNotice,
  type UiPing,
} from "../shared/protocol";
import {
  appendUsage,
  defaultSite,
  effectiveMaxContext,
  effectiveMaxOutput,
  findProvider,
  getSettings,
  getSite,
  getUsage,
  originPattern,
  splitBackendId,
  toolRoundLimit,
  updateSite,
  type Settings,
  type SiteConfig,
  type UsageEntry,
} from "../shared/settings";
import { googlePermitted, googleSearch } from "./google-search";
import { runSearch, type SearchDeps } from "./search";
import { fetchImageForPage } from "./fetch-image";
import { SearchedImages } from "../shared/remote-image";
import type { ImageResult, SearchResult, TavilyOutcome } from "../shared/search";
import { askConsent, clearOnceGrants, getConsentRequest, hasOnceGrant, onWindowClosed, settle, type Decision } from "./consent";
import { hostConnected, hostExists, hostReady, onHostDisconnect, onHostMessage, sendToHost } from "./host-link";
import { diag } from "./diag-log";
import { errInfo, type DiagDump } from "../shared/diag";
import { TokenRateLimiter, exceedsDailyTokenCap, idleCloseIn, providerTokensThisMonth, siteTokensToday } from "./limits";
import { configuredLocalModel, isKnownModel, listModels, parseModelId } from "./models";
import { refreshProviderModels, type RefreshDeps } from "./model-refresh";
import { findMergedCloudModel, getProviderModelLists } from "../shared/provider-models";
import type { CloudModel } from "../shared/cloud-models";
import { consentAvailability, deliversTo, gate } from "./policy";
import { isPermitted, syncRegistrations } from "./registration";
import { installPageBlocks, syncPageBlockScripts } from "./page-blocks";
import { isExtensionPage } from "../shared/page-blocks";
import { getModule, listModules } from "../shared/module-store";
import { findModuleTool, MODULE_LIMITS, moduleToolDecls, sandboxLib, siteGrant, toolRunCode, type FoundTool, type ModuleToolDecl } from "../shared/modules";

declare const __TEST__: boolean;

// ---- Page connections -----------------------------------------------------

interface PageConn {
  key: string;
  port: chrome.runtime.Port;
  origin: string;
  tabId: number;
  /** Last message in either direction, for the idle close. */
  lastActivity: number;
  /** Set on web page ports only; the playground is never closed for idling. */
  idleTimer?: ReturnType<typeof setTimeout>;
  /** A page block's frame, on a web page: it can't use agent CLIs. */
  pageBlock?: boolean;
}

/**
 * Chrome stops a service worker after 30s without events, and a page's port to it then goes
 * dead without telling the page. The router closes an idle page port first, with a notice, so
 * the bridge knows to reconnect (waking the worker) on its next request.
 */
const IDLE_CLOSE_MS = 25_000;
let idleCloseMs = IDLE_CLOSE_MS;

interface InFlight {
  conn: PageConn;
  id: string;
  /** create: the page asked for reasoning. Other kinds: the session the request runs on. */
  reasoning?: boolean;
  sessionId?: string;
  /** For diagnostics: the request's kind and when it was forwarded. */
  kind: string;
  since: number;
}

const conns = new Map<string, PageConn>();
/** Test build only: UI ports whose messages are ignored, as if the worker behind them had stopped. */
const deafConns = new Set<string>();
const inFlight = new Map<string, InFlight>();
/** sessionId -> backend id, for spend caps. Rebuilt lazily after a worker restart. */
const sessionBackends = new Map<string, string>();
/** Sessions whose page opted in to reasoning with create({ reasoning: true }). */
const reasoningSessions = new Set<string>();
const limiter = new TokenRateLimiter();
/** Searches per origin per minute; each one opens a Google window or spends a Tavily credit. */
const SEARCHES_PER_MINUTE = 10;
const searchLimiter = new TokenRateLimiter();
/** Image downloads per origin per minute. */
const IMAGE_FETCHES_PER_MINUTE = 30;
const imageLimiter = new TokenRateLimiter();
/** Module tool runs per origin per minute; each one runs code in the host's sandbox. */
const MODULE_CALLS_PER_MINUTE = 30;
const moduleLimiter = new TokenRateLimiter();
/** Image urls each origin's searches returned; the only ones fetch-image will download. */
const searchedImages = new SearchedImages();
let connCounter = 0;
// Unique across worker restarts, since the host outlives the worker.
const bootId = Date.now().toString(36);

const rid = (conn: PageConn, id: string) => `${conn.key}.${id}`;

function reply(conn: PageConn, res: PageResponse | PortNotice) {
  conn.lastActivity = Date.now();
  try {
    conn.port.postMessage(res);
  } catch {
    /* page went away */
    if ("id" in res) diag.add(`reply to page FAILED (port gone) ${res.kind}`, rid(conn, res.id));
  }
}

function replyError(conn: PageConn, id: string, e: unknown) {
  if (conn.origin === PLAYGROUND_ORIGIN) diag.add("error to page", rid(conn, id), errInfo(e));
  reply(conn, { kind: "error", id, ...toWireError(e) });
}

function openConn(port: chrome.runtime.Port, origin: string, tabId: number, onMessage: (conn: PageConn, raw: unknown) => void): PageConn {
  const conn: PageConn = { key: `c${bootId}${++connCounter}`, port, origin, tabId, lastActivity: Date.now() };
  conns.set(conn.key, conn);
  port.onMessage.addListener((raw) => {
    conn.lastActivity = Date.now();
    onMessage(conn, raw);
  });
  port.onDisconnect.addListener(() => dropConn(conn));
  return conn;
}

/** Forget a closed port and release its sessions. Runs once, whichever side closed it. */
function dropConn(conn: PageConn) {
  if (!conns.delete(conn.key)) return;
  clearTimeout(conn.idleTimer);
  let dropped = 0;
  for (const [k, f] of inFlight) if (f.conn === conn) dropped += +inFlight.delete(k);
  if (conn.origin === PLAYGROUND_ORIGIN) diag.add("UI port closed", conn.key, dropped ? `${dropped} requests in flight dropped` : undefined);
  sendToHost({ type: "admin", rid: `release-${conn.key}`, admin: { op: "releaseOwner", owner: conn.key } }).catch(() => {});
}

function watchIdle(conn: PageConn, wait = idleCloseMs) {
  conn.idleTimer = setTimeout(() => {
    if (!conns.has(conn.key)) return;
    const busy = [...inFlight.values()].some((f) => f.conn === conn);
    const next = idleCloseIn(conn.lastActivity, Date.now(), busy, idleCloseMs);
    if (next !== "close") return watchIdle(conn, next);
    reply(conn, { kind: "closed", reason: "idle" });
    // disconnect() does not fire this side's onDisconnect.
    conn.port.disconnect();
    dropConn(conn);
  }, wait);
}

const PLAYGROUND_URL = chrome.runtime.getURL("ui/playground.html");
const PLAYGROUND_ORIGIN = new URL(PLAYGROUND_URL).origin;
/**
 * Extension pages that may open the `llm-playground` port: the playground, the workflow canvas, and
 * a page block's frame (ui/page-block.html, framed by the overlay on a web page: it has that tab's id).
 */
const EXTENSION_UI_URLS = [PLAYGROUND_URL, chrome.runtime.getURL("ui/workflow.html")];
/** Pages that may open the `agent-chat` port: a local agent's own chat (agent-chat.ts), in Chat and in an app's chat. Never a website or a page block. */
const AGENT_CHAT_URLS = EXTENSION_UI_URLS;
const PLAYGROUND_KINDS = new Set<PageRequestKind>(["availability", "info", "models", "create", "prompt", "destroy", "abort", "tool-result", "tool-limit-reply"]);

chrome.runtime.onConnect.addListener((port) => {
  const sender = port.sender;
  if (port.name === "llm-page") {
    // Trust only the browser-reported origin. Top frame only.
    if (!sender?.origin || !sender.tab?.id || sender.frameId !== 0 || !/^https?:/.test(sender.origin)) {
      port.disconnect();
      return;
    }
    const conn = openConn(port, sender.origin, sender.tab.id, (conn, raw) => {
      const env = raw as BridgeEnvelope;
      const req = parsePageRequest(env?.req);
      if (!req) return; // schema check again at the boundary
      handlePageRequest(conn, req, env.visible === true).catch((e) => replyError(conn, req.id, e));
    });
    reply(conn, { kind: "connected" });
    watchIdle(conn);
  } else if (port.name === "llm-playground") {
    // The extension's own playground or workflow page only; content scripts report the page's URL and origin.
    // These pages may run in a tab or framed in the Chrome side panel, which has no tab. A
    // playground connection's tabId only keys once-grants, which never apply to it, so -1 is fine.
    const url = sender?.url;
    // ui/page-block.html is web-accessible with a dynamic URL: matched by id and path, not prefix.
    const pageBlock = sender?.id === chrome.runtime.id && isExtensionPage(url, "/ui/page-block.html", chrome.runtime.id);
    if (sender?.id !== chrome.runtime.id || !url || (!pageBlock && (sender.origin !== PLAYGROUND_ORIGIN || !EXTENSION_UI_URLS.some((u) => url.startsWith(u))))) {
      port.disconnect();
      return;
    }
    const opened = openConn(port, PLAYGROUND_ORIGIN, sender.tab?.id ?? -1, (conn, raw) => {
      if (__TEST__ && deafConns.has(conn.key)) return;
      // The page's liveness check: Chrome can stop the worker and leave the page a dead port.
      if ((raw as UiPing)?.type === "ping") return reply(conn, { kind: "pong" });
      const env = raw as PlaygroundEnvelope;
      const req = parsePageRequest(env?.req, { ui: true });
      if (!req) return diag.add("UI request rejected by schema", conn.key);
      diag.add(`got ${req.kind}`, rid(conn, req.id), `${env.backend}${req.kind === "abort" || req.kind === "tool-result" || req.kind === "tool-limit-reply" ? ` · target ${req.target}` : ""}`);
      if (!PLAYGROUND_KINDS.has(req.kind) || typeof env.backend !== "string") {
        return replyError(conn, req.id, new LLMError("NotSupportedError", `Unsupported playground request ${req.kind}`));
      }
      handlePlaygroundRequest(conn, req, env.backend, env.askAtToolLimit === true).catch((e) => replyError(conn, req.id, e));
    });
    opened.pageBlock = pageBlock;
    diag.add("UI port opened", opened.key, new URL(url).pathname);
  } else if (port.name === "agent-chat") {
    const path = sender?.url?.split(/[?#]/)[0];
    if (sender?.id !== chrome.runtime.id || sender.origin !== PLAYGROUND_ORIGIN || !path || !AGENT_CHAT_URLS.includes(path)) {
      port.disconnect();
      return;
    }
    serveAgentChats(port, agentLink, async () => ((await getAgentFacts((await getSettings()).agents.enabled)).on ? null : "Local agents are off. Turn them on in Settings."),
      (agent, m, named) => void saveAgentModels(agent, m.models, named));
  }
});

// ---- Backend resolution ---------------------------------------------------

/** `agents`: the caller may name an agent CLI. Only the extension's own chats and apps; never a website or a page block. */
async function backendSpec(backendId: string, settings: Settings, agents = false): Promise<BackendSpec> {
  if (isAgentId(backendId)) {
    if (!agents) throw new LLMError("NotSupportedError", "Agents on this computer aren't available here");
    return agentSpec(backendId, settings);
  }
  // "<provider>:<model>" names a model; a bare provider id runs the one chosen in settings.
  const { provider: id, model: named } = splitBackendId(backendId);
  if (id === "local") {
    const model = configuredLocalModel(settings);
    return { kind: "local", model, engine: settings.local.enginePin[model.id] ?? "auto", reasoning: settings.local.reasoning };
  }
  const provider = findProvider(settings, id);
  const cfg = settings.providers[id];
  if (!provider) throw new LLMError("NotSupportedError", `Unknown backend ${id}`);
  if (provider.keyRequired && !cfg?.enabled) throw new LLMError("NotAllowedError", `${provider.name} is not enabled`);
  if (!(await chrome.permissions.contains({ origins: [provider.hostPattern] }))) {
    throw new LLMError("NotAllowedError", `Host permission for ${provider.name} has not been granted`);
  }
  const apiKey = (await getKey(id)) ?? "";
  if (provider.keyRequired && !apiKey) throw new LLMError("NotAllowedError", `No API key set for ${provider.name}`);
  const configured = (cfg?.model || provider.defaultModel || (id === "ollama" ? settings.ollama.models[0] : "") || "").trim();
  const lists = await getProviderModelLists();
  const model = named ?? configured;
  if (!model) throw new LLMError("DataError", `Choose a model for ${provider.name} in settings`);
  if (named && !isKnownModel(id, named, configured, lists, settings.ollama.models)) throw new LLMError("DataError", `Unknown model ${named} for ${provider.name}`);
  // A model only the provider's fetched list knows: pass its context and output limits to the host.
  const info = findMergedCloudModel(id, model, lists[id]);
  return { kind: "cloud", provider, model, apiKey, ...(info?.discovered ? { info } : {}) };
}

async function agentSpec(backendId: string, settings: Settings): Promise<BackendSpec> {
  const agent = findAgent(backendId)!;
  const { model } = splitBackendId(backendId);
  const facts = await getAgentFacts(settings.agents.enabled);
  if (!facts.on) throw new LLMError("NotAllowedError", "Local agents are off. Turn them on in Settings.");
  const info = facts.status?.agents.find((a) => a.id === agent.id);
  if (info?.state !== "ready") throw new LLMError("NotAllowedError", info?.detail ?? facts.status?.error ?? `${agent.name} isn't ready. Check it in Settings.`);
  // The helper checks the model again: the CLI must really run it.
  if (model && !info.models.some((m) => m.id === model)) throw new LLMError("DataError", `Unknown model ${model} for ${agent.name}`);
  const context = (model ? info.models.find((m) => m.id === model) : info.models[0])?.context;
  return { kind: "agent", agent: agent.id, name: agent.name, ...(model ? { model } : {}), ...(context ? { context } : {}) };
}

/** The site's backend followed by allowed fallbacks. Never falls back to cloud unless enabled for the site. */
async function backendChain(site: SiteConfig, settings: Settings): Promise<Array<{ id: string; spec: BackendSpec }>> {
  const ids = [site.backend, ...(site.allowFallback ? site.allowedBackends.filter((b) => b !== site.backend) : [])];
  const chain: Array<{ id: string; spec: BackendSpec }> = [];
  let firstError: unknown;
  for (const id of ids) {
    if (!site.allowedBackends.includes(id)) continue;
    try {
      chain.push({ id, spec: await backendSpec(id, settings) });
    } catch (e) {
      firstError ??= e;
    }
  }
  if (!chain.length) throw firstError ?? new LLMError("NotSupportedError", "No backend is configured for this site");
  return chain;
}

/** Models the site may run right now: its allowed backends that are ready (weights, key, permission). */
async function siteModels(site: SiteConfig, settings: Settings): Promise<ModelInfo[]> {
  const host = site.allowedBackends.includes("local") ? ((await admin({ op: "status" }).catch(() => null)) as HostStatus | null) : null;
  const providers = [];
  for (const id of site.allowedBackends) {
    if (id === "local") continue;
    try {
      const spec = await backendSpec(id, settings);
      if (spec.kind === "cloud") providers.push(spec.provider);
    } catch {
      /* not enabled, no key or no permission: not runnable */
    }
  }
  return listModels({ settings, site, host, providers, modelLists: await getProviderModelLists() });
}

/** The backend for create({ model }): only an id from the site's own list, and no fallback. */
async function chosenBackend(id: string, site: SiteConfig, settings: Settings): Promise<{ entry: ModelInfo; backends: Array<{ id: string; spec: BackendSpec }> }> {
  const entry = (await siteModels(site, settings)).find((m) => m.id === id);
  const parsed = parseModelId(id);
  if (!entry || !parsed) throw new LLMError("NotSupportedError", `Model ${id} is not available to this site`);
  const base = await backendSpec(entry.backend, settings);
  const spec: BackendSpec =
    base.kind === "local"
      ? { ...base, model: findModel(parsed.model)!, engine: entry.engine as EngineId }
      : { ...(base as Extract<BackendSpec, { kind: "cloud" }>), model: parsed.model };
  return { entry, backends: [{ id: entry.backend, spec }] };
}

function backendName(id: string, settings: Settings): string {
  if (id === "local") return findModel(settings.local.modelId)?.name ?? "local model";
  return findProvider(settings, id)?.name ?? id;
}

// ---- Request handling -----------------------------------------------------

const hostBase = (conn: PageConn, settings: Settings) => ({
  type: "req" as const,
  origin: conn.origin,
  owner: conn.key,
  limits: {
    maxSessions: settings.limits.maxSessions,
    maxContext: effectiveMaxContext(settings.limits),
    maxOutputTokens: effectiveMaxOutput(settings.limits),
    maxToolRounds: toolRoundLimit(settings.limits),
  },
  idleUnloadMinutes: settings.idleUnloadMinutes,
});

type HostBase = ReturnType<typeof hostBase>;

async function abort(conn: PageConn, req: Extract<PageRequest, { kind: "abort" }>, base: HostBase) {
  if (conn.origin === PLAYGROUND_ORIGIN) diag.add(inFlight.has(rid(conn, req.target)) ? "abort" : "abort (not in flight)", rid(conn, req.target));
  inFlight.delete(rid(conn, req.target));
  await sendToHost({ ...base, rid: rid(conn, req.id), req: { ...req, target: rid(conn, req.target) } });
}

/** A tool result for one of this page's own prompts: the target is scoped to the connection like abort's. */
async function toolResult(conn: PageConn, req: Extract<PageRequest, { kind: "tool-result" }>, base: HostBase) {
  // The result becomes model input; count it against the site's per-minute budget.
  limiter.record(conn.origin, estimateTokens(req.result));
  await sendToHost({ ...base, rid: rid(conn, req.id), req: { ...req, target: rid(conn, req.target) } });
}

function checkProviderCap(usage: UsageEntry[], backendId: string, est: number, settings: Settings) {
  const backend = splitBackendId(backendId).provider;
  const cfg = settings.providers[backend];
  if (backend === "local" || !cfg || cfg.monthlyTokenUnlimited || !cfg.monthlyTokenCap) return;
  if (providerTokensThisMonth(usage, backend, Date.now()) + est > cfg.monthlyTokenCap) {
    throw new LLMError("QuotaExceededError", `Monthly token cap for ${backendName(backend, settings)} reached`);
  }
}

async function handlePageRequest(conn: PageConn, req: PageRequest, visible: boolean) {
  const { origin, tabId } = conn;
  const [site, permitted, onceGrant, settings] = await Promise.all([
    getSite(origin),
    isPermitted(origin),
    hasOnceGrant(origin, tabId),
    getSettings(),
  ]);

  // A module-call names a tool; the router finds it in the bank itself and checks the site's grant.
  let found: FoundTool | undefined;
  let moduleTool: { enabled: boolean; isCode: boolean; codeAllowed: boolean } | undefined;
  if (req.kind === "module-call") {
    found = findModuleTool(await listModules(), req.tool);
    const grant = found && siteGrant(site?.modules, found.module.name);
    moduleTool = { enabled: !!grant, isCode: found?.tool === null, codeAllowed: !!grant?.code };
  }

  const g = gate({ kind: req.kind, site, permitted, onceGrant, visible, moduleTool });
  if (g.action === "deny") throw new LLMError(g.name, g.message);

  const base = hostBase(conn, settings);

  switch (req.kind) {
    case "abort":
      return abort(conn, req, base);

    case "tool-result":
      return toolResult(conn, req, base);

    case "availability": {
      const fixed = consentAvailability(site, permitted, onceGrant);
      if (fixed) return reply(conn, { kind: "result", id: req.id, value: fixed });
      let backends;
      try {
        backends = await backendChain(site!, settings);
      } catch {
        return reply(conn, { kind: "result", id: req.id, value: "unavailable" });
      }
      return forward(conn, req, { ...base, backends });
    }

    case "params":
    case "info":
      return forward(conn, req, { ...base, backends: await backendChain(site ?? defaultSite(origin), settings) });

    case "models": {
      // Answered here: the list depends on keys and permissions, which the host never sees.
      const value = site && site.consent !== "deny" ? await siteModels(site, settings) : [];
      return reply(conn, { kind: "result", id: req.id, value });
    }

    case "create": {
      const { model, reasoning, ...options } = req.options;
      const chosen = model !== undefined ? await chosenBackend(model, site!, settings) : null;
      const backends = chosen?.backends ?? (await backendChain(site!, settings));
      if (g.action === "ask") {
        const cloud = backends[0].spec.kind === "cloud";
        const decision: Decision = await askConsent({
          origin,
          tabId,
          backend: backends[0].id,
          backendName: !chosen ? backendName(backends[0].id, settings) : cloud ? `${chosen.entry.name} (${chosen.entry.provider})` : chosen.entry.name,
          cloud,
        });
        if (decision === "deny") throw new LLMError("NotAllowedError", "The user denied access to the model");
      }
      return forward(conn, { ...req, options }, { ...base, backends }, reasoning === true);
    }

    case "search": {
      if (!searchLimiter.allows(origin, 1, SEARCHES_PER_MINUTE)) {
        throw new LLMError("QuotaExceededError", "Per-minute web search limit for this site reached; try again shortly");
      }
      searchLimiter.record(origin, 1);
      const found = await search(req.query, req.maxResults, req.includeImages);
      if (found.images?.length) searchedImages.remember(origin, found.images.map((i) => i.url));
      return reply(conn, { kind: "result", id: req.id, value: found });
    }

    case "fetch-image": {
      if (!searchedImages.has(origin, req.url)) {
        throw new LLMError("NotAllowedError", "Only images returned by this site's localLLM.search() can be fetched");
      }
      if (!imageLimiter.allows(origin, 1, IMAGE_FETCHES_PER_MINUTE)) {
        throw new LLMError("QuotaExceededError", "Per-minute image download limit for this site reached; try again shortly");
      }
      imageLimiter.record(origin, 1);
      return reply(conn, { kind: "result", id: req.id, value: await fetchImageForPage(req.url) });
    }

    case "module-tools":
      return reply(conn, { kind: "result", id: req.id, value: site && site.consent !== "deny" ? await siteModuleTools(site) : [] });

    case "module-call": {
      // The gate denied tools the site wasn't granted, so `found` is set here.
      if (!found) throw new LLMError("NotAllowedError", `No module tool "${req.tool}"`);
      if (!moduleLimiter.allows(origin, 1, MODULE_CALLS_PER_MINUTE)) {
        throw new LLMError("QuotaExceededError", "Per-minute module tool limit for this site reached; try again shortly");
      }
      moduleLimiter.record(origin, 1);
      const module = await getModule(found.module.name);
      if (!module) throw new LLMError("NotAllowedError", `No module tool "${req.tool}"`);
      const code = toolRunCode(module, found.tool, req.args);
      const value = await admin({ op: "runModuleTool", origin, name: req.tool, libs: [sandboxLib(module)], code, args: req.args, timeoutMs: MODULE_LIMITS.timeoutMs })
        .catch((e: Error) => {
          throw new LLMError("OperationError", `${req.tool}: ${e.message}`);
        });
      if (JSON.stringify(value ?? null).length > MODULE_LIMITS.result) {
        throw new LLMError("DataError", `${req.tool} returned more than ${MODULE_LIMITS.result / 1_000_000} MB`);
      }
      return reply(conn, { kind: "result", id: req.id, value: value ?? null });
    }

    case "prompt":
    case "append": {
      const est = estimateMessageTokens(req.input);
      if (!limiter.allows(origin, est, settings.limits.tokensPerMinute)) {
        throw new LLMError("QuotaExceededError", "Per-minute token limit for this site reached; try again shortly");
      }
      const usage = await getUsage();
      const s = site!;
      if (exceedsDailyTokenCap(siteTokensToday(usage, origin, Date.now()) + est, s.dailyTokenCap, s.dailyTokenUnlimited)) {
        throw new LLMError("QuotaExceededError", "Daily token cap for this site reached");
      }
      checkProviderCap(usage, sessionBackends.get(req.sessionId) ?? s.backend, est, settings);
      limiter.record(origin, est);
      return forward(conn, req, base);
    }

    default:
      return forward(conn, req, base);
  }
}

/** Tool declarations from the modules this site was granted (code tools only where allowed). */
async function siteModuleTools(site: SiteConfig): Promise<ModuleToolDecl[]> {
  if (!site.modules?.length) return [];
  const out: ModuleToolDecl[] = [];
  for (const m of await listModules()) {
    const grant = siteGrant(site.modules, m.name);
    if (grant) out.push(...moduleToolDecls(m, { code: !!grant.code }));
  }
  return out;
}

/**
 * The playground is the extension's own UI, so it names the backend and skips the site consent
 * gate and per-site limits. Keys stay here; provider spend caps still apply.
 */
/**
 * Sessions the extension's own pages may hold together: the playground, every workflow tab, step
 * scripts' api.llm and app tabs share one origin. The per-site setting (default 2) is for websites.
 */
const UI_MAX_SESSIONS = 64;

async function handlePlaygroundRequest(conn: PageConn, req: PageRequest, backend: string, askAtToolLimit = false) {
  const settings = await getSettings();
  // The playground shows raw requests and responses; web pages never get traces.
  const hb = hostBase(conn, settings);
  const base = { ...hb, limits: { ...hb.limits, maxSessions: Math.max(hb.limits.maxSessions, UI_MAX_SESSIONS) }, trace: true };
  // Local models are listed and picked as for a site that allows only the local backend.
  const localSite = defaultSite(PLAYGROUND_ORIGIN);
  switch (req.kind) {
    case "models":
      return reply(conn, { kind: "result", id: req.id, value: await siteModels(localSite, settings) });
    case "availability":
    case "info":
    case "create": {
      // "local:<catalog id>" names one downloaded model; "local" is the configured one.
      // A cloud "<provider>:<model>" goes to the host under the provider id, so spend caps and
      // the usage log (keyed by provider) count it.
      const backends = backend.startsWith("local:")
        ? (await chosenBackend(backend, localSite, settings)).backends
        : [{ id: splitBackendId(backend).provider, spec: await backendSpec(backend, settings, !conn.pageBlock) }];
      return forward(conn, req, { ...base, backends });
    }
    case "prompt":
      checkProviderCap(await getUsage(), sessionBackends.get(req.sessionId) ?? backend, estimateMessageTokens(req.input), settings);
      return forward(conn, req, askAtToolLimit ? { ...base, askAtToolLimit } : base);
    case "abort":
      return abort(conn, req, base);
    case "tool-result":
      return toolResult(conn, req, base);
    case "tool-limit-reply":
      // Like a tool result, the target is one of this connection's own prompts.
      return sendToHost({ ...base, rid: rid(conn, req.id), req: { ...req, target: rid(conn, req.target) } });
    default:
      return forward(conn, req, base);
  }
}

async function forward(conn: PageConn, req: PageRequest, base: Omit<HostRequest, "rid" | "req">, reasoning = false) {
  const r = rid(conn, req.id);
  if (req.kind === "destroy") reasoningSessions.delete(req.sessionId);
  else inFlight.set(r, { conn, id: req.id, kind: req.kind, since: Date.now(), ...(reasoning ? { reasoning } : {}), ...("sessionId" in req ? { sessionId: req.sessionId } : {}) });
  const playground = conn.origin === PLAYGROUND_ORIGIN;
  if (playground && !hostConnected()) diag.add("to host: connecting first", r);
  await sendToHost({ ...base, rid: r, req: { ...req, id: r } });
  if (playground) diag.add("to host: posted", r);
}

// ---- Host messages --------------------------------------------------------

const adminWaiters = new Map<string, (r: { ok: boolean; value?: unknown; error?: string }) => void>();
let lastSessions: Record<string, number> = {};

function updateBadge(sessions: Record<string, number>) {
  lastSessions = sessions;
  const n = Object.values(sessions).reduce((a, b) => a + b, 0);
  chrome.action.setBadgeText({ text: n ? String(n) : "" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: "#3b5bdb" }).catch(() => {});
}

onHostMessage((msg: FromHost) => {
  switch (msg.type) {
    case "res": {
      const f = inFlight.get(msg.rid);
      if (msg.usage) {
        const { origin, backendId, model, inputTokens, outputTokens } = msg.usage;
        appendUsage({ origin, backend: backendId, ...(model ? { model } : {}), time: Date.now(), inputTokens, outputTokens }).catch(() => {});
        // Correct the estimate recorded before the request with actual output.
        limiter.record(origin, outputTokens);
      }
      if (!f) {
        // A reply nobody waits for: the page's port closed, the request was aborted, or the worker restarted since.
        if (msg.res.kind !== "chunk" && msg.res.kind !== "reasoning" && msg.res.kind !== "tool-input" && msg.res.kind !== "trace" && msg.res.kind !== "usage") {
          diag.add(`host reply with no waiting request: ${msg.res.kind}`, msg.rid);
        }
        return;
      }
      const ui = f.conn.origin === PLAYGROUND_ORIGIN;
      if (ui) {
        if (msg.res.kind === "result" || msg.res.kind === "error" || msg.res.kind === "done") {
          diag.end(`to page ${msg.res.kind}`, msg.rid, `${Date.now() - f.since} ms${msg.res.kind === "error" ? ` · ${msg.res.name}: ${msg.res.message}` : ""}`);
        } else diag.message("to page", msg.rid, msg.res.kind, msg.res.kind === "tool-call" ? msg.res.name : undefined);
      }
      if (msg.sessionBackend && msg.res.kind === "result") {
        const info = msg.res.value as { sessionId?: string };
        if (info?.sessionId) sessionBackends.set(info.sessionId, msg.sessionBackend);
      }
      if (msg.res.kind === "result" && (f.reasoning || (f.sessionId && reasoningSessions.has(f.sessionId)))) {
        // A create that opted in, or a clone of a session that did.
        const info = msg.res.value as { sessionId?: string };
        if (info?.sessionId) reasoningSessions.add(info.sessionId);
      }
      if (msg.res.kind === "result" || msg.res.kind === "error" || msg.res.kind === "done") inFlight.delete(msg.rid);
      const wantsReasoning = !!f.sessionId && reasoningSessions.has(f.sessionId);
      if (!deliversTo(msg.res.kind, f.conn.origin === PLAYGROUND_ORIGIN, wantsReasoning)) return;
      reply(f.conn, { ...msg.res, id: f.id });
      return;
    }
    case "admin-res":
      adminWaiters.get(msg.rid)?.(msg);
      adminWaiters.delete(msg.rid);
      return;
    case "admin-progress":
      chrome.runtime.sendMessage({ type: "download-progress", rid: msg.rid, loaded: msg.loaded }).catch(() => {});
      return;
    case "sessions":
      updateBadge(msg.sessions);
      return;
    case "agent": {
      const req = msg.msg;
      if (req.type === "abort") return agentLink.abort(req.target);
      void agentLink.request(req, (m) => {
        // The CLI started and said what it offers: for the pickers, not the conversation.
        if (m.type === "models") {
          if (req.type === "generate") void saveAgentModels(req.agent, m.models, !!req.model);
          return;
        }
        void sendToHost({ type: "agent-reply", msg: m }).catch(() => {});
      });
      return;
    }
  }
});

// ---- Agent CLIs -----------------------------------------------------------

const agentLink = new AgentLink();

/** Keep the pickers' model list as the CLI last reported it, without a check from Settings. */
async function saveAgentModels(agent: string, models: AgentModel[], named: boolean) {
  const stored = await chrome.storage.local.get(AGENT_STATUS_KEY);
  const status = withModels(stored[AGENT_STATUS_KEY] as AgentStatus | undefined, agent, models, named);
  if (status) await chrome.storage.local.set({ [AGENT_STATUS_KEY]: status });
}

/** Ask the helper which agents can run, and keep the answer for the pages. */
async function checkAgents(): Promise<AgentStatus> {
  const settings = await getSettings();
  const status: AgentStatus = { time: Date.now(), agents: [] };
  if (!settings.agents.enabled) {
    agentLink.close();
    await chrome.storage.local.remove(AGENT_STATUS_KEY);
    return status;
  }
  try {
    status.helper = await agentLink.hello();
    const res = await new Promise<FromHelper>((resolve) => void agentLink.request({ type: "agents", id: randomId() }, resolve));
    if (res.type === "agents") status.agents = res.agents;
    else throw new Error(res.type === "error" ? res.message : "The helper gave an unexpected answer");
  } catch (e) {
    status.error = String((e as Error)?.message ?? e);
  }
  await chrome.storage.local.set({ [AGENT_STATUS_KEY]: status });
  return status;
}

onHostDisconnect(() => {
  diag.add("host port disconnected", undefined, `${inFlight.size} requests in flight fail`);
  for (const [k, f] of inFlight) {
    replyError(f.conn, f.id, new LLMError("OperationError", "The model host stopped; sessions were lost"));
    inFlight.delete(k);
  }
  sessionBackends.clear();
  reasoningSessions.clear();
  updateBadge({});
});

let adminCounter = 0;
export async function admin(op: AdminOp): Promise<unknown> {
  const r = `admin-${++adminCounter}-${Date.now()}`;
  const result = new Promise<{ ok: boolean; value?: unknown; error?: string }>((resolve) => adminWaiters.set(r, resolve));
  await sendToHost({ type: "admin", rid: r, admin: op });
  const res = await result;
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

// ---- Site management ------------------------------------------------------

async function enableSite(origin: string): Promise<void> {
  if (!(await isPermitted(origin))) throw new Error(`Host permission for ${origin} was not granted`);
  await updateSite(origin, (s) => s);
  await syncRegistrations();
}

/** Revocation takes effect immediately: sessions destroyed, ports closed, scripts unregistered. */
async function revokeSite(origin: string, removePermission: boolean): Promise<void> {
  await updateSite(origin, () => null);
  await clearOnceGrants((o) => o === origin);
  limiter.forget(origin);
  searchLimiter.forget(origin);
  imageLimiter.forget(origin);
  moduleLimiter.forget(origin);
  searchedImages.forget(origin);
  for (const c of conns.values()) if (c.origin === origin) c.port.disconnect();
  await admin({ op: "revokeOrigin", origin }).catch(() => {});
  if (removePermission) await chrome.permissions.remove({ origins: [originPattern(origin)] }).catch(() => {});
  await syncRegistrations();
}

async function resetConsent(origin: string): Promise<void> {
  await updateSite(origin, (s) => ({ ...s, consent: undefined }));
  await clearOnceGrants((o) => o === origin);
  for (const c of conns.values()) if (c.origin === origin) c.port.disconnect();
  await admin({ op: "revokeOrigin", origin }).catch(() => {});
}

// ---- Diagnostics -----------------------------------------------------------

/** The worker's and the host's request logs and state: ids, kinds, timings, no content. */
async function diagnostics(): Promise<DiagDump[]> {
  const now = Date.now();
  const worker = diag.dump({
    hostPort: hostConnected(),
    uiPorts: [...conns.values()].filter((c) => c.origin === PLAYGROUND_ORIGIN).map((c) => c.key),
    inFlight: [...inFlight.entries()].filter(([, f]) => f.conn.origin === PLAYGROUND_ORIGIN).map(([k, f]) => ({ rid: k, kind: f.kind, ageMs: now - f.since })),
  });
  // Never wake or create the host just to read its log, and don't wait long on a stuck one.
  let host: DiagDump;
  if (!(await hostExists())) host = { where: "host", boot: 0, events: [], error: "no offscreen host document" };
  else {
    host = await Promise.race([
      admin({ op: "diagnostics" }) as Promise<DiagDump>,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("host did not answer within 3 s")), 3000)),
    ]).catch((e): DiagDump => ({ where: "host", boot: 0, events: [], error: String((e as Error).message ?? e) }));
  }
  return [worker, host];
}

// ---- Extension-internal messages (UI pages and the host) -------------------

type UIMessage =
  | { type: "host-ready" }
  | { type: "consent:get"; id: string }
  | { type: "consent:decide"; id: string; decision: Decision }
  | { type: "site:enable"; origin: string }
  | { type: "site:revoke"; origin: string }
  | { type: "site:reset-consent"; origin: string }
  | { type: "admin"; admin: AdminOp }
  | { type: "sessions" }
  | { type: "diagnostics" }
  | { type: "ollama:tags"; origin: string }
  | { type: "agents:check" }
  | { type: "models:refresh"; providers?: string[] }
  | { type: "tool:web_search"; args: { query?: unknown; max_results?: unknown; include_images?: unknown } };

chrome.runtime.onMessage.addListener((msg: UIMessage, sender, sendResponse) => {
  // Only extension pages (options, popup, consent, offscreen host) may use these.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
  const done = (p: Promise<unknown>) => {
    p.then((value) => sendResponse({ ok: true, value }), (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return true;
  };
  switch (msg.type) {
    case "host-ready":
      hostReady();
      return;
    case "consent:get":
      sendResponse({ ok: true, value: getConsentRequest(msg.id) });
      return;
    case "consent:decide":
      return done(settle(msg.id, msg.decision));
    case "site:enable":
      return done(enableSite(msg.origin));
    case "site:revoke":
      return done(revokeSite(msg.origin, true));
    case "site:reset-consent":
      return done(resetConsent(msg.origin));
    case "admin":
      return done(admin(msg.admin));
    case "sessions":
      // lastSessions is reset to {} on every service-worker restart; the host (a separate,
      // longer-lived offscreen document) keeps running and may still hold sessions from before
      // the restart, so resync from it rather than trusting the fresh module's empty cache.
      return done(
        hostExists().then((exists) => (exists ? admin({ op: "status" }).then((s) => updateBadge((s as HostStatus).sessions)) : updateBadge({}))).then(() => lastSessions),
      );
    case "diagnostics":
      return done(diagnostics());
    case "ollama:tags":
      return done(ollamaTags(msg.origin));
    case "agents:check":
      return done(checkAgents());
    case "models:refresh":
      return done(refreshModels(Array.isArray(msg.providers) ? msg.providers.filter((p) => typeof p === "string") : undefined));
    case "tool:web_search":
      return done(webSearch(msg.args));
  }
});

/** `GET /api/tags` from this worker. The options page runs with COEP and can drop the response. */
async function ollamaTags(origin: string): Promise<string[]> {
  const u = new URL(origin);
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.origin !== origin) throw new Error("Ollama URL is not valid");
  if (!(await chrome.permissions.contains({ origins: [hostPatternFor(origin)] }))) {
    throw new Error("Host permission has not been granted");
  }
  const res = await fetch(`${origin}/api/tags`);
  if (!res.ok) throw new Error(`Could not list models (HTTP ${res.status})`);
  return ollamaModelNames(await res.json());
}

/** The playground's web_search tool. Same search as localLLM.search(), without the site gate. */
async function webSearch(args: { query?: unknown; max_results?: unknown; include_images?: unknown }) {
  const maxResults = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(Number(args?.max_results)) || 5));
  return search(String(args?.query ?? ""), maxResults, args?.include_images === true);
}

/** Tavily keys are read here and sent only to the host; Google runs in this worker. */
const searchDeps: SearchDeps = {
  tavilyKey: () => getKey("tavily"),
  tavilyPermitted: () => chrome.permissions.contains({ origins: ["https://api.tavily.com/*"] }),
  tavily: async (apiKey, query, maxResults, includeImages) => (await admin({ op: "webSearch", apiKey, query, maxResults, includeImages })) as TavilyOutcome,
  googlePermitted,
  google: googleSearch,
};

const search = (query: string, maxResults: number, includeImages = false) => runSearch(query, maxResults, searchDeps, { includeImages });

const refreshDeps: RefreshDeps = {
  getKey,
  permitted: (pattern) => chrome.permissions.contains({ origins: [pattern] }),
  list: async (provider, apiKey) => (await admin({ op: "listModels", provider, apiKey })) as CloudModel[],
  area: chrome.storage.local,
  now: Date.now,
};

const refreshModels = (only?: string[]) => refreshProviderModels(refreshDeps, only);

/**
 * At install, update and browser start: only for providers with a key and an unlocked key store,
 * so a local-only setup never opens the host for this.
 */
async function refreshModelsAtStartup(): Promise<void> {
  const ks = await keystoreStatus();
  const withKey = BUILTIN_PROVIDERS.filter((p) => ks.providers.includes(p.id)).map((p) => p.id);
  if (ks.unlocked && withKey.length) await refreshModels(withKey);
}

// ---- Lifecycle ------------------------------------------------------------

installPageBlocks();
installGallery();

// The toolbar icon opens the Chrome side panel (ui/sidepanel.html). Set on every worker start.
void chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  void syncRegistrations();
  // First install: My apps in a tab (the side panel needs the user's click on the toolbar icon).
  // Not in test builds, whose tests open their own pages.
  if (reason === "install" && !__TEST__) void chrome.tabs.create({ url: chrome.runtime.getURL("ui/apps.html") });
  if (!__TEST__) void refreshModelsAtStartup().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  void syncRegistrations();
  if (!__TEST__) void refreshModelsAtStartup().catch(() => {});
});
chrome.windows.onRemoved.addListener((id) => onWindowClosed(id));
chrome.tabs.onRemoved.addListener((tabId) => void clearOnceGrants((_, t) => t === tabId));

chrome.permissions.onRemoved.addListener(async ({ origins = [] }) => {
  const removed = new Set(origins);
  const { sites } = (await chrome.storage.local.get("sites")) as { sites?: Record<string, SiteConfig> };
  for (const origin of Object.keys(sites ?? {})) {
    if (removed.has(originPattern(origin)) || removed.has("<all_urls>")) await revokeSite(origin, false);
  }
});

let syncTimer: ReturnType<typeof setTimeout> | undefined;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !("settings" in changes || "sites" in changes)) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => void syncRegistrations(), 100);
});

if (__TEST__) {
  // Test-only hooks for Playwright; the test build grants localhost host permissions.
  (globalThis as Record<string, unknown>).__test = {
    async enableSite(origin: string, consent?: "always" | "deny", patch: Partial<SiteConfig> = {}) {
      await updateSite(origin, (s) => ({ ...s, consent, ...patch }));
      return syncRegistrations();
    },
    revokeSite: (origin: string) => revokeSite(origin, false),
    syncPageBlocks: () => syncPageBlockScripts(),
    /** The live-backend e2e (dist-live) stores a provider key from the environment in its throwaway profile. */
    setKey: (provider: string, value: string) => setKey(provider, value),
    /** Make the open extension UI ports dead without disconnecting them (what a stopped worker can leave behind). */
    deafenUiPorts() {
      for (const c of conns.values()) if (c.origin === PLAYGROUND_ORIGIN) deafConns.add(c.key);
    },
    diagnostics,
    getUsage,
    admin,
    /** Applies to page ports opened from now on. */
    setIdleCloseMs: (ms: number) => (idleCloseMs = ms),
    /** Replace the Google runner and skip Tavily, so e2e never reaches the network. */
    setSearchStub(results: SearchResult[], images: ImageResult[] = []) {
      searchDeps.tavilyKey = async () => null;
      searchDeps.googlePermitted = async () => true;
      searchDeps.google = async (_q, n, withImages) => ({ results: results.slice(0, n), ...(withImages ? { images: images.slice(0, n) } : {}) });
    },
  };
}
