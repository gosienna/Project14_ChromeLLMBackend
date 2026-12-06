// Model lists fetched from the built-in cloud providers' own list endpoints. The curated list in
// cloud-models.ts stays the source of prices, limits and tool modes; a fetched list adds the
// models it doesn't know yet, with whatever metadata the provider reports.
//
// The fetch runs in the offscreen host (it needs the API key); the router stores the result in
// chrome.storage.local under "providerModels". Pure apart from the injected fetch.

import { UNLISTED_CONTEXT, cloudModels, type CloudInput, type CloudModel } from "./cloud-models";
import { httpError, LLMError } from "./errors";
import type { ProviderDef } from "./providers";

export interface ProviderModelList {
  /** When the last attempt finished (ms). */
  fetchedAt: number;
  /** Models from the last successful fetch; kept when a later fetch fails. */
  models: CloudModel[];
  /** When the last successful fetch finished; absent until one succeeds. */
  okAt?: number;
  /** Message of the last attempt's failure; absent when it succeeded. */
  error?: string;
}

export type ProviderModelLists = Record<string, ProviderModelList>;

export const PROVIDER_MODELS_KEY = "providerModels";

/** Pages followed per provider, so a misbehaving cursor can't loop forever. */
const MAX_PAGES = 10;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const posInt = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

/** Ids that are not chat models (embeddings, speech, images, moderation, legacy completions). */
const NOT_CHAT = /embed|tts|whisper|transcribe|dall-e|gpt-image|imagen|imagine|image-generation|-image(?:-|$)|veo|sora|moderation|realtime|native-audio|-live|aqa|babbage|davinci|computer-use|search-preview|^codex|-codex/i;

export function isChatModelId(id: string): boolean {
  return !NOT_CHAT.test(id);
}

/** A model the curated list doesn't describe: CloudBackend's defaults, plus what the provider reported. */
function discovered(id: string, extra: Partial<CloudModel> = {}): CloudModel {
  return { id, name: id, input: ["text", "image"], contextWindow: UNLISTED_CONTEXT, tools: "native", discovered: true, ...extra };
}

interface Page {
  models: CloudModel[];
  next?: string;
}

function anthropicPage(body: unknown): Page {
  const b = obj(body);
  const data = Array.isArray(b?.data) ? b.data : [];
  const models = data.flatMap((raw) => {
    const m = obj(raw);
    const id = str(m?.id);
    if (!id) return [];
    const contextWindow = posInt(m?.max_input_tokens);
    const maxOutput = posInt(m?.max_tokens);
    return [discovered(id, {
      name: str(m?.display_name) ?? id,
      input: ["text", "image", "pdf"],
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxOutput ? { maxOutput } : {}),
    })];
  });
  return { models, next: b?.has_more === true ? str(b.last_id) : undefined };
}

function geminiPage(body: unknown): Page {
  const b = obj(body);
  const list = Array.isArray(b?.models) ? b.models : [];
  const models = list.flatMap((raw) => {
    const m = obj(raw);
    const id = str(m?.name)?.replace(/^models\//, "");
    const methods = Array.isArray(m?.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
    if (!id || !methods.includes("generateContent") || !isChatModelId(id)) return [];
    const contextWindow = posInt(m?.inputTokenLimit);
    const maxOutput = posInt(m?.outputTokenLimit);
    return [discovered(id, {
      name: str(m?.displayName) ?? id,
      input: ["text", "image", "audio", "video", "pdf"],
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxOutput ? { maxOutput: contextWindow ? Math.min(maxOutput, contextWindow) : maxOutput } : {}),
      ...(m?.thinking === true ? { reasoning: "always" as const } : {}),
    })];
  });
  return { models, next: str(b?.nextPageToken) };
}

const MODALITIES: CloudInput[] = ["text", "image", "audio", "video", "pdf"];
const toModality = (v: unknown): CloudInput | undefined => (v === "file" ? "pdf" : MODALITIES.find((x) => x === v));

/** USD per token as a string ("0.000002") to USD per million tokens. */
const perMillion = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : undefined;
};

/** OpenRouter's listing carries names, context, modalities, prices and supported parameters. */
function openRouterModel(m: Json, id: string): CloudModel | null {
  const arch = obj(m.architecture);
  const out = Array.isArray(arch?.output_modalities) ? arch.output_modalities : ["text"];
  if (!out.includes("text") || out.some((x) => x === "image" || x === "audio")) return null;
  const input = (Array.isArray(arch?.input_modalities) ? arch.input_modalities : ["text"]).flatMap((x) => toModality(x) ?? []);
  const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
  const pricing = obj(m.pricing);
  const pin = perMillion(pricing?.prompt);
  const pout = perMillion(pricing?.completion);
  const cached = perMillion(pricing?.input_cache_read);
  const contextWindow = posInt(m.context_length);
  const maxOutput = posInt(obj(m.top_provider)?.max_completion_tokens);
  // A negative price ("-1") marks a router whose price depends on the model it picks.
  const priced = pin !== undefined && pout !== undefined;
  return discovered(id, {
    name: str(m.name) ?? id,
    input: input.includes("text") ? input : ["text", ...input],
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutput && (!contextWindow || maxOutput <= contextWindow) ? { maxOutput } : {}),
    ...(params.includes("reasoning") ? { reasoning: params.includes("include_reasoning") ? "hybrid" as const : "always" as const } : {}),
    tools: params.length && !params.includes("tools") ? "prompted" : "native",
    ...(priced ? { price: { input: pin, output: pout, ...(cached !== undefined && cached > 0 ? { cachedInput: cached } : {}) } } : {}),
  });
}

