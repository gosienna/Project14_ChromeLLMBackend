import { describe, expect, it } from "vitest";
import { anthropicAdapter } from "../src/offscreen/adapters/anthropic";
import { geminiAdapter } from "../src/offscreen/adapters/gemini";
import { openAICompatAdapter } from "../src/offscreen/adapters/openai-compat";
import type { Adapter } from "../src/offscreen/adapters/types";
import { toolImagesAsUser } from "../src/offscreen/tools/openai";
import { promptedMessages } from "../src/offscreen/tools/prompted";
import { toolTurn } from "../src/offscreen/tool-turn";
import { MAX_IMAGES_PER_MESSAGE, parsePageRequest, type ChatMessage } from "../src/shared/protocol";
import { BUILTIN_PROVIDERS } from "../src/shared/providers";
import { autoOrder, cropRect, isSameOrigin, scaleTo, shownSrc, suggestMethod } from "../src/ui/tools/page-image";
import { parseImageDataUrl, splitToolImages } from "../src/ui/tools/tool-images";
import { streamOf } from "./streams";

const IMG = { mimeType: "image/png", data: "iVBORw0KGgo=" } as const;
const URL_IMG = `data:image/png;base64,${IMG.data}`;
const call = { id: "c1", name: "get_page_image", arguments: {} };

describe("splitToolImages", () => {
  it("replaces data URLs with placeholders and returns the images", () => {
    const r = splitToolImages({ ok: true, image: URL_IMG, nested: { images: [URL_IMG] } });
    expect(r.images).toEqual([IMG, IMG]);
    expect(r.text).not.toContain("base64");
    expect(JSON.parse(r.text)).toEqual({ ok: true, image: "[image 1 (image/png) attached to this tool result]", nested: { images: ["[image 2 (image/png) attached to this tool result]"] } });
  });

  it("handles plain strings and values without images", () => {
    expect(splitToolImages(URL_IMG).images).toHaveLength(1);
    expect(splitToolImages({ a: 1 })).toEqual({ text: '{"a":1}', images: [] });
    expect(splitToolImages("hello")).toEqual({ text: "hello", images: [] });
  });

  it("caps images per result and leaves unsupported types out", () => {
    const many = Array.from({ length: MAX_IMAGES_PER_MESSAGE + 2 }, () => URL_IMG);
    const r = splitToolImages(many);
    expect(r.images).toHaveLength(MAX_IMAGES_PER_MESSAGE);
    expect(r.text).toContain("not attached");
    expect(parseImageDataUrl(`data:image/svg+xml;base64,${IMG.data}`)).toBeNull();
    expect(splitToolImages(`data:image/svg+xml;base64,${"A".repeat(300)}`).images).toEqual([]);
  });
});

