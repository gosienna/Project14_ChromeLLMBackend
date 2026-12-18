// Optional NanoBackend: Chrome's built-in model (Gemini Nano), when the browser exposes the
// Prompt API to extension pages. Lets users route sites to the native model via this extension.

import { abortError } from "../../shared/errors";
import { estimateMessageTokens, type ChatMessage, type Usage } from "../../shared/protocol";
import type { GenerateOptions } from "../backend";
import type { LocalEngine } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const native = () => (globalThis as any).LanguageModel;

export function nanoSupported(): boolean {
  return typeof native()?.create === "function";
}

function toBlob(img: { mimeType: string; data: string }): Blob {
  const bin = atob(img.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: img.mimeType });
}

const multimodal = (m: ChatMessage) => !!(m.images?.length || m.files?.some((f) => f.mimeType === "audio/wav"));

/** Prompt API multimodal message: content becomes a list of typed parts when images or audio are attached. */
function toNative(m: ChatMessage) {
  if (!multimodal(m)) return { role: m.role, content: m.content };
  return {
    role: m.role,
    content: [
      ...(m.images ?? []).map((i) => ({ type: "image", value: toBlob(i) })),
      ...(m.files ?? []).filter((f) => f.mimeType === "audio/wav").map((f) => ({ type: "audio", value: toBlob(f) })),
      ...(m.content ? [{ type: "text", value: m.content }] : []),
    ],
  };
}

/** The Prompt API wants every non-text input type the session will see declared up front. */
function expectedInputs(messages: ChatMessage[]) {
  const image = messages.some((m) => m.images?.length);
  const audio = messages.some((m) => m.files?.some((f) => f.mimeType === "audio/wav"));
  if (!image && !audio) return {};
  return { expectedInputs: [{ type: "text" }, ...(image ? [{ type: "image" }] : []), ...(audio ? [{ type: "audio" }] : [])] };
}

export class NanoEngine implements LocalEngine {
  readonly id = "nano" as const;

  async load(_m: unknown, _c: unknown, onProgress: (f: number) => void) {
    if (!nanoSupported()) throw new Error("Chrome's built-in model is not available");
    const s = await native().create({
      monitor(m: EventTarget) {
        m.addEventListener("downloadprogress", (e) => onProgress((e as ProgressEvent).loaded));
      },
    });
    s.destroy();
    onProgress(1);
  }

  async unload() {}

  async countTokens(messages: ChatMessage[]) {
    // Tool calls count too: in the workflow chat their arguments hold whole scripts and apps.
    return estimateMessageTokens(messages);
  }

  async *generate(messages: ChatMessage[], opts: GenerateOptions, signal: AbortSignal): AsyncGenerator<string, Usage> {
    const initialPrompts = messages.slice(0, -1).map(toNative);
    const last = messages[messages.length - 1];
    opts.onTrace?.({
      engine: this.id,
      request: {
        create: { initialPrompts, temperature: opts.temperature, topK: opts.topK, ...expectedInputs(messages) },
        promptStreaming: multimodal(last) ? [toNative(last)] : last.content,
      },
    });
    const session = await native().create({
      initialPrompts,
      temperature: opts.temperature,
      topK: opts.topK,
      signal,
      ...expectedInputs(messages),
    });
    let out = "";
    try {
      for await (const chunk of session.promptStreaming(multimodal(last) ? [toNative(last)] : last.content, { signal })) {
        out += chunk;
        yield chunk as string;
      }
    } catch (e) {
      if (signal.aborted) throw abortError();
      throw e;
    } finally {
      session.destroy();
    }
    return { inputTokens: await this.countTokens(messages), outputTokens: Math.ceil(out.length / 4) };
  }

  async deleteCache() {}
}
