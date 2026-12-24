// An agent CLI as a plain model: the conversation goes to the native helper through the worker
// (background/agent-link.ts), and its text comes back. The agent's own tools are off; the
// extension's tools work through the prompt (tools/prompted.ts).

import { AGENT_CONTEXT } from "../shared/agents";
import { agentMessages, type FromHelper, type ToHelper } from "../shared/agent-protocol";
import { abortError, LLMError, type LLMErrorName } from "../shared/errors";
import type { BackendSpec } from "../shared/host-protocol";
import { estimateMessageTokens, estimateTokens, randomId, type ChatMessage, type Modality } from "../shared/protocol";
import { DEFAULT_PARAMS, type Backend, type GenerateOptions, type GenerateResult } from "./backend";
import { PLAIN_TEXT_CALLS } from "./tools/prompted";

/** Requests to the helper from this document; the host connects it to the worker's port. */
export class AgentCalls {
  private waiting = new Map<string, (m: FromHelper) => void>();
  constructor(private post: (m: ToHelper) => boolean) {}

  start(m: Extract<ToHelper, { type: "generate" }>, on: (m: FromHelper) => void) {
    this.waiting.set(m.id, on);
    if (!this.post(m)) this.receive({ type: "error", id: m.id, name: "OperationError", message: "The extension's worker is restarting. Send again to retry." });
  }

  stop(id: string) {
    if (this.waiting.delete(id)) this.post({ type: "abort", id: randomId(), target: id });
  }

  receive(m: FromHelper) {
    const on = this.waiting.get(m.id);
    if (m.type === "done" || m.type === "error") this.waiting.delete(m.id);
    on?.(m);
  }

  /** The worker went away, and the helper with it. */
  failAll() {
    for (const id of [...this.waiting.keys()]) this.receive({ type: "error", id, name: "OperationError", message: "The connection to the helper was lost. Send again to retry." });
  }
}

const NAMES: LLMErrorName[] = ["AbortError", "QuotaExceededError", "NetworkError", "NotAllowedError", "NotSupportedError", "InvalidStateError", "OperationError", "DataError"];

export class AgentBackend implements Backend {
  readonly kind = "agent" as const;
  readonly id: string;

  constructor(private spec: Extract<BackendSpec, { kind: "agent" }>, private calls: AgentCalls) {
    this.id = spec.agent;
  }

  describe() {
    return { name: this.spec.model ?? "default model", backend: this.spec.name };
  }

  async availability() {
    return "available" as const;
  }

  async prepare() {}

  contextWindow() {
    return this.spec.context ?? AGENT_CONTEXT;
  }

  acceptsImages() {
    return true;
  }

  inputs(): Modality[] {
    return ["text", "image"];
  }

  /** ACP has no sampling settings: temperature and topK are ignored, and the chat says so. */
  params() {
    return DEFAULT_PARAMS;
  }

  async countTokens(messages: ChatMessage[]) {
    return estimateMessageTokens(messages);
  }

  toolMode() {
    return "prompted" as const;
  }

  toolReminder() {
    return PLAIN_TEXT_CALLS;
  }

  async *generate(messages: ChatMessage[], opts: GenerateOptions, signal: AbortSignal): AsyncGenerator<string, GenerateResult> {
    if (signal.aborted) throw abortError();
    const id = randomId();
    const request = { type: "generate" as const, id, agent: this.spec.agent, ...(this.spec.model ? { model: this.spec.model } : {}), messages: agentMessages(messages) };
    const queue: FromHelper[] = [];
    let wake = () => {};
    const push = (m: FromHelper) => {
      queue.push(m);
      wake();
    };
    const onAbort = () => {
      this.calls.stop(id);
      push({ type: "error", id, name: "AbortError", message: "The operation was aborted" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let out = "";
    let thought = "";
    let first = true;
    try {
      opts.onWire?.("request sent");
      this.calls.start(request, push);
      for (;;) {
        while (!queue.length) await new Promise<void>((r) => (wake = r));
        const m = signal.aborted ? queue.pop()! : queue.shift()!;
        if (m.type === "error") throw new LLMError(NAMES.find((n) => n === m.name) ?? "OperationError", m.message);
        if (first) opts.onWire?.("first bytes");
        first = false;
        opts.onActivity?.();
        if (m.type === "thought") {
          thought += m.text;
          opts.onReasoning?.(m.text);
        } else if (m.type === "text") {
          out += m.text;
          yield m.text;
        } else if (m.type === "done") break;
      }
      opts.onTrace?.({ engine: this.spec.name, request: { agent: request.agent, model: request.model, messages: request.messages }, response: { text: out, ...(thought ? { reasoning: thought } : {}) } });
      // ACP reports context used, not billed tokens: estimated, as elsewhere without a count.
      return { inputTokens: estimateMessageTokens(messages), outputTokens: estimateTokens(out + thought) };
    } finally {
      signal.removeEventListener("abort", onAbort);
      // Left early (an abort, or the consumer stopped): the agent stops too.
      this.calls.stop(id);
    }
  }
}
