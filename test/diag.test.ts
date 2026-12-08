import { describe, expect, it } from "vitest";
import { DiagLog, timeline } from "../src/shared/diag";

describe("DiagLog", () => {
  it("logs the first stream message of each kind and tallies the rest at the end", () => {
    const d = new DiagLog("host");
    d.add("got prompt", "r1");
    for (let i = 0; i < 5; i++) d.message("sent", "r1", "chunk");
    d.message("sent", "r1", "tool-call", "workflow_get");
    d.end("sent done", "r1");
    const evs = d.dump().events.map((e) => [e.ev, e.info]);
    expect(evs).toEqual([
      ["got prompt", undefined],
      ["sent first chunk", undefined],
      ["sent tool-call", "workflow_get"],
      ["sent done", "chunk×5"],
    ]);
  });

  it("stays bounded and clips long info", () => {
    const d = new DiagLog("page");
    for (let i = 0; i < 1000; i++) d.add("x", String(i), "y".repeat(500));
    const { events } = d.dump();
    expect(events.length).toBe(600);
    expect(events[0].rid).toBe("400");
    expect(events[0].info!.length).toBe(240);
  });

  it("merges contexts into one timeline in time order", () => {
    const a = { where: "page", boot: 0, events: [{ t: 2, ev: "b" }] };
    const b = { where: "worker", boot: 0, events: [{ t: 1, ev: "a", rid: "c1.x" }] };
    expect(timeline([a, b]).split("\n").map((l) => l.slice(13))).toEqual(["worker  a [c1.x]", "page    b"]);
  });
});
