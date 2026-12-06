// Refreshes the built-in cloud providers' model lists: at browser startup and install/update, and
// from the options page's Refresh button. The router reads each key and hands it to the offscreen
// host, which makes the `GET …/models` call, as for every other provider call.

import type { CloudModel } from "../shared/cloud-models";
import { PROVIDER_MODELS_KEY, recordFetch, type ProviderModelLists } from "../shared/provider-models";
import { BUILTIN_PROVIDERS, type ProviderDef } from "../shared/providers";

export interface RefreshDeps {
  getKey(id: string): Promise<string | undefined>;
  permitted(pattern: string): Promise<boolean>;
  /** The host's `listModels` admin op. */
  list(provider: ProviderDef, apiKey: string): Promise<CloudModel[]>;
  area: chrome.storage.StorageArea;
  now(): number;
}

export interface RefreshResult {
  lists: ProviderModelLists;
  /** Providers not asked, with the reason (no key, locked key store, no host permission). */
  skipped: Record<string, string>;
}

const message = (e: unknown) => String((e as Error)?.message ?? e);

/** Fetches every built-in provider that has a key and host permission, or only the ones named. */
export async function refreshProviderModels(deps: RefreshDeps, only?: string[]): Promise<RefreshResult> {
  const skipped: Record<string, string> = {};
  const providers = BUILTIN_PROVIDERS.filter((p) => !only || only.includes(p.id));
  const outcomes = await Promise.all(providers.map(async (p) => {
    let apiKey: string | undefined;
    try {
      apiKey = await deps.getKey(p.id);
    } catch (e) {
      skipped[p.id] = message(e);
      return null;
    }
    if (!apiKey) {
      skipped[p.id] = "No API key saved";
      return null;
    }
    if (!(await deps.permitted(p.hostPattern))) {
      skipped[p.id] = "Enable the provider to grant access to its API";
      return null;
    }
    try {
      return [p.id, { models: await deps.list(p, apiKey) }] as const;
    } catch (e) {
      return [p.id, { error: message(e) }] as const;
    }
  }));
  // Read after the fetches so a concurrent refresh's results for other providers are kept.
  const lists = ((await deps.area.get(PROVIDER_MODELS_KEY))[PROVIDER_MODELS_KEY] ?? {}) as ProviderModelLists;
  const now = deps.now();
  for (const o of outcomes) if (o) lists[o[0]] = recordFetch(lists[o[0]], o[1], now);
  await deps.area.set({ [PROVIDER_MODELS_KEY]: lists });
  return { lists, skipped };
}
