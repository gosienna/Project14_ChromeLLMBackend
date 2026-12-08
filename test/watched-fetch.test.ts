import { describe, expect, it } from "vitest";
import { watchedFetch } from "../src/offscreen/cloud-backend";

describe("watchedFetch", () => {
  it("reports the stages of a provider call and every chunk as activity", async () => {
    const stages: string[] = [];
    let activity = 0;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("data: {}\n\n"));
        c.enqueue(new TextEncoder().encode("data: {}\n\n"));
        c.close();
      },
    });
    const f = watchedFetch(
      { temperature: 0, topK: 1, onWire: (s) => stages.push(s), onActivity: () => activity++ },
      (async () => new Response(body, { status: 200 })) as typeof fetch,
    );
    const res = await f("https://example.test", { method: "POST" });
    expect(await res.text()).toBe("data: {}\n\ndata: {}\n\n");
    expect(stages).toEqual(["request sent", "response 200", "first bytes", "stream ended"]);
    expect(activity).toBe(2);
  });

  it("reports a request that fails before any response", async () => {
    const stages: string[] = [];
    const f = watchedFetch({ temperature: 0, topK: 1, onWire: (s) => stages.push(s) }, (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch);
    await expect(f("https://example.test")).rejects.toThrow("Failed to fetch");
    expect(stages).toEqual(["request sent", "request failed"]);
  });
});
