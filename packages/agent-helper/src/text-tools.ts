// Tool calls written as text, for an agent that isn't given our MCP server (Codex):
//   EXTENSION_TOOL {"name":"list_files","args":{}}
// Models often write more than the one call asked for: several calls, the same call twice, made-up
// results after it, an announcement before it. Pure: decides what runs; agent-chat.ts runs it.

export const MARK = "EXTENSION_TOOL";

export interface TextCall { name: string; args: Record<string, unknown> }

export type Reply =
  /** An answer for the user. */
  | { kind: "answer" }
  /** Calls to run, in order. `ignored`: the reply went on after them. */
  | { kind: "calls"; calls: TextCall[]; ignored: boolean }
  /** Meant as a call, but nothing runs: tell the agent why. */
  | { kind: "wrong"; why: string };

const FORMAT = `Reply with only ${MARK} {"name":"<tool>","args":{…}}, one call per line and no other text.`;

/** Where the JSON object starting at `at` ends (after its closing brace), or -1. */
function objectEnd(s: string, at: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = at; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && !--depth) return i + 1;
  }
  return -1;
}

/** Codex puts its own warnings before a reply, as paragraphs. */
function withoutWarnings(reply: string): string {
  const paragraphs = reply.trim().split(/\r?\n\r?\n/);
  const start = paragraphs.findIndex((p) => !p.startsWith("Warning: "));
  return start < 0 ? "" : paragraphs.slice(start).join("\n\n").trim();
}

export function readReply(reply: string): Reply {
  // A call alone in a code block is still a call.
  const text = withoutWarnings(reply).replace(/^(`{3,})[\w-]*\s*\n([\s\S]*?)\n\1$/, "$2").trim();
  if (!new RegExp(`^${MARK}\\s*\\{`).test(text)) {
    // Not run: the text may quote a page or a file. The agent can make the call again, by itself.
    return new RegExp(`^${MARK}\\s*\\{\\s*"(name|args)"`, "m").test(text) ? { kind: "wrong", why: `Nothing was run: a call must not come with other text. ${FORMAT}` } : { kind: "answer" };
  }
  const calls: TextCall[] = [];
  let rest = text;
  for (;;) {
    const start = new RegExp(`^${MARK}\\s*(?=\\{)`).exec(rest);
    if (!start) break;
    const end = objectEnd(rest, start[0].length);
    let v: unknown;
    try {
      if (end < 0) throw new Error("the JSON object is not closed");
      v = JSON.parse(rest.slice(start[0].length, end));
    } catch (e) {
      return { kind: "wrong", why: `Nothing was run: the call isn't valid JSON (${(e as Error).message}). ${FORMAT}` };
    }
    const { name, args = {} } = v as { name?: unknown; args?: unknown };
    if (typeof name !== "string" || typeof args !== "object" || args === null || Array.isArray(args)) return { kind: "wrong", why: `Nothing was run: a call needs "name" (text) and "args" (an object). ${FORMAT}` };
    const call = { name, args: args as Record<string, unknown> };
    // The same call twice in a row is one call said twice (a draft and the final message).
    if (JSON.stringify(call) !== JSON.stringify(calls.at(-1))) calls.push(call);
    rest = rest.slice(end).trimStart();
  }
  return { kind: "calls", calls, ignored: rest !== "" };
}