describe("page-image helpers", () => {
  const page = "https://site.test";
  it("orders methods by what is likely to work", () => {
    expect(autoOrder({ kind: "img", src: "https://site.test/a.png" }, page)).toEqual(["dom", "fetch", "screenshot"]);
    expect(autoOrder({ kind: "img", src: "https://cdn.test/a.png" }, page)).toEqual(["fetch", "dom", "screenshot"]);
    expect(autoOrder({ kind: "img", src: "https://cdn.test/a.png", cors: true }, page)[0]).toBe("dom");
    expect(autoOrder({ kind: "img", src: "blob:https://site.test/x" }, page)[0]).toBe("dom");
    expect(autoOrder({ kind: "canvas" }, page)).toEqual(["dom", "screenshot"]);
    expect(autoOrder({ kind: "svg" }, page)).toEqual(["screenshot"]);
    expect(autoOrder({ kind: "background", src: "https://cdn.test/b.jpg" }, page)).toEqual(["fetch", "screenshot"]);
    expect(autoOrder({ kind: "video", src: "https://cdn.test/v.mp4" }, page)[0]).toBe("screenshot");
    expect(autoOrder({ kind: "url", src: "https://cdn.test/a.png" }, page)).toEqual(["fetch"]);
    expect(autoOrder({ kind: "viewport" }, page)).toEqual(["screenshot"]);
    expect(suggestMethod({ kind: "element" }, page)).toBe("screenshot");
    expect(isSameOrigin("data:image/png;base64,AA", page)).toBe(true);
    expect(isSameOrigin("not a url", page)).toBe(false);
  });

  it("scales without upscaling and crops to the capture", () => {
    expect(scaleTo(4000, 2000, 1024)).toEqual({ width: 1024, height: 512 });
    expect(scaleTo(100, 50, 1024)).toEqual({ width: 100, height: 50 });
    expect(cropRect({ x: 10, y: 20, width: 100, height: 50 }, 2, { width: 1000, height: 800 })).toEqual({ x: 20, y: 40, width: 200, height: 100 });
    expect(cropRect({ x: -50, y: 700, width: 100, height: 200 }, 1, { width: 1000, height: 800 })).toEqual({ x: 0, y: 700, width: 50, height: 100 });
    expect(cropRect({ x: 0, y: 900, width: 10, height: 10 }, 1, { width: 1000, height: 800 })).toBeNull();
    expect(shownSrc(URL_IMG)).toMatch(/^data:image\/png;base64,… \(inline/);
  });
});

describe("tool-result images on the wire", () => {
  const req = { kind: "tool-result", id: "r1", target: "p1", callId: "c1", result: "ok", isError: false, images: [IMG] };
  it("are accepted from extension pages only", () => {
    expect(parsePageRequest(req, { ui: true })).toEqual(req);
    expect(parsePageRequest(req)).toBeNull();
    expect(parsePageRequest({ ...req, images: [{ mimeType: "image/svg+xml", data: "AA==" }] }, { ui: true })).toBeNull();
    const { images: _i, ...plain } = req;
    expect(parsePageRequest(plain)).toEqual(plain);
  });

  it("toolTurn keeps images for vision backends and notes them otherwise", () => {
    expect(toolTurn(call, { text: "r", images: [IMG] }, true)).toEqual({ role: "tool", toolCallId: "c1", name: "get_page_image", content: "r", images: [IMG] });
    const t = toolTurn(call, { text: "r", images: [IMG] }, false);
    expect(t.images).toBeUndefined();
    expect(t.content).toMatch(/not shown: this model doesn't take images/);
    expect(toolTurn(call, { text: "r" }, false)).toEqual({ role: "tool", toolCallId: "c1", name: "get_page_image", content: "r" });
  });
});

describe("adapters send tool-result images", () => {
  const history: ChatMessage[] = [
    { role: "user", content: "look" },
    { role: "assistant", content: "", toolCalls: [call, { ...call, id: "c2" }] },
    { role: "tool", toolCallId: "c1", name: "get_page_image", content: "first", images: [IMG] },
    { role: "tool", toolCallId: "c2", name: "get_page_image", content: "second" },
  ];
  async function body(adapter: Adapter, id: string, done: string) {
    let sent = "";
    const f = (async (_url: string, init: RequestInit) => {
      sent = init.body as string;
      return new Response(streamOf(done));
    }) as unknown as typeof fetch;
    const gen = adapter({ provider: BUILTIN_PROVIDERS.find((p) => p.id === id)!, model: "m", apiKey: "K" }, history, { temperature: 0.5, topK: 3 }, new AbortController().signal, f);
    for (let s = await gen.next(); !s.done; s = await gen.next());
    return JSON.parse(sent);
  }

  it("anthropic: image blocks inside tool_result", async () => {
    const b = await body(anthropicAdapter, "anthropic", 'data: {"type":"message_stop"}\n\n');
    expect(b.messages.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "first" }, { type: "image", source: { type: "base64", media_type: "image/png", data: IMG.data } }] },
        { type: "tool_result", tool_use_id: "c2", content: "second" },
      ],
    });
  });

  it("openai-compatible: a user message with the images after the tool messages", async () => {
    const b = await body(openAICompatAdapter, "openai", "data: [DONE]\n\n");
    const tail = b.messages.slice(-3);
    expect(tail.map((m: { role: string }) => m.role)).toEqual(["tool", "tool", "user"]);
    expect(tail[0].content).toBe("first");
    expect(tail[2].content[1]).toEqual({ type: "image_url", image_url: { url: URL_IMG } });
  });

  it("gemini: inline data after every functionResponse of the round", async () => {
    const b = await body(geminiAdapter, "gemini", "");
    const parts = b.contents.at(-1).parts;
    expect(parts.map((p: object) => Object.keys(p)[0])).toEqual(["functionResponse", "functionResponse", "inlineData"]);
  });

  it("toolImagesAsUser and promptedMessages", () => {
    const moved = toolImagesAsUser(history);
    expect(moved.filter((m) => m.role === "tool").every((m) => !m.images)).toBe(true);
    expect(moved.at(-1)).toMatchObject({ role: "user", images: [IMG] });
    const prompted = promptedMessages(history);
    expect(prompted.at(-1)).toMatchObject({ role: "user", images: [IMG] });
    expect(prompted.at(-1)!.content).toContain("second");
  });
});