function openAIPage(providerId: string, body: unknown): Page {
  const b = obj(body);
  const data = Array.isArray(b?.data) ? b.data : [];
  const models = data.flatMap((raw) => {
    const m = obj(raw);
    const id = str(m?.id);
    if (!m || !id) return [];
    if (providerId === "openrouter") {
      const r = openRouterModel(m, id);
      return r ? [r] : [];
    }
    if (!isChatModelId(id)) return [];
    const contextWindow = posInt(m.context_length) ?? posInt(m.context_window);
    return [discovered(id, contextWindow ? { contextWindow } : {})];
  });
  return { models };
}

/** URL and headers for one page of a provider's model list. */
export function modelListRequest(provider: ProviderDef, apiKey: string, cursor?: string): { url: string; headers: Record<string, string> } {
  const base = provider.baseUrl.replace(/\/+$/, "");
  switch (provider.adapter) {
    case "anthropic":
      return {
        url: `${base}/models?limit=1000${cursor ? `&after_id=${encodeURIComponent(cursor)}` : ""}`,
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
      };
    case "gemini":
      return {
        url: `${base}/models?pageSize=1000${cursor ? `&pageToken=${encodeURIComponent(cursor)}` : ""}`,
        headers: { "x-goog-api-key": apiKey },
      };
    case "openai-compat":
      return { url: `${base}/models`, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} };
  }
}

export function parseModelListPage(provider: ProviderDef, body: unknown): Page {
  switch (provider.adapter) {
    case "anthropic":
      return anthropicPage(body);
    case "gemini":
      return geminiPage(body);
    case "openai-compat":
      return openAIPage(provider.id, body);
  }
}

/** Every chat model the provider lists for this key, in the provider's order. */
export async function fetchProviderModels(provider: ProviderDef, apiKey: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<CloudModel[]> {
  const seen = new Map<string, CloudModel>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { url, headers } = modelListRequest(provider, apiKey, cursor);
    let res: Response;
    try {
      res = await fetchImpl(url, { headers, signal });
    } catch (e) {
      throw new LLMError("NetworkError", `Could not reach ${new URL(url).host}: ${e instanceof Error ? e.message : e}`);
    }
    if (!res.ok) throw httpError(res.status, await res.text().catch(() => ""), !provider.keyRequired);
    const { models, next } = parseModelListPage(provider, await res.json());
    for (const m of models) if (!seen.has(m.id)) seen.set(m.id, m);
    if (!next || next === cursor) break;
    cursor = next;
  }
  return [...seen.values()];
}

/**
 * The curated models, then the fetched ones the curated list doesn't have. Curated entries keep
 * their own metadata; `offered` is false for a curated model the provider's list left out.
 */
export function mergedCloudModels(providerId: string, list?: ProviderModelList): CloudModel[] {
  const curated = cloudModels(providerId);
  if (!list?.okAt) return curated;
  const fetched = new Set(list.models.map((m) => m.id));
  const known = new Set(curated.map((m) => m.id));
  return [
    ...curated.map((m) => (fetched.has(m.id) ? m : { ...m, offered: false })),
    ...list.models.filter((m) => !known.has(m.id)),
  ];
}

/** Curated entry first, then the fetched one. */
export function findMergedCloudModel(providerId: string, modelId: string, list?: ProviderModelList): CloudModel | undefined {
  return mergedCloudModels(providerId, list).find((m) => m.id === modelId);
}

/** Records one fetch attempt, keeping the previous models when it failed. */
export function recordFetch(prev: ProviderModelList | undefined, outcome: { models: CloudModel[] } | { error: string }, now: number): ProviderModelList {
  if ("error" in outcome) return { fetchedAt: now, models: prev?.models ?? [], ...(prev?.okAt ? { okAt: prev.okAt } : {}), error: outcome.error };
  return { fetchedAt: now, okAt: now, models: outcome.models };
}

export async function getProviderModelLists(area: chrome.storage.StorageArea = chrome.storage.local): Promise<ProviderModelLists> {
  const got = await area.get(PROVIDER_MODELS_KEY);
  return (got[PROVIDER_MODELS_KEY] ?? {}) as ProviderModelLists;
}
