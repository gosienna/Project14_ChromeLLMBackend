// Whether a backend id a workflow names can run here, and what to use instead when the user won't
// set it up. Pure: the facts (settings, keys, permissions, model lists, downloaded local models)
// are gathered by the caller. Mirrors the router's backendSpec checks, so "ok" here means the
// router will accept the id.

import { CHAT_AGENTS, findAgent, type AgentFacts, type AgentState } from "./agents";
import { mergedCloudModels, type ProviderModelLists } from "./provider-models";
import { findProvider, splitBackendId, type BackendId, type Settings } from "./settings";

export interface BackendFacts {
  settings: Settings;
  keystore: { locked: boolean; unlocked: boolean; providers: string[] };
  /** Provider ids whose host permission is granted. */
  permitted: string[];
  modelLists: ProviderModelLists;
  /** "local:<id>" ids of downloaded local models. */
  localIds: string[];
  /** Agent CLIs (shared/agents.ts); absent: off. */
  agents?: AgentFacts;
}

export type BackendStatus = "ok" | "unknown-provider" | "off" | "no-permission" | "no-key" | "keystore-locked" | "unknown-model" | "local-missing"
  | "agents-off" | "helper-missing" | `agent-${Exclude<AgentState, "ready">}`;

/**
 * Whether a "<provider>:<model>" backend id from the extension's own pages names a model this
 * provider has: the one in settings, a curated or fetched one, or (Ollama) one of the server's tags.
 */
export function isKnownModel(provider: string, model: string, configured: string, lists: ProviderModelLists, ollamaTags: string[] = []): boolean {
  if (model === configured) return true;
  if (provider === "ollama" && ollamaTags.includes(model)) return true;
  return mergedCloudModels(provider, lists[provider]).some((m) => m.id === model);
}

/** The model a provider runs for its bare id (settings, else its default). */
export function configuredModel(facts: BackendFacts, provider: string): string {
  const p = findProvider(facts.settings, provider);
  return (facts.settings.providers[provider]?.model || p?.defaultModel || (provider === "ollama" ? facts.settings.ollama.models[0] : "") || "").trim();
}

/** Can the provider itself run (enabled, permission, key), whatever the model? */
function providerStatus(provider: string, facts: BackendFacts): BackendStatus {
  const p = findProvider(facts.settings, provider);
  if (!p) return "unknown-provider";
  if (p.keyRequired && !facts.settings.providers[provider]?.enabled) return "off";
  if (!facts.permitted.includes(provider)) return "no-permission";
  if (p.keyRequired && !facts.keystore.providers.includes(provider)) return "no-key";
  if (p.keyRequired && facts.keystore.locked && !facts.keystore.unlocked) return "keystore-locked";
  return "ok";
}

function agentStatus(agent: string, model: string | undefined, facts?: AgentFacts): BackendStatus {
  if (!facts?.on) return "agents-off";
  if (!facts.status || facts.status.error) return "helper-missing";
  const info = facts.status.agents.find((a) => a.id === agent);
  if (!info) return "helper-missing";
  if (info.state !== "ready") return `agent-${info.state}`;
  return !model || info.models.some((m) => m.id === model) ? "ok" : "unknown-model";
}

/** Whether an agent's own chat can run (ui/agent/). Antigravity has only that: as a backend id it is unknown. */
export const chatAgentStatus = (agent: string, facts?: AgentFacts): BackendStatus => agentStatus(agent, undefined, facts);

export function backendStatus(id: BackendId, facts: BackendFacts): BackendStatus {
  const { provider, model } = splitBackendId(id);
  if (findAgent(id)) return agentStatus(provider, model, facts.agents);
  if (provider === "local") return !model || facts.localIds.includes(id) ? "ok" : "local-missing";
  const s = providerStatus(provider, facts);
  if (s !== "ok") return s;
  const configured = configuredModel(facts, provider);
  if (!model) return configured ? "ok" : "unknown-model";
  return isKnownModel(provider, model, configured, facts.modelLists, facts.settings.ollama.models) ? "ok" : "unknown-model";
}

/**
 * What replaces a missing id when the user won't set it up: the provider's own model when only
 * the model is missing, the configured local model for a local one, else undefined (the user's
 * default).
 */
export function defaultFor(id: BackendId, facts: BackendFacts): BackendId | undefined {
  const { provider, model } = splitBackendId(id);
  if (provider === "local") return "local";
  if (findAgent(id)) return model && agentStatus(provider, undefined, facts.agents) === "ok" ? provider : undefined;
  if (model && providerStatus(provider, facts) === "ok" && configuredModel(facts, provider)) return provider;
  return undefined;
}

/** The status in plain words, for the import dialog. */
export function statusText(id: BackendId, status: BackendStatus, facts: BackendFacts): string {
  const { provider, model } = splitBackendId(id);
  const name = provider === "local" ? "Local" : (findAgent(id)?.name ?? CHAT_AGENTS.find((a) => a.id === provider)?.name ?? findProvider(facts.settings, provider)?.name ?? provider);
  const detail = facts.agents?.status?.agents.find((a) => a.id === provider)?.detail;
  switch (status) {
    case "ok": return "Ready";
    case "unknown-provider": return provider === "ollama" ? "Ollama isn't connected" : `${name} isn't set up here (a custom provider)`;
    case "off": return `${name} is off`;
    case "no-permission": return `${name} needs permission to reach its API`;
    case "no-key": return `${name} has no API key`;
    case "keystore-locked": return "The key store is locked";
    case "unknown-model": return model ? `${name} doesn't offer ${model} to you` : `${name} has no model chosen`;
    case "agents-off": return `${name} runs on this computer through a helper program; local agents are off`;
    case "helper-missing": return facts.agents?.status?.error ?? "The helper hasn't been checked yet";
    case "agent-missing": return detail ?? `${name} was not found on this computer`;
    case "agent-untested": return detail ?? `This version of ${name} hasn't been tested with the helper`;
    case "agent-no-key": return detail ?? `${name} is not signed in`;
    case "agent-error": return detail ?? `${name} did not start`;
    case "local-missing": return `The local model ${model} isn't downloaded`;
  }
}
