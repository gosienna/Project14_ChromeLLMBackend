// First-run setup (ui/welcome.html): which local model to suggest for this device. Pure.
//
// The suggestion is deliberately small: a first download should finish in minutes and run on the
// machine without tuning. Bigger models stay one click away in Settings.

import { CATALOG, autoSelectEngine, type CatalogModel, type DeviceCaps, type EngineId } from "./catalog";

export interface Recommendation {
  model: CatalogModel;
  engine: EngineId;
  /** One line for the welcome page: why this model. */
  why: string;
}

/**
 * Tiers from largest to smallest; the first one the device meets wins. `navigator.deviceMemory`
 * tops out at 8, so the top tier also asks for a WebGPU buffer limit of 2 GB or more, a sign of a big GPU.
 */
const TIERS: Array<{ id: string; fits: (caps: DeviceCaps, memoryGB: number) => boolean; why: string }> = [
  { id: "qwen3.5-4b", fits: (c, mem) => c.webgpu && mem >= 8 && c.maxBufferMB >= 2048, why: "Your device has WebGPU and plenty of memory: a capable model that still downloads in a few minutes." },
  { id: "qwen3.5-2b", fits: (c, mem) => c.webgpu && mem >= 4, why: "Your device has WebGPU: a good balance of quality and download size." },
  { id: "qwen2.5-0.5b-instruct", fits: () => true, why: "A small model that runs on any computer, even without WebGPU." },
];

/**
 * The model to suggest. `memoryGB` is `navigator.deviceMemory` (Chrome rounds it and caps it at
 * 8; undefined when unknown, read as 8 with WebGPU and 4 without).
 */
export function recommendModel(caps: DeviceCaps, memoryGB: number | undefined, catalog: CatalogModel[] = CATALOG): Recommendation {
  const mem = memoryGB ?? (caps.webgpu ? 8 : 4);
  for (const t of TIERS) {
    if (!t.fits(caps, mem)) continue;
    const model = catalog.find((m) => m.id === t.id);
    const engine = model && autoSelectEngine(model, caps);
    if (model && engine) return { model, engine, why: t.why };
  }
  // Last resort: the smallest model any engine here can run.
  const fallback = [...catalog]
    .filter((m) => m.sizeMB > 0)
    .sort((a, b) => a.sizeMB - b.sizeMB)
    .map((m) => ({ model: m, engine: autoSelectEngine(m, caps) }))
    .find((x) => x.engine);
  if (!fallback) throw new Error("No local model can run on this device");
  return { model: fallback.model, engine: fallback.engine!, why: "The smallest model this device can run." };
}

/** A download size for people: "470 MB", "2.2 GB". */
export const fmtDownload = (mb: number): string => (mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
