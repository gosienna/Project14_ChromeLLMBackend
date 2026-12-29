// The native messaging host: Chrome starts it, passes the calling extension's origin, and speaks
// length-prefixed JSON over stdin/stdout. It ends, with every CLI, when Chrome closes stdin.

import { AGENT_PROTOCOL, parseToHelper, pieces, type FromHelper } from "../../../src/shared/agent-protocol";
import { AgentError, Runner } from "./runner";
import type { Store } from "./store";

/** Chrome's own limit for messages to a host. */
const MAX_MESSAGE = 64 * 1024 * 1024;

export const callerId = (args: string[]) => args.map((a) => /^chrome-extension:\/\/([a-p]{32})\/$/.exec(a)?.[1]).find(Boolean);

/** Splits a byte stream into native messages. Calls `bad` once on a length it can't accept. */
export function frames(onMessage: (v: unknown) => void, bad: () => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  let have = 0;
  let need = -1;
  let broken = false;
  return (chunk) => {
    if (broken) return;
    parts.push(chunk);
    have += chunk.length;
    for (;;) {
      if (need < 0 ? have < 4 : have < need) return;
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      if (need < 0) {
        need = all.readUInt32LE(0);
        parts = [all.subarray(4)];
        have -= 4;
        if (need > MAX_MESSAGE) {
          broken = true;
          return bad();
        }
      } else {
        let v: unknown;
        try {
          v = JSON.parse(all.subarray(0, need).toString("utf8"));
        } catch {
          v = undefined;
        }
        parts = [all.subarray(need)];
        have -= need;
        need = -1;
        onMessage(v);
      }
    }
  };
}

export function frame(m: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(m), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

export function runHost(store: Store, version: string, args: string[]): void {
  const caller = callerId(args);
  if (!caller || !store.config().extensions.includes(caller)) {
    console.error("This program is started by the Chrome LLM platform extension.");
    process.exitCode = 1;
    return;
  }
  store.cleanRuns();
  const runner = new Runner(store);
  const jobs = new Map<string, AbortController>();
  const send = (m: FromHelper) => void process.stdout.write(frame(m));
  const chats = runner.chats(send);
  const end = () => {
    chats.close();
    runner.close();
    process.exit(0);
  };
  const fail = (id: string, e: unknown) => send({ type: "error", id, name: e instanceof AgentError ? e.kind : "OperationError", message: String((e as Error)?.message ?? e).slice(0, 2000) });

  const onMessage = (raw: unknown) => {
    const m = parseToHelper(raw);
    if (!m) {
      const id = (raw as { id?: unknown } | null)?.id;
      if (typeof id === "string" && /^[\w.-]{1,100}$/.test(id)) fail(id, new AgentError("DataError", "The helper doesn't understand this request. Update the helper."));
      return;
    }
    switch (m.type) {
      case "hello":
        return send({ type: "hello", id: m.id, protocol: AGENT_PROTOCOL, version });
      case "agents":
        return void runner.agents().then((agents) => send({ type: "agents", id: m.id, agents }), (e) => fail(m.id, e));
      case "abort":
        chats.cancel(m.target);
        return jobs.get(m.target)?.abort();
      case "chat-open":
        return void chats.open(m).catch((e) => fail(m.id, e));
      case "chat-prompt":
        return void chats.prompt(m).catch((e) => fail(m.id, e));
      case "chat-close":
        return chats.closeChat(m.chat);
      case "tool-result":
        return chats.result(m);
      case "generate": {
        if (jobs.has(m.id)) return;
        const job = new AbortController();
        jobs.set(m.id, job);
        const say = (type: "text" | "thought") => (t: string) => {
          for (const text of pieces(t)) send({ type, id: m.id, text });
        };
        runner.generate(m.agent, m.model, m.messages, { text: say("text"), thought: say("thought"), models: (models) => send({ type: "models", id: m.id, models }) }, job.signal)
          .then(() => send({ type: "done", id: m.id }), (e) => fail(m.id, e))
          .finally(() => jobs.delete(m.id));
      }
    }
  };
  process.stdin.on("data", frames(onMessage, end));
  process.stdin.on("end", end);
  process.stdout.on("error", end);
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, end);
}
