// The page's side of the "agent-chat" port: opens an agent's chat through the worker and the native
// helper, sends the user's turns, and answers the agent's tool calls.

import { parseFromHelper, type AgentTool, type FromHelper, type ToHelper } from "../../shared/agent-protocol";
import type { AgentModel } from "../../shared/agents";
import { randomId, type ImageInput } from "../../shared/protocol";

export interface ToolAnswer {
  text: string;
  isError: boolean;
}

export interface ChatEvents {
  text(t: string): void;
  thought(t: string): void;
  /** The agent calls one of our tools; the answer goes back to it. */
  tool(name: string, args: Record<string, unknown>): Promise<ToolAnswer>;
}

/** What a tool may answer at most; more would fill the agent's context. */
const MAX_RESULT = 200_000;

const failure = (m: { name: string; message: string }) => Object.assign(new Error(m.message), { name: m.name });

/** One chat with one agent. After it ended, open a new one. */
export class AgentChatLink {
  private port: chrome.runtime.Port;
  private id = randomId();
  private waiting = new Map<string, { on(m: FromHelper): void; fail(e: Error): void }>();
  private calls = new Map<string, { name: string; args: string }>();
  private events: ChatEvents | null = null;
  ended: string | null = null;

  constructor() {
    this.port = chrome.runtime.connect({ name: "agent-chat" });
    this.port.onMessage.addListener((raw: unknown) => {
      const m = parseFromHelper(raw);
      if (m) this.receive(m);
    });
    this.port.onDisconnect.addListener(() => this.end("The connection to the agent was lost"));
  }

  private receive(m: FromHelper) {
    if (m.id === this.id) {
      if (m.type === "tool-call") return this.called(m);
      if (m.type === "chat-ended") return this.end(m.message);
    }
    this.waiting.get(m.id)?.on(m);
  }

  private called(m: Extract<FromHelper, { type: "tool-call" }>) {
    const c = this.calls.get(m.call) ?? { name: m.name, args: "" };
    c.args += m.args;
    this.calls.set(m.call, c);
    if (!m.last) return;
    this.calls.delete(m.call);
    const answer = (a: ToolAnswer) => this.post({
      type: "tool-result", id: randomId(), chat: this.id, call: m.call, isError: a.isError,
      text: a.text.length > MAX_RESULT ? `${a.text.slice(0, MAX_RESULT)}\n[cut: ${a.text.length} characters in all]` : a.text,
    });
    if (!this.events) return answer({ text: "No turn is running", isError: true });
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(c.args) as Record<string, unknown>;
    } catch {
      return answer({ text: "The arguments weren't valid JSON", isError: true });
    }
    this.events.tool(c.name, args).catch((e: Error): ToolAnswer => ({ text: e.message, isError: true })).then(answer);
  }

  private post(m: ToHelper) {
    if (this.ended === null) this.port.postMessage(m);
  }

  private end(why: string) {
    if (this.ended !== null) return;
    this.ended = why;
    // The turn's own error, if there is one, says more: it may arrive just after the end.
    setTimeout(() => {
      for (const w of [...this.waiting.values()]) w.fail(failure({ name: "OperationError", message: why }));
      this.port.disconnect();
    }, 300);
  }

  private request<T>(m: ToHelper & { id: string }, on: (r: FromHelper) => T | undefined): Promise<T> {
    if (this.ended !== null) return Promise.reject(failure({ name: "InvalidStateError", message: this.ended }));
    return new Promise((resolve, reject) => {
      const done = () => this.waiting.delete(m.id);
      this.waiting.set(m.id, {
        on: (r) => {
          if (r.type === "error") return done(), reject(failure(r));
          const v = on(r);
          if (v !== undefined) done(), resolve(v);
        },
        fail: (e) => (done(), reject(e)),
      });
      this.post(m);
    });
  }

  open(o: { agent: string; model?: string; system: string; tools: AgentTool[] }): Promise<{ models: AgentModel[]; model?: string }> {
    return this.request({ type: "chat-open", id: this.id, ...o }, (r) => (r.type === "chat-opened" ? { models: r.models, ...(r.model ? { model: r.model } : {}) } : undefined));
  }

  /** One turn; resolves when the agent has finished it. `stop` ends it. */
  prompt(text: string, images: ImageInput[], events: ChatEvents): { done: Promise<void>; stop(): void } {
    const id = randomId();
    this.events = events;
    const done = this.request({ type: "chat-prompt", id, chat: this.id, text, ...(images.length ? { images } : {}) }, (r) => {
      if (r.type === "text") events.text(r.text);
      else if (r.type === "thought") events.thought(r.text);
      return r.type === "done" ? true : undefined;
    }).then(() => {}).finally(() => {
      if (this.events === events) this.events = null;
    });
    return { done, stop: () => this.post({ type: "abort", id: randomId(), target: id }) };
  }

  close() {
    this.post({ type: "chat-close", id: randomId(), chat: this.id });
    this.end("The chat was closed");
  }
}
