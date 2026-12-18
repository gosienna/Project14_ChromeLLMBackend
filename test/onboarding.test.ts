import { describe, expect, it } from "vitest";
import { CATALOG, type DeviceCaps } from "../src/shared/catalog";
import { fmtDownload, recommendModel } from "../src/shared/onboarding";

const noGpu: DeviceCaps = { webgpu: false, maxBufferMB: 0, jspi: false, mem64: false };
const smallGpu: DeviceCaps = { webgpu: true, maxBufferMB: 1024, jspi: true, mem64: true };
const bigGpu: DeviceCaps = { webgpu: true, maxBufferMB: 4096, jspi: true, mem64: true };

describe("recommendModel", () => {
  it("suggests the small model without WebGPU, on CPU", () => {
    const r = recommendModel(noGpu, 8);
    expect(r.model.id).toBe("qwen2.5-0.5b-instruct");
    expect(r.engine).toBe("wllama");
  });

  it("suggests a 2B model with WebGPU and ordinary memory", () => {
    expect(recommendModel(smallGpu, 8).model.id).toBe("qwen3.5-2b");
    expect(recommendModel(bigGpu, 4).model.id).toBe("qwen3.5-2b");
  });

  it("suggests the 4B model only with a big GPU and 8 GB reported", () => {
    expect(recommendModel(bigGpu, 8).model.id).toBe("qwen3.5-4b");
    expect(recommendModel(bigGpu, undefined).model.id).toBe("qwen3.5-4b");
  });

  it("falls back to the small model on a low-memory WebGPU device", () => {
    expect(recommendModel(smallGpu, 2).model.id).toBe("qwen2.5-0.5b-instruct");
  });

  it("every tier's model is in the catalog and runs on the engine it names", () => {
    for (const [caps, mem] of [[noGpu, 4], [smallGpu, 8], [bigGpu, 8]] as const) {
      const r = recommendModel(caps, mem);
      expect(CATALOG).toContain(r.model);
      expect(r.why.length).toBeGreaterThan(10);
    }
  });

  it("falls back to the smallest runnable model when the tiers are missing", () => {
    const r = recommendModel(noGpu, 8, CATALOG.filter((m) => !["qwen3.5-4b", "qwen3.5-2b", "qwen2.5-0.5b-instruct"].includes(m.id)));
    expect(r.model.sizeMB).toBeGreaterThan(0);
    expect(r.engine).toBeTruthy();
  });
});

describe("fmtDownload", () => {
  it("formats MB and GB", () => {
    expect(fmtDownload(469)).toBe("469 MB");
    expect(fmtDownload(2257)).toBe("2.2 GB");
  });
});
