import { describe, expect, it } from "vitest";
import { refreshProviderModels, type RefreshDeps } from "../src/background/model-refresh";
import { listModels } from "../src/background/models";
import { CloudBackend } from "../src/offscreen/cloud-backend";
import {
  PROVIDER_MODELS_KEY,
  fetchProviderModels,
  findMergedCloudModel,
  isChatModelId,
  mergedCloudModels,
  modelListRequest,
  parseModelListPage,
  recordFetch,
  type ProviderModelList,
} from "../src/shared/provider-models";
import { cloudModels, UNLISTED_CONTEXT } from "../src/shared/cloud-models";
import { BUILTIN_PROVIDERS } from "../src/shared/providers";
import { DEFAULT_SETTINGS, defaultSite } from "../src/shared/settings";
import { fakeArea } from "./fake-storage";

const provider = (id: string) => BUILTIN_PROVIDERS.find((p) => p.id === id)!;
const ids = (list: { id: string }[]) => list.map((m) => m.id);

function jsonFetch(pages: unknown[], status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    const body = pages[Math.min(calls.length - 1, pages.length - 1)];
    return new Response(status === 200 ? JSON.stringify(body) : String(body), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("model list requests", () => {
  it("uses each provider's list endpoint and key header", () => {
    expect(modelListRequest(provider("anthropic"), "K")).toEqual({
      url: "https://api.anthropic.com/v1/models?limit=1000",
      headers: { "x-api-key": "K", "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
    });
    expect(modelListRequest(provider("anthropic"), "K", "claude-x").url).toContain("&after_id=claude-x");
    expect(modelListRequest(provider("gemini"), "K", "tok")).toEqual({
      url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=tok",
      headers: { "x-goog-api-key": "K" },
    });
    expect(modelListRequest(provider("openai"), "K")).toEqual({ url: "https://api.openai.com/v1/models", headers: { authorization: "Bearer K" } });
    expect(modelListRequest(provider("deepseek"), "K").url).toBe("https://api.deepseek.com/models");
    expect(modelListRequest(provider("openrouter"), "K").url).toBe("https://openrouter.ai/api/v1/models");
  });
});

describe("model list parsing", () => {
  it("reads Anthropic's list and its cursor", () => {
    const page = parseModelListPage(provider("anthropic"), {
      data: [
        { type: "model", id: "claude-new-6", display_name: "Claude New 6", max_input_tokens: 2_000_000, max_tokens: 256_000 },
        { type: "model", id: "claude-plain" },
      ],
      has_more: true,
      last_id: "claude-plain",
    });
    expect(page.next).toBe("claude-plain");
    expect(page.models[0]).toMatchObject({ id: "claude-new-6", name: "Claude New 6", contextWindow: 2_000_000, maxOutput: 256_000, discovered: true });
    expect(page.models[1]).toMatchObject({ id: "claude-plain", name: "claude-plain", contextWindow: UNLISTED_CONTEXT });
    expect(parseModelListPage(provider("anthropic"), { data: [], has_more: false, last_id: "x" }).next).toBeUndefined();
  });

  it("keeps Gemini models that generate content, without the models/ prefix", () => {
    const page = parseModelListPage(provider("gemini"), {
      models: [
        { name: "models/gemini-9-flash", displayName: "Gemini 9 Flash", inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent", "countTokens"], thinking: true },
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemini-9-flash-preview-tts", supportedGenerationMethods: ["generateContent"] },
        { name: "models/imagen-5", supportedGenerationMethods: ["predict"] },
      ],
      nextPageToken: "p2",
    });
    expect(ids(page.models)).toEqual(["gemini-9-flash"]);
    expect(page.models[0]).toMatchObject({ name: "Gemini 9 Flash", contextWindow: 1048576, maxOutput: 65536, reasoning: "always" });
    expect(page.next).toBe("p2");
  });

  it("drops OpenAI-format models that can't chat", () => {
    const page = parseModelListPage(provider("openai"), {
      object: "list",
      data: ["gpt-7", "text-embedding-3-large", "tts-1", "whisper-1", "dall-e-3", "gpt-image-2", "omni-moderation-latest", "gpt-realtime", "o5-mini"].map((id) => ({ id, object: "model" })),
    });
    expect(ids(page.models)).toEqual(["gpt-7", "o5-mini"]);
    expect(isChatModelId("grok-imagine-video")).toBe(false);
    expect(isChatModelId("grok-5")).toBe(true);
  });

  it("reads OpenRouter's names, context, modalities, prices and parameters", () => {
    const page = parseModelListPage(provider("openrouter"), {
      data: [
        {
          id: "vendor/model-x",
          name: "Vendor: Model X",
          context_length: 400000,
          architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
          pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002" },
          top_provider: { max_completion_tokens: 128000 },
          supported_parameters: ["tools", "reasoning", "include_reasoning", "max_tokens"],
        },
        { id: "vendor/no-tools", architecture: { output_modalities: ["text"] }, supported_parameters: ["max_tokens"], pricing: { prompt: "-1", completion: "-1" } },
        { id: "vendor/image-gen", architecture: { output_modalities: ["image", "text"] } },
      ],
    });
    expect(ids(page.models)).toEqual(["vendor/model-x", "vendor/no-tools"]);
    expect(page.models[0]).toMatchObject({
      name: "Vendor: Model X",
      input: ["text", "image", "pdf"],
      contextWindow: 400000,
      maxOutput: 128000,
      reasoning: "hybrid",
      tools: "native",
      price: { input: 2, output: 10, cachedInput: 0.2 },
    });
    expect(page.models[1]).toMatchObject({ tools: "prompted" });
    expect(page.models[1].price).toBeUndefined();
  });

  it("survives malformed bodies", () => {
    for (const p of BUILTIN_PROVIDERS) {
      expect(parseModelListPage(p, null).models).toEqual([]);
      expect(parseModelListPage(p, { data: "x", models: [1, null, {}] }).models).toEqual([]);
    }
  });
});

describe("fetchProviderModels", () => {
  it("follows pages and removes duplicates", async () => {
    const { f, calls } = jsonFetch([
      { models: [{ name: "models/a", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "t" },
      { models: [{ name: "models/a", supportedGenerationMethods: ["generateContent"] }, { name: "models/b", supportedGenerationMethods: ["generateContent"] }] },
    ]);
    expect(ids(await fetchProviderModels(provider("gemini"), "K", f))).toEqual(["a", "b"]);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain("pageToken=t");
  });

  it("stops when a cursor repeats", async () => {
    const { f, calls } = jsonFetch([{ data: [{ id: "claude-a" }], has_more: true, last_id: "claude-a" }]);
    await fetchProviderModels(provider("anthropic"), "K", f);
    expect(calls).toHaveLength(2);
  });

  it("turns HTTP errors into provider errors", async () => {
    const { f } = jsonFetch(["bad key"], 401);
    await expect(fetchProviderModels(provider("openai"), "K", f)).rejects.toMatchObject({ name: "NotAllowedError" });
  });
});

describe("merging with the curated list", () => {
  const list = (models: string[], extra: Partial<ProviderModelList> = {}): ProviderModelList => ({
    fetchedAt: 1,
    okAt: 1,
    models: models.map((id) => ({ id, name: id, input: ["text"], contextWindow: 1000, tools: "native", discovered: true })),
    ...extra,
  });

  it("is the curated list until a fetch succeeds", () => {
    expect(mergedCloudModels("anthropic")).toEqual(cloudModels("anthropic"));
    expect(mergedCloudModels("anthropic", { fetchedAt: 1, models: [], error: "x" })).toEqual(cloudModels("anthropic"));
  });

  it("appends new models and flags curated ones the provider left out", () => {
    const curated = cloudModels("anthropic");
    const merged = mergedCloudModels("anthropic", list([curated[0].id, "claude-new"]));
    expect(ids(merged)).toEqual([...ids(curated), "claude-new"]);
    expect(merged[0].offered).toBeUndefined();
    expect(merged[1].offered).toBe(false);
    // Curated metadata wins over the fetched entry.
    expect(findMergedCloudModel("anthropic", curated[0].id, list([curated[0].id]))).toEqual(curated[0]);
    expect(findMergedCloudModel("anthropic", "claude-new", list(["claude-new"]))?.contextWindow).toBe(1000);
  });

  it("keeps the last good models when a fetch fails", () => {
    const ok = recordFetch(undefined, { models: list(["a"]).models }, 10);
    expect(ok).toMatchObject({ fetchedAt: 10, okAt: 10 });
    const failed = recordFetch(ok, { error: "down" }, 20);
    expect(failed).toMatchObject({ fetchedAt: 20, okAt: 10, error: "down" });
    expect(ids(failed.models)).toEqual(["a"]);
    expect(recordFetch(undefined, { error: "down" }, 5).okAt).toBeUndefined();
  });

  it("adds fetched models to localLLM.models()", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const site = { ...defaultSite("https://a.example"), allowedBackends: ["anthropic"], backend: "anthropic" };
    const models = listModels({ settings, site, host: null, providers: [provider("anthropic")], modelLists: { anthropic: list(["claude-new"]) } });
    expect(models.at(-1)).toMatchObject({ id: "anthropic:claude-new", contextWindow: 1000, price: null });
    expect(models.filter((m) => m.id.startsWith("anthropic:"))).toHaveLength(cloudModels("anthropic").length + 1);
  });

  it("gives CloudBackend the fetched limits for a model the curated list lacks", () => {
    const info = list(["claude-new"]).models[0];
    const b = new CloudBackend({ kind: "cloud", provider: provider("anthropic"), model: "claude-new", apiKey: "K", info });
    expect(b.contextWindow()).toBe(1000);
    expect(b.acceptsImages()).toBe(false);
    // A curated id ignores a stray info entry.
    const curated = cloudModels("anthropic")[0];
    expect(new CloudBackend({ kind: "cloud", provider: provider("anthropic"), model: curated.id, apiKey: "K", info }).contextWindow()).toBe(curated.contextWindow);
  });
});

describe("refreshProviderModels", () => {
  function deps(patch: Partial<RefreshDeps> = {}): RefreshDeps & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      getKey: async (id) => (id === "anthropic" || id === "openai" ? `key-${id}` : undefined),
      permitted: async (pattern) => !pattern.includes("openai"),
      list: async (p, key) => {
        asked.push(`${p.id}:${key}`);
        return [{ id: `${p.id}-m`, name: "m", input: ["text"], contextWindow: 1, tools: "native", discovered: true }];
      },
      area: fakeArea(),
      now: () => 42,
      ...patch,
    };
  }

  it("asks only providers with a key and host permission, and stores the lists", async () => {
    const d = deps();
    const { lists, skipped } = await refreshProviderModels(d);
    expect(d.asked).toEqual(["anthropic:key-anthropic"]);
    expect(Object.keys(lists)).toEqual(["anthropic"]);
    expect(skipped.openai).toMatch(/Enable the provider/);
    expect(skipped.gemini).toBe("No API key saved");
    expect((await d.area.get(PROVIDER_MODELS_KEY))[PROVIDER_MODELS_KEY]).toEqual(lists);
  });

  it("limits the refresh to the named providers and keeps the others", async () => {
    const d = deps({ getKey: async () => "k", permitted: async () => true });
    await refreshProviderModels(d);
    d.asked.length = 0;
    const { lists } = await refreshProviderModels({ ...d, list: async () => { throw new Error("down"); } }, ["gemini"]);
    expect(lists.gemini).toMatchObject({ error: "down", okAt: 42 });
    expect(ids(lists.gemini.models)).toEqual(["gemini-m"]);
    expect(lists.anthropic.error).toBeUndefined();
  });

  it("reports a locked key store as skipped", async () => {
    const { skipped } = await refreshProviderModels(deps({ getKey: async () => { throw new Error("Key store is locked"); } }), ["anthropic"]);
    expect(skipped).toEqual({ anthropic: "Key store is locked" });
  });
});
