// The client side of ACP's transport: JSON-RPC 2.0, one message per line, over a CLI's stdin/stdout.

import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

type Json = Record<string, any>;

export interface RpcHandlers {
  /** A notification from the agent. */
  notify(method: string, params: Json): void;
  /** A request from the agent: the result, or undefined to answer "method not found". */
  request(method: string, params: Json): Json | undefined;
}

/** A line longer than this is not a message we can use; the agent is ended. */
const MAX_LINE = 64 * 1024 * 1024;

export class Rpc {
  private next = 0;
  private waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private buffer = "";
  private closed: Error | null = null;

  constructor(private child: ChildProcess, private handlers: RpcHandlers) {
    const decoder = new StringDecoder("utf8");
    child.stdout!.on("data", (d: Buffer) => this.read(decoder.write(d)));
    // A write after the CLI died: its exit is what gets reported.
    child.stdin!.on("error", () => {});
  }

  private read(text: string) {
    this.buffer += text;
    let end: number;
    while ((end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (line) this.message(line);
    }
    if (this.buffer.length > MAX_LINE) this.child.kill("SIGKILL");
  }

  private message(line: string) {
    let m: Json;
    try {
      m = JSON.parse(line);
    } catch {
      return; // not JSON-RPC: a stray log line
    }
    if (!m || typeof m !== "object") return;
    if (typeof m.method === "string") {
      if (m.id === undefined || m.id === null) return this.handlers.notify(m.method, m.params ?? {});
      const result = this.handlers.request(m.method, m.params ?? {});
      return this.write({ id: m.id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) });
    }
    const w = this.waiting.get(m.id);
    if (!w) return;
    this.waiting.delete(m.id);
    if (m.error) w.reject(new Error(rpcErrorText(m.error)));
    else w.resolve(m.result ?? {});
  }

  private write(m: Json) {
    if (!this.closed) this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  }

  request(method: string, params: Json, timeoutMs?: number): Promise<Json> {
    if (this.closed) return Promise.reject(this.closed);
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`The agent did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs) : undefined;
      const done = <T>(fn: (v: T) => void) => (v: T) => {
        clearTimeout(timer);
        fn(v);
      };
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Json) {
    this.write({ method, params });
  }

  /** The CLI is gone: every request still waiting fails with `error`. */
  close(error: Error) {
    if (this.closed) return;
    this.closed = error;
    for (const w of this.waiting.values()) w.reject(error);
    this.waiting.clear();
  }
}

function rpcErrorText(e: Json): string {
  const data = typeof e.data === "string" ? e.data : typeof e.data?.message === "string" ? e.data.message : "";
  return [String(e.message ?? "Agent error"), data].filter(Boolean).join(": ").slice(0, 1000);
}
