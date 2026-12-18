import { describe, expect, it } from "vitest";
import { anthropicAdapter, anthropicMaxTokens, takesTemperature } from "../src/offscreen/adapters/anthropic";
import { geminiAdapter } from "../src/offscreen/adapters/gemini";
import { openAICompatAdapter, openAIParams, chatCompletionsUrl } from "../src/offscreen/adapters/openai-compat";
import type { Adapter } from "../src/offscreen/adapters/types";
import type { ChatMessage } from "../src/shared/protocol";
import { BUILTIN_PROVIDERS } from "../src/shared/providers";
import { streamOf } from "./streams";

const provider = (id: string) => BUILTIN_PROVIDERS.find((p) => p.id === id)!;
const sse = (events: object[], done = false) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");

function mockFetch(body: string, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(status === 200 ? streamOf(body) : body, { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const IMG = { mimeType: "image/png", data: "iVBORw0KGgo=" } as const;
const withImage: ChatMessage[] = [{ role: "user", content: "what is this", images: [IMG] }, { role: "assistant", content: "a cat" }, { role: "user", content: "", images: [IMG] }];

async function run(adapter: Adapter, id: string, f: typeof fetch, signal = new AbortController().signal, messages: ChatMessage[] = [{ role: "system", content: "S" }, { role: "user", content: "hi" }]) {
  const gen = adapter({ provider: provider(id), model: "m", apiKey: "KEY" }, messages, { temperature: 0.5, topK: 3 }, signal, f);
  const chunks: string[] = [];
  let step = await gen.next();
  while (!step.done) {
    chunks.push(step.value);
    step = await gen.next();
  }
  return { text: chunks.join(""), usage: step.value };
}

describe("anthropicAdapter", () => {
  it("maps system prompt, headers and SSE events", async () => {
    const { f, calls } = mockFetch(sse([
      { type: "message_start", message: { usage: { input_tokens: 12 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } },
      { type: "message_delta", usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]));
    const r = await run(anthropicAdapter, "anthropic", f);
    expect(r).toEqual({ text: "Hello", usage: { inputTokens: 12, outputTokens: 2 } });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("KEY");
    expect(headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.system).toBe("S");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("maps HTTP errors to Prompt API error names", async () => {
    const { f } = mockFetch("bad key", 401);
    await expect(run(anthropicAdapter, "anthropic", f)).rejects.toMatchObject({ name: "NotAllowedError" });
    const { f: f2 } = mockFetch("slow down", 429);
    await expect(run(anthropicAdapter, "anthropic", f2)).rejects.toMatchObject({ name: "QuotaExceededError" });
  });

  it("sends temperature only to models that still take it", async () => {
    for (const id of ["claude-3-5-sonnet-20241022", "claude-opus-4-20250514", "claude-opus-4-1-20250805", "claude-sonnet-4-6", "claude-haiku-4-5"]) {
      expect(takesTemperature(id), id).toBe(true);
    }
    for (const id of ["claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "claude-opus-5-5", "claude-sonnet-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1", "m"]) {
      expect(takesTemperature(id), id).toBe(false);
    }
    const { f, calls } = mockFetch(sse([{ type: "message_stop" }]));
    await run(anthropicAdapter, "anthropic", f);
    expect(JSON.parse(calls[0].init.body as string)).not.toHaveProperty("temperature");
  });

  it("caps max_tokens at the model's output limit", async () => {
    expect(anthropicMaxTokens("claude-opus-5-5", 994_251)).toBe(128_000);
    expect(anthropicMaxTokens("claude-sonnet-4-6", 994_251)).toBe(64_000);
    expect(anthropicMaxTokens("claude-haiku-4-5", 100)).toBe(100);
    expect(anthropicMaxTokens("claude-opus-5-5")).toBe(4096);
    expect(anthropicMaxTokens("custom-model", 994_251)).toBe(994_251);

    const { f, calls } = mockFetch(sse([{ type: "message_stop" }]));
    const gen = anthropicAdapter(
      { provider: provider("anthropic"), model: "claude-opus-5-5", apiKey: "KEY" },
      [{ role: "user", content: "hi" }],
      { temperature: 0.5, topK: 3, maxTokens: 994_251 },
      new AbortController().signal,
      f,
    );
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    expect(JSON.parse(calls[0].init.body as string).max_tokens).toBe(128_000);
  });
});

describe("openAICompatAdapter", () => {
  it("streams deltas and reads usage", async () => {
    const { f, calls } = mockFetch(sse([
      { choices: [{ delta: { content: "A" } }] },
      { choices: [{ delta: { content: "B" } }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } },
    ], true));
    const r = await run(openAICompatAdapter, "xai", f);
    expect(r).toEqual({ text: "AB", usage: { inputTokens: 7, outputTokens: 2 } });
    expect(calls[0].url).toBe("https://api.x.ai/v1/chat/completions");
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer KEY");
  });

  it("sends Ollama's root URL to /v1/chat/completions", () => {
    const root = "http://s-macbook-pro.tail83e352.ts.net:11434";
    expect(chatCompletionsUrl("ollama", root)).toBe(`${root}/v1/chat/completions`);
    expect(chatCompletionsUrl("custom-1", root)).toBe(`${root}/v1/chat/completions`);
    expect(chatCompletionsUrl("ollama", `${root}/v1`)).toBe(`${root}/v1/chat/completions`);
    expect(chatCompletionsUrl("deepseek", "https://api.deepseek.com")).toBe("https://api.deepseek.com/chat/completions");
  });

  it("surfaces aborts as AbortError", async () => {
    const ac = new AbortController();
    ac.abort();
    const f = (async (_u: string, init: RequestInit) => {
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return new Response("");
    }) as unknown as typeof fetch;
    await expect(run(openAICompatAdapter, "openai", f, ac.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("uses each provider's output-token field and caps it at the model limit", () => {
    expect(openAIParams("openai", "gpt-6-luna", 0.5, 100)).toEqual({ max_completion_tokens: 100 });
    expect(openAIParams("openai", "gpt-5.4-mini", 0.5, 100)).toEqual({ max_completion_tokens: 100 });
    expect(openAIParams("openai", "o4-mini", 0.5)).toEqual({});
    expect(openAIParams("openai", "gpt-4.1-mini", 0.5, 100)).toEqual({ temperature: 0.5, max_completion_tokens: 100 });
    expect(openAIParams("openai", "gpt-4o-mini", 0.5, 100_000)).toEqual({ temperature: 0.5, max_completion_tokens: 16_384 });
    // xAI deprecated max_tokens; its output default is 128K.
    expect(openAIParams("xai", "grok-4.3", 0.5, 100)).toEqual({ temperature: 0.5, max_completion_tokens: 100 });
    expect(openAIParams("xai", "grok-4.3", 0.5, 994_251)).toEqual({ temperature: 0.5, max_completion_tokens: 128_000 });
    expect(openAIParams("deepseek", "deepseek-flash", 0.5, 994_251)).toEqual({ temperature: 0.5, max_tokens: 384_000 });
    expect(openAIParams("openrouter", "google/gemini-3.8-flash", 0.5, 994_251)).toEqual({ temperature: 0.5, max_tokens: 65_536 });
    expect(openAIParams("openrouter", "openrouter/auto", 0.5, 1_999_986)).toEqual({ temperature: 0.5, max_tokens: 65_536 });
    // Endpoints outside the list keep the classic field and the requested value.
    expect(openAIParams("custom-ollama", "gpt-oss", 0.5, 100)).toEqual({ temperature: 0.5, max_tokens: 100 });
  });
});

describe("geminiAdapter", () => {
  it("maps roles and system instruction", async () => {
    const { f, calls } = mockFetch(sse([
      { candidates: [{ content: { parts: [{ text: "Hi" }] } }] },
      { candidates: [{ content: { parts: [{ text: "!" }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } },
    ]));
    const r = await run(geminiAdapter, "gemini", f);
    expect(r).toEqual({ text: "Hi!", usage: { inputTokens: 4, outputTokens: 2 } });
    expect(calls[0].url).toContain("/models/m:streamGenerateContent?alt=sse");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.systemInstruction.parts[0].text).toBe("S");
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);
  });

  it("caps maxOutputTokens at 65536", async () => {
    const { f, calls } = mockFetch(sse([]));
    const gen = geminiAdapter(
      { provider: provider("gemini"), model: "gemini-3.8-flash", apiKey: "KEY" },
      [{ role: "user", content: "hi" }],
      { temperature: 0.5, topK: 3, maxTokens: 994_251 },
      new AbortController().signal,
      f,
    );
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    expect(JSON.parse(calls[0].init.body as string).generationConfig.maxOutputTokens).toBe(65_536);
  });
});

describe("image input", () => {
  const body = (calls: Array<{ init: RequestInit }>) => JSON.parse(calls[0].init.body as string);

  it("anthropic: base64 image blocks before the text, no empty text block", async () => {
    const { f, calls } = mockFetch(sse([{ type: "message_stop" }]));
    await run(anthropicAdapter, "anthropic", f, undefined, withImage);
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: IMG.data } };
    expect(body(calls).messages).toEqual([
      { role: "user", content: [image, { type: "text", text: "what is this" }] },
      { role: "assistant", content: "a cat" },
      { role: "user", content: [image] },
    ]);
  });

  it("openai-compat: data URL image parts, and no extra fields leak into messages", async () => {
    const { f, calls } = mockFetch(sse([], true));
    await run(openAICompatAdapter, "openai", f, undefined, withImage);
    const image = { type: "image_url", image_url: { url: `data:image/png;base64,${IMG.data}` } };
    expect(body(calls).messages).toEqual([
      { role: "user", content: [{ type: "text", text: "what is this" }, image] },
      { role: "assistant", content: "a cat" },
      { role: "user", content: [image] },
    ]);
  });

  it("gemini: inlineData parts", async () => {
    const { f, calls } = mockFetch(sse([]));
    await run(geminiAdapter, "gemini", f, undefined, withImage);
    const image = { inlineData: { mimeType: "image/png", data: IMG.data } };
    expect(body(calls).contents).toEqual([
      { role: "user", parts: [image, { text: "what is this" }] },
      { role: "model", parts: [{ text: "a cat" }] },
      { role: "user", parts: [image] },
    ]);
  });
  const PDF = { mimeType: "application/pdf", data: "JVBERi0=", name: "a.pdf" } as const;
  const WAV = { mimeType: "audio/wav", data: "UklGRg==", name: "r.wav" } as const;

  it("anthropic: PDFs as document blocks ahead of the text", async () => {
    const { f, calls } = mockFetch(sse([]));
    await run(anthropicAdapter, "anthropic", f, undefined, [{ role: "user", content: "sum up", files: [PDF] }]);
    expect(body(calls).messages).toEqual([
      { role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: PDF.data }, title: "a.pdf" }, { type: "text", text: "sum up" }] },
    ]);
  });

  it("openai-compat: file and input_audio parts", async () => {
    const { f, calls } = mockFetch(sse([], true));
    await run(openAICompatAdapter, "openai", f, undefined, [{ role: "user", content: "x", files: [PDF, WAV] }]);
    expect(body(calls).messages).toEqual([
      { role: "user", content: [
        { type: "text", text: "x" },
        { type: "file", file: { filename: "a.pdf", file_data: `data:application/pdf;base64,${PDF.data}` } },
        { type: "input_audio", input_audio: { data: WAV.data, format: "wav" } },
      ] },
    ]);
  });

  it("gemini: files as inlineData, no empty text part", async () => {
    const { f, calls } = mockFetch(sse([]));
    await run(geminiAdapter, "gemini", f, undefined, [{ role: "user", content: "", files: [PDF, WAV] }]);
    expect(body(calls).contents).toEqual([
      { role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: PDF.data } }, { inlineData: { mimeType: "audio/wav", data: WAV.data } }] },
    ]);
  });
});
