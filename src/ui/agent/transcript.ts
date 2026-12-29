// The conversation so far as text, for a new session of an agent that ended or whose tools changed.
// Pure.

export interface Turn {
  role: "user" | "agent" | "note";
  text: string;
  calls?: Array<{ name: string; args: Record<string, unknown>; text: string; isError: boolean }>;
}

const MAX = 60_000;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function transcriptText(turns: Turn[]): string {
  if (!turns.length) return "";
  const parts = turns.map((t) => {
    if (t.role === "user") return `[User]\n${t.text}`;
    if (t.role === "note") return `[Note]\n${t.text}`;
    const calls = (t.calls ?? []).map((c) => `(called ${c.name} ${cut(JSON.stringify(c.args), 300)} → ${c.isError ? "error: " : ""}${cut(c.text, 300)})`);
    return `[You]\n${[...calls, t.text.trim()].filter(Boolean).join("\n")}`;
  });
  // The newest turns matter most.
  const kept: string[] = [];
  let size = 0;
  for (const p of parts.reverse()) {
    if (size + p.length > MAX && kept.length) {
      kept.unshift("[Earlier messages were left out]");
      break;
    }
    kept.unshift(cut(p, MAX));
    size += p.length;
  }
  return `This chat continues in a new session. The conversation so far:\n\n${kept.join("\n\n")}\n\n[End of the conversation so far. The user's new message:]`;
}
