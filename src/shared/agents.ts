// Agent CLIs that can answer as a plain model, through the native helper (packages/agent-helper).
// Pure: definitions, ids and status. They are not providers: allProviders() never lists them, so
// site settings, spend caps and keys never see them, and websites can't use them.

import { splitBackendId } from "./settings";

export interface AgentDef {
  /** Backend id; "<id>:<model>" names a model. Never the id of an API-key provider ("xai"). */
  id: string;
  name: string;
}

/** Only agents whose own tools were shown to be off (npm run test:agents) are listed. */
export const AGENTS: AgentDef[] = [
  { id: "grok-cli", name: "Grok CLI" },
  { id: "codex-cli", name: "Codex" },
  { id: "claude-code", name: "Claude Code" },
];

/**
 * Agents with a chat of their own (ui/agent/): they run their own loop, and their only tools are
 * the extension's. Antigravity is here only: its terms allow a chat around it, not using it as a
 * plain model, so it is never in AGENTS and never a backend.
 */
export const CHAT_AGENTS: AgentDef[] = [
  { id: "antigravity", name: "Antigravity" },
  { id: "codex-cli", name: "Codex" },
  { id: "claude-code", name: "Claude Code" },
  { id: "grok-cli", name: "Grok CLI" },
];

export const findAgent = (backendId: string): AgentDef | undefined => AGENTS.find((a) => a.id === splitBackendId(backendId).provider);
export const isAgentId = (backendId: string): boolean => !!findAgent(backendId);

/**
 * ready · missing: no CLI found · untested: a version the helper refuses · no-key: not signed
 * in, and the helper has no API key for it · error: it did not start.
 */
export const AGENT_STATES = ["ready", "missing", "untested", "no-key", "error"] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export interface AgentModel {
  id: string;
  name: string;
  context?: number;
}

export interface AgentInfo {
  id: string;
  state: AgentState;
  version?: string;
  /** Plain words for a state other than ready. */
  detail?: string;
  /** The first one is what the CLI runs by default. */
  models: AgentModel[];
}

/** The helper's last answer, kept in chrome.storage.local "agentStatus" by the worker. */
export interface AgentStatus {
  time: number;
  /** The helper's version; absent when it could not be reached. */
  helper?: string;
  /** Why the helper could not be reached. */
  error?: string;
  agents: AgentInfo[];
}

/** What the extension's pages know about agents, for backendStatus(). */
export interface AgentFacts {
  /** The user turned agents on, and Chrome's nativeMessaging permission is granted. */
  on: boolean;
  status?: AgentStatus;
}

export const AGENT_STATUS_KEY = "agentStatus";

/**
 * The status with the models a running CLI just reported, or null when nothing changed. `models`
 * starts with the one it runs: its default, unless the request `named` one; then the default stays
 * the one known so far.
 */
export function withModels(status: AgentStatus | undefined, agent: string, models: AgentModel[], named: boolean, now = Date.now()): AgentStatus | null {
  const info = status?.agents.find((a) => a.id === agent);
  if (!status || info?.state !== "ready" || !models.length) return null;
  const first = named ? models.find((m) => m.id === info.models[0]?.id) : undefined;
  const next = first ? [first, ...models.filter((m) => m !== first)] : models;
  if (JSON.stringify(next) === JSON.stringify(info.models)) return null;
  return { ...status, time: now, agents: status.agents.map((a) => (a === info ? { ...a, models: next } : a)) };
}

export async function getAgentFacts(enabled: boolean): Promise<AgentFacts> {
  const [granted, stored] = await Promise.all([
    chrome.permissions.contains({ permissions: ["nativeMessaging"] }).catch(() => false),
    chrome.storage.local.get(AGENT_STATUS_KEY),
  ]);
  return { on: enabled && granted, status: stored[AGENT_STATUS_KEY] as AgentStatus | undefined };
}

/** Context assumed for a model the CLI gives no size for. */
export const AGENT_CONTEXT = 128_000;
