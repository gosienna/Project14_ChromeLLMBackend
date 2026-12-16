import { describe, expect, it } from "vitest";
import { deliversTo } from "../src/background/policy";
import { anthropicAdapter } from "../src/offscreen/adapters/anthropic";
import { geminiAdapter } from "../src/offscreen/adapters/gemini";
import { openAICompatAdapter } from "../src/offscreen/adapters/openai-compat";
import type { Adapter } from "../src/offscreen/adapters/types";
import type { GenerateOptions } from "../src/offscreen/backend";
import { COUNTDOWN_FROM, roundNote, withNote } from "../src/offscreen/tool-rounds";
import { MAX_TOOL_ROUNDS, parsePageRequest, type ChatMessage, type ToolDecl } from "../src/shared/protocol";
import { BUILTIN_PROVIDERS } from "../src/shared/providers";
import { DEFAULT_SETTINGS, toolRoundLimit } from "../src/shared/settings";
import { streamOf } from "./streams";

describe("roundNote", () => {
  it("is silent until the last rounds, then counts down", () => {
    const limit = 8;
    const notes = Array.from({ length: limit }, (_, round) => roundNote(round, limit, false));
    expect(notes.slice(0, limit - COUNTDOWN_FROM).every((n) => n === null)).toBe(true);
    expect(notes[5]).toMatch(/3 rounds of tool calls left/);
    expect(notes[6]).toMatch(/2 rounds of tool calls left/);
    expect(notes[7]).toMatch(/last round of tool calls/);
  });
  it("counts from the first round when the limit is small", () => {
    expect(roundNote(0, 1, false)).toMatch(/last round/);
    expect(roundNote(0, 2, false)).toMatch(/2 rounds/);
  });
  it("tells the model the limit is reached on the round without tools", () => {
    expect(roundNote(8, 8, true)).toMatch(/Tool limit reached: you have used all 8 tool rounds/);
  });
});

describe("withNote", () => {
  const messages: ChatMessage[] = [{ role: "user", content: "q" }, { role: "tool", name: "t", toolCallId: "1", content: "result" }];
  it("adds the note to a copy of the last message only", () => {
    const out = withNote(messages, "[Tool budget: x]");
    expect(out[1].content).toBe("result\n\n[Tool budget: x]");
    expect(out[0]).toBe(messages[0]);
    expect(messages[1].content).toBe("result");
  });
  it("leaves the messages as they are without a note", () => {
    expect(withNote(messages, null)).toBe(messages);
  });
});

describe("tool-round setting", () => {
  it("defaults to 8 and stays within 1..MAX_TOOL_ROUNDS", () => {
    expect(toolRoundLimit(DEFAULT_SETTINGS.limits)).toBe(8);
    expect(toolRoundLimit({ maxToolRounds: 0 })).toBe(1);
    expect(toolRoundLimit({ maxToolRounds: 1e6 })).toBe(MAX_TOOL_ROUNDS);
    expect(toolRoundLimit({ maxToolRounds: 3.7 })).toBe(3);
    expect(toolRoundLimit({} as { maxToolRounds: number })).toBe(8);
  });
});

describe("tool-limit protocol", () => {
  const reply = (more: unknown) => ({ kind: "tool-limit-reply", id: "r2", target: "r1", more });
  it("accepts a reply only from the extension's own pages", () => {
    expect(parsePageRequest(reply(4), { ui: true })).not.toBeNull();
    expect(parsePageRequest(reply(0), { ui: true })).not.toBeNull();
    expect(parsePageRequest(reply(4))).toBeNull();
  });
  it("bounds the rounds a reply may add", () => {
    expect(parsePageRequest(reply(-1), { ui: true })).toBeNull();
    expect(parsePageRequest(reply(1.5), { ui: true })).toBeNull();
    expect(parsePageRequest(reply(MAX_TOOL_ROUNDS + 1), { ui: true })).toBeNull();
    expect(parsePageRequest({ ...reply(2), extra: 1 }, { ui: true })).toBeNull();
  });
  it("sends the countdown and the limit question only to the extension's UI", () => {
    expect(deliversTo("tool-round", false, true)).toBe(false);
    expect(deliversTo("tool-limit", false, true)).toBe(false);
    expect(deliversTo("tool-round", true)).toBe(true);
    expect(deliversTo("tool-limit", true)).toBe(true);
  });
});

describe("a round that must not call tools", () => {
  const tools: ToolDecl[] = [{ name: "get", description: "Get", inputSchema: { type: "object", properties: {} } }];
  const history: ChatMessage[] = [
    { role: "user", content: "q" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "get", arguments: {} }] },
    { role: "tool", toolCallId: "c1", name: "get", content: "r" },
  ];
  const provider = (id: string) => BUILTIN_PROVIDERS.find((p) => p.id === id)!;

  async function body(adapter: Adapter, id: string, events: string, opts: Partial<GenerateOptions>) {
    let sent: string | undefined;
    const f = (async (_url: string, init: RequestInit) => {
      sent = init.body as string;
      return new Response(streamOf(events));
    }) as unknown as typeof fetch;
    const gen = adapter({ provider: provider(id), model: "m", apiKey: "KEY" }, history, { temperature: 0.5, topK: 3, ...opts }, new AbortController().signal, f);
    for (let s = await gen.next(); !s.done; s = await gen.next());
    return JSON.parse(sent!);
  }

  it("lists the tools for Anthropic but forbids calling them", async () => {
    const events = [{ type: "message_start", message: { usage: { input_tokens: 1 } } }, { type: "message_stop" }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    const b = await body(anthropicAdapter, "anthropic", events, { tools, toolChoice: "none" });
    expect(b.tools).toHaveLength(1);
    expect(b.tool_choice).toEqual({ type: "none" });
    const open = await body(anthropicAdapter, "anthropic", events, { tools });
    expect(open.tool_choice).toBeUndefined();
  });

  it("leaves the tools out for OpenAI-style and Gemini APIs", async () => {
    const oa = await body(openAICompatAdapter, "openai", "data: [DONE]\n\n", { tools, toolChoice: "none" });
    expect(oa.tools).toBeUndefined();
    const gm = await body(geminiAdapter, "gemini", "", { tools, toolChoice: "none" });
    expect(gm.tools).toBeUndefined();
  });
});
