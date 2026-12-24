// A whole conversation, as Backend.generate() gets it, turned into an ACP prompt; and the check
// that lets a live agent session go on instead of starting over.

import { createHash } from "node:crypto";
import type { AgentMessage } from "../../../src/shared/agent-protocol";

/** Without one the agent would use its own prompt, written for a coding agent with tools. */
const DEFAULT_SYSTEM = "You are a helpful assistant. Answer the user directly.";

export type Block = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

export function split(messages: AgentMessage[]): { system: string; turns: AgentMessage[] } {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).filter((t) => t.trim()).join("\n\n");
  return { system: system || DEFAULT_SYSTEM, turns: messages.filter((m) => m.role !== "system") };
}

const imagesOf = (m: AgentMessage): Block[] => (m.images ?? []).map((i) => ({ type: "image", mimeType: i.mimeType, data: i.data }));

/** User turns to add to a session that has seen everything before them. */
export function newTurns(turns: AgentMessage[]): Block[] {
  return turns.flatMap((m) => [{ type: "text", text: m.content } as Block, ...imagesOf(m)]);
}

/** The conversation for a session that has seen nothing: one user turn as it is, else a labelled transcript. */
export function transcript(turns: AgentMessage[]): Block[] {
  if (turns.length === 1 && turns[0].role === "user") return newTurns(turns);
  const out: Block[] = [{ type: "text", text: "This is the conversation so far. Write only the assistant's next reply, without a label.\n" }];
  for (const m of turns) out.push({ type: "text", text: `\n[${m.role === "user" ? "User" : "Assistant"}]\n${m.content}\n` }, ...imagesOf(m));
  return out;
}

export function hashTurn(m: AgentMessage): string {
  return createHash("sha256").update(JSON.stringify([m.role, m.content, (m.images ?? []).map((i) => [i.mimeType, i.data])])).digest("hex");
}

/** The turns a session that saw `seen` still needs, or null when it can't go on with `turns`. */
export function continuation(seen: string[], turns: AgentMessage[]): AgentMessage[] | null {
  if (!seen.length || seen.length >= turns.length || !seen.every((h, i) => h === hashTurn(turns[i]))) return null;
  const rest = turns.slice(seen.length);
  return rest.every((m) => m.role === "user") ? rest : null;
}
