// Cloud backend: same Backend contract as local engines, using the user's own API key.

import type { BackendSpec } from "../shared/host-protocol";
import { UNLISTED_CONTEXT, findCloudModel, takesCloudImages, type CloudModel } from "../shared/cloud-models";
import { MODALITIES, estimateMessageTokens, type ChatMessage, type Modality, type ModelParams } from "../shared/protocol";
import type { AdapterKind } from "../shared/providers";
import { anthropicAdapter } from "./adapters/anthropic";
import { geminiAdapter } from "./adapters/gemini";
import { openAICompatAdapter } from "./adapters/openai-compat";
import type { Adapter } from "./adapters/types";
import type { Backend, GenerateOptions, GenerateResult } from "./backend";
import { tracedAdapter } from "./trace";

const ADAPTERS: Record<AdapterKind, Adapter> = {
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
  "openai-compat": openAICompatAdapter,
};

export class CloudBackend implements Backend {
  readonly kind = "cloud" as const;
  readonly id: string;
  private info?: CloudModel;

  constructor(private spec: Extract<BackendSpec, { kind: "cloud" }>) {
    this.id = spec.provider.id;
    this.info = findCloudModel(spec.provider.id, spec.model) ?? spec.info;
  }

  describe() {
    return { name: this.spec.model, backend: this.spec.provider.name };
  }

  async availability() {
    return "available" as const;
  }

  async prepare() {}

  contextWindow() {
    return this.info?.contextWindow ?? UNLISTED_CONTEXT;
  }

  maxInput() {
    return this.info?.maxInput;
  }

  maxOutput() {
    return this.info?.maxOutput;
  }

  acceptsImages() {
    return this.info ? takesCloudImages(this.info) : true;
  }

  inputs(): Modality[] {
    if (!this.info) return ["text", "image"];
    return MODALITIES.filter((m) => m === "text" || (this.info!.input as string[]).includes(m));
  }

  toolMode() {
    return this.info?.tools ?? "native";
  }

  params(): ModelParams {
    return { defaultTopK: 40, maxTopK: 128, defaultTemperature: 0.5, maxTemperature: 2 };
  }

  async countTokens(messages: ChatMessage[]) {
    return estimateMessageTokens(messages);
  }

  generate(messages: ChatMessage[], opts: GenerateOptions, signal: AbortSignal): AsyncGenerator<string, GenerateResult> {
    const { provider, model, apiKey } = this.spec;
    return tracedAdapter(ADAPTERS[provider.adapter], provider.id)({ provider, model, apiKey }, messages, opts, signal, watchedFetch(opts));
  }
}

/**
 * fetch that reports each stage of the provider call (opts.onWire) and every chunk of the body
 * (opts.onActivity), so a stalled call shows where it stopped and a stream that is only
 * thinking or sending keep-alives is not mistaken for a stalled one.
 */
export function watchedFetch(opts: GenerateOptions, fetchImpl: typeof fetch = fetch): typeof fetch {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    const t0 = Date.now();
    opts.onWire?.("request sent");
    let res: Response;
    try {
      res = await fetchImpl(url, init);
    } catch (e) {
      opts.onWire?.("request failed", `${Date.now() - t0} ms · ${(e as Error)?.name ?? "Error"}`);
      throw e;
    }
    opts.onWire?.(`response ${res.status}`, `${Date.now() - t0} ms`);
    if (!res.ok || !res.body) return res;
    let bytes = 0;
    let chunks = 0;
    const body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          if (chunks++ === 0) opts.onWire?.("first bytes", `${Date.now() - t0} ms`);
          bytes += chunk.byteLength;
          opts.onActivity?.();
          ctl.enqueue(chunk);
        },
        flush() {
          opts.onWire?.("stream ended", `${Date.now() - t0} ms · ${chunks} chunks · ${bytes} bytes`);
        },
      }),
    );
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
}
