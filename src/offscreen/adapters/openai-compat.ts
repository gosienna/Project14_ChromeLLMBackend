// OpenAI Chat Completions shape: OpenAI, xAI Grok, DeepSeek, OpenRouter, and any compatible
// endpoint the user enters (Ollama, LM Studio, Mistral, Groq...).

import { cappedOutputTokens } from "../../shared/cloud-models";
import { LLMError } from "../../shared/errors";
import { estimateMessageTokens, estimateTokens, type Usage } from "../../shared/protocol";
import type { GenerateResult } from "../backend";
import { openAIToolFields, openAITools, ToolCallAccumulator } from "../tools/openai";
import { parseSSE } from "./sse";
import { dataUrl, guard, post, type Adapter } from "./types";

/** OpenAI reasoning models (o-series, GPT-5 and later) reject any temperature but the default. */
const OPENAI_REASONING = /^(?:o\d|gpt-(?:[5-9]|\d{2}))/;

/**
 * Output-token field for this endpoint. OpenAI and xAI take `max_completion_tokens` and reject
 * or ignore `max_tokens` on current models. DeepSeek, OpenRouter and older servers only know
 * `max_tokens`. The value is an integer, never above that model's output cap.
 */
export function openAIParams(providerId: string, model: string, temperature: number, maxTokens?: number): Record<string, number> {
  const tokens = maxTokens ? cappedOutputTokens(providerId, model, maxTokens, maxTokens) : undefined;
  const field = providerId === "openai" || providerId === "xai" ? "max_completion_tokens" : "max_tokens";
  const limit = tokens ? { [field]: tokens } : {};
  if (providerId === "openai" && OPENAI_REASONING.test(model)) return limit;
  return { temperature, ...limit };
}

/**
 * Chat completions URL. A root address on the Ollama port (`http://host:11434`) is
 * `http://host:11434/v1/chat/completions`. DeepSeek and other roots stay `{base}/chat/completions`.
 */
export function chatCompletionsUrl(providerId: string, baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const u = new URL(base);
  const path = u.pathname.replace(/\/+$/, "");
  if ((providerId === "ollama" || u.port === "11434") && (path === "" || path === "/")) {
    u.pathname = "/v1/chat/completions";
    u.search = "";
    u.hash = "";
    return u.href;
  }
  if (path.endsWith("/chat/completions")) return u.href;
  return `${base}/chat/completions`;
}

export const openAICompatAdapter: Adapter = (cfg, messages, opts, signal, fetchImpl = fetch) =>
  guard(signal, (async function* (): AsyncGenerator<string, GenerateResult> {
    const headers: Record<string, string> = {};
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    if (cfg.provider.id === "openrouter") headers["X-Title"] = "Chrome LLM platform Extension";
    const res = await post(
      fetchImpl,
      chatCompletionsUrl(cfg.provider.id, cfg.provider.baseUrl),
      headers,
      {
        model: cfg.model,
        stream: true,
        stream_options: { include_usage: true },
        ...openAIParams(cfg.provider.id, cfg.model, opts.temperature, opts.maxTokens),
        // toolChoice "none": leave the tools out; OpenAI-style APIs accept tool turns without them.
        ...(opts.tools?.length && opts.toolChoice !== "none" ? { tools: openAITools(opts.tools) } : {}),
        messages: messages.map((m) => ({
          role: m.role,
          content: m.images?.length || m.files?.length
            ? [
                ...(m.content ? [{ type: "text", text: m.content }] : []),
                ...(m.images ?? []).map((i) => ({ type: "image_url", image_url: { url: dataUrl(i) } })),
                ...(m.files ?? []).map((f) => f.mimeType === "audio/wav"
                  ? { type: "input_audio", input_audio: { data: f.data, format: "wav" } }
                  : { type: "file", file: { filename: f.name, file_data: dataUrl(f) } }),
              ]
            : m.toolCalls?.length && !m.content ? null : m.content,
          ...openAIToolFields(m),
        })),
      },
      signal,
      !cfg.provider.keyRequired,
    );
    let usage: Usage | null = null;
    let out = "";
    const calls = new ToolCallAccumulator(opts.onToolInput);
    for await (const ev of parseSSE(res.body!)) {
      if (ev.data === "[DONE]") break;
      const data = JSON.parse(ev.data);
      if (data.error) throw new LLMError("NetworkError", data.error.message ?? "Provider error");
      calls.add(data.choices?.[0]?.delta?.tool_calls);
      const delta = data.choices?.[0]?.delta?.content;
      if (delta) {
        out += delta;
        yield delta;
      }
      if (data.usage) usage = { inputTokens: data.usage.prompt_tokens ?? 0, outputTokens: data.usage.completion_tokens ?? 0 };
    }
    const result = usage ?? { inputTokens: estimateMessageTokens(messages), outputTokens: estimateTokens(out) };
    const toolCalls = calls.finish();
    return toolCalls.length ? { ...result, toolCalls } : result;
  })());
