// The worker's connection to the native helper that runs agent CLIs (packages/agent-helper).
// Offscreen documents have no connectNative, so requests from the host pass through here. Opened
// on the first request, and again after the helper ends; an open connection keeps the worker up.

import { AGENT_HOST, AGENT_PROTOCOL, parseFromHelper, type FromHelper, type ToHelper } from "../shared/agent-protocol";
import { randomId } from "../shared/protocol";

type Port = Pick<chrome.runtime.Port, "postMessage" | "disconnect" | "onMessage" | "onDisconnect">;

export interface AgentLinkDeps {
  /** Opens the native connection; throws when the permission is missing. */
  connect(): Port;
  /** Chrome's reason for a closed connection. */
  lastError(): string | undefined;
}

export const chromeDeps: AgentLinkDeps = {
  connect() {
    // Undefined until the optional permission is granted (a worker already running may need a restart).
    if (!chrome.runtime.connectNative) throw new Error("Chrome hasn't given the extension access to the helper yet. Reload the extension and try again.");
    return chrome.runtime.connectNative(AGENT_HOST);
  },
  lastError: () => chrome.runtime.lastError?.message,
};

/** Chrome's errors in words that say what to do. */
export function linkError(raw: string | undefined): string {
  if (raw && /not found/i.test(raw)) return "The helper isn't installed on this computer";
  if (raw && /forbidden/i.test(raw)) return "The helper doesn't allow this extension: run its install command again with this extension's id";
  return `The helper stopped${raw && !/exited/i.test(raw) ? ` (${raw})` : ""}`;
}

export class AgentLink {
  private port: Port | null = null;
  private ready: Promise<string> | null = null;
  private waiting = new Map<string, (m: FromHelper) => void>();

  constructor(private deps: AgentLinkDeps = chromeDeps) {}

  /** The helper's version, once it answers. */
  hello(): Promise<string> {
    this.ready ??= this.open();
    return this.ready;
  }

  private open(): Promise<string> {
    return new Promise((resolve, reject) => {
      const failed = (message: string) => {
        this.ready = null;
        reject(new Error(message));
      };
      let port: Port;
      try {
        port = this.deps.connect();
      } catch (e) {
        return failed(String((e as Error)?.message ?? e));
      }
      this.port = port;
      port.onMessage.addListener((raw: unknown) => {
        const m = parseFromHelper(raw);
        if (m) this.waiting.get(m.id)?.(m);
      });
      port.onDisconnect.addListener(() => {
        const message = linkError(this.deps.lastError());
        if (this.port === port) this.port = this.ready = null;
        this.failAll(message);
        failed(message);
      });
      const id = randomId();
      this.waiting.set(id, (m) => {
        this.waiting.delete(id);
        if (m.type !== "hello") return this.close(), failed(m.type === "error" ? m.message : "The helper gave an unexpected answer");
        if (m.protocol !== AGENT_PROTOCOL) return this.close(), failed("The helper and the extension are different versions. Update the helper: run its install command again.");
        resolve(m.version);
      });
      port.postMessage({ type: "hello", id } satisfies ToHelper);
    });
  }

  private failAll(message: string) {
    const all = [...this.waiting];
    this.waiting.clear();
    for (const [id, on] of all) on({ type: "error", id, name: "OperationError", message });
  }

  /** Send a request; `on` gets its messages, the last being its result, `done` or `error`. */
  async request(msg: Exclude<ToHelper, { type: "abort" }>, on: (m: FromHelper) => void): Promise<void> {
    this.waiting.set(msg.id, (m) => {
      if (m.type === "done" || m.type === "error" || m.type === "agents" || m.type === "chat-ended") this.waiting.delete(msg.id);
      on(m);
    });
    try {
      await this.hello();
      // Aborted, or failed with the connection, while it opened.
      if (this.waiting.has(msg.id)) this.port!.postMessage(msg);
    } catch (e) {
      if (this.waiting.delete(msg.id)) on({ type: "error", id: msg.id, name: "NotSupportedError", message: String((e as Error)?.message ?? e) });
    }
  }

  abort(target: string) {
    // Not sent yet: nothing to stop at the helper. Its answer comes from the helper otherwise.
    if (this.port) this.port.postMessage({ type: "abort", id: randomId(), target } satisfies ToHelper);
    else this.waiting.delete(target);
  }

  /** Send a message that gets no answer. Without a helper running there is nobody to tell. */
  post(msg: Extract<ToHelper, { type: "tool-result" | "chat-close" }>) {
    // After hello, so it never overtakes a request sent before it.
    this.ready?.then(() => this.port?.postMessage(msg), () => {});
  }

  /** Ends the helper, and with it every CLI. */
  close() {
    const port = this.port;
    this.port = this.ready = null;
    port?.disconnect();
    this.failAll("Local agents were turned off");
  }
}
