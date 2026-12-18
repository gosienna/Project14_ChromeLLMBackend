// Deterministic echo engine. Proves the relay chain without a model (Phase 1) and backs tests.

import { abortError } from "../../shared/errors";
import { estimateMessageTokens, estimateTokens, randomId, type ChatMessage } from "../../shared/protocol";
import type { GenerateOptions, GenerateResult } from "../backend";
import type { LocalEngine } from "./types";

export class DummyEngine implements LocalEngine {
  readonly id = "dummy" as const;

  async load(_m: unknown, _c: unknown, onProgress: (f: number) => void) {
    onProgress(0);
    onProgress(1);
  }

  async unload() {}

  async countTokens(messages: ChatMessage[]) {
    return estimateMessageTokens(messages);
  }

  async *generate(messages: ChatMessage[], opts: GenerateOptions, signal: AbortSignal): AsyncGenerator<string, GenerateResult> {
    const last = [...messages].reverse().find((m) => m.role === "user");
    const turns = messages.filter((m) => m.role === "user").length;
    const usage = () => ({ inputTokens: estimateMessageTokens(messages), outputTokens: 1 });
    opts.onTrace?.({ engine: this.id, request: { messages, ...(opts.tools?.length ? { tools: opts.tools } : {}) } });
    // "/tool <name> <json args>" stands in for a model calling a tool it was offered.
    const ask = messages.at(-1) === last ? last?.content.match(/^\/tool (\S+) (.*)$/s) : null;
    if (ask && opts.tools?.some((t) => t.name === ask[1])) {
      // Like a native tool API, the arguments stream in pieces before the call completes.
      for (const piece of ask[2].match(/[\s\S]{1,8}/g) ?? []) {
        if (signal.aborted) throw abortError();
        await new Promise((r) => setTimeout(r, 5));
        opts.onToolInput?.(0, ask[1], piece);
      }
      return { ...usage(), toolCalls: [{ id: randomId(), name: ask[1], arguments: JSON.parse(ask[2]) }] };
    }
    // "/toolloop <name> <json args>" stands in for a model that keeps calling a tool while it is
    // offered; once it isn't, the reply counts the calls and says whether the model was told to stop.
    const loop = last?.content.match(/^\/toolloop (\S+) (.*?)(?:\n\n\[Tool|$)/s);
    if (loop) {
      const calls = messages.slice(messages.lastIndexOf(last!) + 1).filter((m) => m.role === "tool").length;
      if (opts.tools?.some((t) => t.name === loop[1])) {
        return { ...usage(), toolCalls: [{ id: randomId(), name: loop[1], arguments: JSON.parse(loop[2]) }] };
      }
      const notes = messages.map((m) => m.content.match(/\[Tool (?:budget|limit)[^\]]*\]/)?.[0]).filter(Boolean);
      const told = /Tool limit reached/.test(messages.at(-1)?.content ?? "") ? " Told to stop." : "";
      const reply = `Tool loop ended after ${calls} calls.${told} Notes seen: ${notes.length}.`;
      for (const w of reply.split(/(?<=\s)/)) {
        if (signal.aborted) throw abortError();
        await new Promise((r) => setTimeout(r, 5));
        yield w;
      }
      return { inputTokens: estimateMessageTokens(messages), outputTokens: estimateTokens(reply) };
    }
    // "/hang" stands in for a wedged engine: no output until aborted.
    if (messages.at(-1) === last && last?.content === "/hang") {
      await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
      throw abortError();
    }
    const tool = messages.at(-1)?.role === "tool" ? messages.at(-1) : undefined;
    const types = [...(last?.images ?? []), ...(last?.files ?? [])].map((i) => i.mimeType);
    const images = types.length ? ` [${types.join(", ")}]` : "";
    const reply = tool ? `Tool ${tool.name} said: ${tool.content}` : `Echo #${turns}: ${last?.content ?? ""}${images}`;
    // "/think …" stands in for a reasoning model, to test the reasoning path end to end.
    if (last?.content.startsWith("/think") && opts.reasoning !== false) opts.onReasoning?.(`Thinking about: ${last.content}`);
    const words = reply.split(/(?<=\s)/);
    for (const w of words.slice(0, opts.maxTokens ?? words.length)) {
      if (signal.aborted) throw abortError();
      await new Promise((r) => setTimeout(r, 5));
      yield w;
    }
    return { inputTokens: estimateMessageTokens(messages), outputTokens: estimateTokens(reply) };
  }

  async deleteCache() {}
}
