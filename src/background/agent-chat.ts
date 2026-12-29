// The port of an agent's own chat (ui/agent/): passes a page's messages to the native helper and
// the helper's back to that page. It runs nothing: the agent's tool calls are answered by the page.
// router.ts accepts the port only from the extension's Chat and app canvas.

import { parseToHelper, type FromHelper, type ToHelper } from "../shared/agent-protocol";
import { CHAT_AGENTS } from "../shared/agents";
import { randomId } from "../shared/protocol";
import type { AgentLink } from "./agent-link";

type Port = Pick<chrome.runtime.Port, "postMessage" | "onMessage" | "onDisconnect">;

/** Open chats of every page: an id belongs to the page that opened it. */
const taken = new Set<string>();

/** `refuse`: why no agent may run now (agents are off), or null. */
export function serveAgentChats(port: Port, link: Pick<AgentLink, "request" | "abort" | "post">, refuse: () => Promise<string | null>, opened?: (agent: string, m: Extract<FromHelper, { type: "chat-opened" }>, named: boolean) => void): void {
  const chats = new Set<string>();
  const prompts = new Map<string, string>();
  let gone = false;
  const say = (m: FromHelper) => {
    if (gone) return;
    try {
      port.postMessage(m);
    } catch {
      // The page is closing: onDisconnect follows.
    }
  };
  const forget = (id: string) => {
    chats.delete(id);
    taken.delete(id);
  };
  const close = (chat: string) => {
    forget(chat);
    link.post({ type: "chat-close", id: randomId(), chat });
  };

  const open = async (m: Extract<ToHelper, { type: "chat-open" }>) => {
    const why = await refuse();
    if (!chats.has(m.id)) return;
    if (why) {
      forget(m.id);
      return say({ type: "error", id: m.id, name: "NotAllowedError", message: why });
    }
    await link.request(m, (r) => {
      if (r.type === "error" || r.type === "chat-ended") forget(m.id);
      if (r.type === "chat-opened") opened?.(m.agent, r, !!m.model);
      say(r);
    });
  };

  port.onMessage.addListener((raw: unknown) => {
    const m = parseToHelper(raw);
    if (!m) {
      const id = (raw as { id?: unknown } | null)?.id;
      if (typeof id === "string" && /^[\w.-]{1,100}$/.test(id)) say({ type: "error", id, name: "DataError", message: "This message or its tools can't be sent to an agent (too large, or not valid)" });
      return;
    }
    switch (m.type) {
      case "chat-open":
        if (!CHAT_AGENTS.some((a) => a.id === m.agent)) return say({ type: "error", id: m.id, name: "NotSupportedError", message: `Unknown agent ${m.agent}` });
        if (taken.has(m.id)) return say({ type: "error", id: m.id, name: "DataError", message: "This chat is open already" });
        taken.add(m.id);
        chats.add(m.id);
        return void open(m);
      case "chat-prompt":
        if (!chats.has(m.chat)) return say({ type: "error", id: m.id, name: "InvalidStateError", message: "This chat has ended" });
        prompts.set(m.id, m.chat);
        return void link.request(m, (r) => {
          if (r.type === "done" || r.type === "error") prompts.delete(m.id);
          say(r);
        });
      case "tool-result":
        if (chats.has(m.chat)) link.post(m);
        return;
      case "chat-close":
        if (chats.has(m.chat)) close(m.chat);
        return;
      case "abort":
        if (prompts.has(m.target)) link.abort(m.target);
    }
    // Everything else (hello, agents, generate) isn't for this port.
  });
  port.onDisconnect.addListener(() => {
    gone = true;
    for (const id of [...chats]) close(id);
  });
}
