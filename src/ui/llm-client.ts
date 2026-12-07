// The extension UI's client for the router's `llm-playground` port, shared by the playground and
// the workflow canvas. Each request names its backend; keys never reach these pages.

import { findModel } from "../shared/catalog";
import { findCloudModel } from "../shared/cloud-models";
import { randomId, type DistributiveOmit, type ModelInfo, type PageRequest, type PageResponse, type PlaygroundEnvelope } from "../shared/protocol";
import { allProviders, getSettings } from "../shared/settings";
import type { TraceEntry } from "./playground/raw";


export interface Handlers {
  onChunk?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onProgress?: (loaded: number) => void;
  onTrace?: (t: TraceEntry) => void;
  onToolCall?: (call: Extract<PageResponse, { kind: "tool-call" }>) => void;
  /** A tool call's arguments while the model is still writing them. */
  onToolInput?: (input: Extract<PageResponse, { kind: "tool-input" }>) => void;
  /** Tokens the conversation takes right now, while a prompt runs. */
  onUsage?: (inputUsage: number) => void;
}

interface Pending extends Handlers {
  resolve: (value: unknown) => void;
  reject: (e: Error) => void;
}

export type Request = DistributiveOmit<PageRequest, "id">;

export class LlmClient {
  /** The backend used when a request doesn't name one. */
  backend = "local";
  /** Called when the port drops (extension restart): sessions are gone. */
  onDisconnect?: () => void;
  private port: chrome.runtime.Port | null = null;
  private pending = new Map<string, Pending>();

  private connect(): chrome.runtime.Port {
    if (this.port) return this.port;
    const p = chrome.runtime.connect({ name: "llm-playground" });
    p.onMessage.addListener((res: PageResponse) => {
      const w = this.pending.get(res.id);
      if (!w) return;
      switch (res.kind) {
        case "chunk":
          return w.onChunk?.(res.text);
        case "reasoning":
          return w.onReasoning?.(res.text);
        case "trace":
          return w.onTrace?.({ round: res.round, trace: res.trace });
        case "tool-call":
          return w.onToolCall?.(res);
        case "tool-input":
          return w.onToolInput?.(res);
        case "usage":
          return w.onUsage?.(res.inputUsage);
        case "progress":
          return w.onProgress?.(res.loaded);
        case "result":
          this.pending.delete(res.id);
          return w.resolve(res.value);
        case "done":
          this.pending.delete(res.id);
          return w.resolve(res.inputUsage);
        case "error":
          this.pending.delete(res.id);
          return w.reject(Object.assign(new Error(res.message), { name: res.name }));
      }
    });
    p.onDisconnect.addListener(() => {
      if (this.port === p) this.dropPort();
    });
    return (this.port = p);
  }

  /** The port is gone: pending requests fail, sessions are forgotten, the next request connects afresh. */
  private dropPort() {
    // The router releases this port's sessions when it goes away.
    this.port = null;
    for (const w of this.pending.values()) w.reject(Object.assign(new Error("The extension restarted; the conversation was reset"), { name: "OperationError" }));
    this.pending.clear();
    this.onDisconnect?.();
  }

  /** Close a port that went silent (a stopped service worker doesn't always disconnect it) and start over. */
  reconnect() {
    const p = this.port;
    if (!p) return;
    this.dropPort();
    try {
      p.disconnect();
    } catch {
      /* already dead */
    }
  }

  request<T>(req: Request, handlers: Handlers = {}, backend = this.backend): { id: string; promise: Promise<T> } {
    const id = randomId();
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, ...handlers });
      const env: PlaygroundEnvelope = { backend, req: { ...req, id } as PageRequest };
      this.connect().postMessage(env);
    });
    return { id, promise };
  }

  /** Fire and forget (destroy, abort, tool-result). */
  send(req: Request, backend = this.backend) {
    this.connect().postMessage({ backend, req: { ...req, id: randomId() } as PageRequest } satisfies PlaygroundEnvelope);
  }

  /** The router drops replies to aborted requests, so settle the request here. */
  abort(target: string) {
    this.send({ kind: "abort", target });
    this.pending.get(target)?.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    this.pending.delete(target);
  }

  isPending(id: string) {
    return this.pending.has(id);
  }
}

/** Every backend the extension UI can use, as [id, label]: downloaded local models, then enabled providers. */
export async function backendOptions(client: LlmClient): Promise<Array<[string, string]>> {
  const settings = await getSettings();
  // Every downloaded local model ("local:<catalog id>"); the configured one is first.
  const local = await client.request<ModelInfo[]>({ kind: "models" }).promise.catch(() => [] as ModelInfo[]);
  const options: Array<[string, string]> = local.map((m) => [m.id, `Local · ${m.name}`]);
  if (!local.some((m) => m.id === `local:${settings.local.modelId}`)) {
    // Not downloaded yet: "local" runs the configured model, which downloads on first message.
    const model = findModel(settings.local.modelId);
    options.unshift(["local", `Local · ${model?.name ?? settings.local.modelId}`]);
  }
  for (const p of allProviders(settings)) {
    const cfg = settings.providers[p.id];
    const id = cfg?.model || p.defaultModel;
    if (cfg?.enabled) options.push([p.id, `${p.name} · ${findCloudModel(p.id, id)?.name ?? id}`]);
  }
  return options;
}
