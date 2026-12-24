// Messages between the service worker (router) and the offscreen host. Both are extension
// contexts; the router has already authorized the origin before anything reaches the host.

import type { SandboxLib } from "./modules";
import type { CatalogModel, DeviceCaps, EngineId } from "./catalog";
import type { CloudModel } from "./cloud-models";
import type { PageRequest, PageResponse, Usage } from "./protocol";
import type { ProviderDef } from "./providers";
import type { FromHelper, ToHelper } from "./agent-protocol";

export type BackendSpec =
  | { kind: "local"; model: CatalogModel; engine: EngineId | "auto"; reasoning: boolean }
  /** `info`: the model's entry from the provider's fetched list, when the curated list lacks it. */
  | { kind: "cloud"; provider: ProviderDef; model: string; apiKey: string; info?: CloudModel }
  /** An agent CLI through the native helper; only for the extension's own chats, never websites. */
  | { kind: "agent"; agent: string; name: string; model?: string; context?: number };

export interface HostRequest {
  type: "req";
  /** Router-scoped request id (unique across tabs). */
  rid: string;
  origin: string;
  /** Router-scoped page connection; its sessions are released when the page goes away. */
  owner: string;
  req: PageRequest;
  /**
   * For create/availability/params/info: the backend to use, then any fallbacks the user
   * allowed for this site, in order. The host uses the first one that is available.
   */
  backends?: Array<{ id: string; spec: BackendSpec }>;
  limits: { maxSessions: number; maxContext: number; maxOutputTokens: number; maxToolRounds: number };
  idleUnloadMinutes: number;
  /** Set only for the extension's playground: report raw request/response traces. */
  trace?: boolean;
  /**
   * Extension chats only: at the tool-round limit, send `tool-limit` and wait for the user's
   * `tool-limit-reply` instead of making the model answer.
   */
  askAtToolLimit?: boolean;
}

export interface HostResponse {
  type: "res";
  rid: string;
  res: PageResponse;
  /** Reported with the final message of a generation. */
  usage?: Usage & { origin: string; backendId: string; model?: string };
  /** Backend chosen for a session created or cloned by this request. */
  sessionBackend?: string;
}

export type AdminOp =
  | { op: "status" }
  | { op: "download"; model: CatalogModel; engine: EngineId | "auto"; maxContext: number }
  | { op: "deleteModel"; model: CatalogModel }
  | { op: "unload" }
  | { op: "revokeOrigin"; origin: string }
  | { op: "releaseOwner"; owner: string }
  /** Abort every in-flight request, or only one origin's. Resolves to the number aborted. */
  | { op: "stop"; origin?: string }
  /** Web search through Tavily; resolves to a TavilyOutcome. The router adds the key; the page never sees it. */
  | { op: "webSearch"; apiKey: string; query: string; maxResults: number; includeImages: boolean }
  /** A provider's model list (`GET …/models`); resolves to CloudModel[]. The router adds the key. */
  | { op: "listModels"; provider: ProviderDef; apiKey: string }
  /**
   * Run a module-bank tool for a web page in that origin's own sandbox iframe. The router built
   * `code` from the bank; `libs` are the module's files. Resolves to the tool's JSON result.
   */
  | { op: "runModuleTool"; origin: string; name: string; libs: SandboxLib[]; code: string; args: Record<string, unknown>; timeoutMs: number }
  /** The host's request diagnostics (shared/diag.ts): ids, kinds and timings, no content. Resolves to a DiagDump. */
  | { op: "diagnostics" };

export interface HostStatus {
  caps: DeviceCaps;
  loaded: { modelId: string; engine: EngineId } | null;
  downloading: string | null;
  downloaded: string[];
  /** Chrome's built-in Prompt API is present in the host. */
  nano: boolean;
  sessions: Record<string, number>;
  /** In-flight requests per origin, including ones queued for the local model. */
  running: Record<string, number>;
  crossOriginIsolated: boolean;
}

export interface HostAdminRequest {
  type: "admin";
  rid: string;
  admin: AdminOp;
}

export interface HostAdminResponse {
  type: "admin-res";
  rid: string;
  ok: boolean;
  value?: unknown;
  error?: string;
}

export interface HostProgress {
  type: "admin-progress";
  rid: string;
  loaded: number;
}

export interface HostSessionsChanged {
  type: "sessions";
  sessions: Record<string, number>;
}

/** Sent while work is in flight so the service worker is not stopped as idle. */
export interface HostKeepAlive {
  type: "keepalive";
}

/** The host's requests to the native helper pass through the worker, which holds the connection. */
export interface HostAgentRequest {
  type: "agent";
  msg: Extract<ToHelper, { type: "generate" | "abort" }>;
}

export interface HostAgentReply {
  type: "agent-reply";
  msg: FromHelper;
}

export type FromHost = HostResponse | HostAdminResponse | HostProgress | HostSessionsChanged | HostKeepAlive | HostAgentRequest;
export type ToHost = HostRequest | HostAdminRequest | HostAgentReply;
