// The tool-round budget as the model sees it: a short note on the last message of a generation,
// counting down the rounds in which it may still call tools, and telling it when they are gone.
// Notes go only into what one generation is sent; the session's history never keeps them.

import type { ChatMessage } from "../shared/protocol";

/** The countdown starts when this many tool rounds are left (this one included). */
export const COUNTDOWN_FROM = 3;

/**
 * The note for round `round` (0-based) of a prompt whose limit is `limit` rounds with tools.
 * `final`: this generation is offered no tools because the limit was reached.
 */
export function roundNote(round: number, limit: number, final: boolean): string | null {
  if (final) {
    return `[Tool limit reached: you have used all ${limit} tool rounds for this request and cannot call tools now. Answer with what you have, and say what is left undone.]`;
  }
  const left = limit - round;
  if (left > COUNTDOWN_FROM || left < 1) return null;
  if (left === 1) return "[Tool budget: this is your last round of tool calls for this request. After it you must answer without tools.]";
  return `[Tool budget: ${left} rounds of tool calls left for this request, this one included. Plan to finish within them.]`;
}

/** `messages` with `note` added to the last message's text (a copy; the input is left alone). */
export function withNote(messages: ChatMessage[], note: string | null): ChatMessage[] {
  if (!note || !messages.length) return messages;
  const last = messages[messages.length - 1];
  return [...messages.slice(0, -1), { ...last, content: last.content ? `${last.content}\n\n${note}` : note }];
}
