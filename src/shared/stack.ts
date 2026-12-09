// Error locations in the user's own code. Scripts run from strings (step scripts, tool code,
// tests) and scripts inlined in workflow apps carry a `//# sourceURL=script/<name>` or
// `component/<name>` comment, so Chrome's stack frames name them; this maps those frames back to
// the component's name, line and source line, the form the workflow LLM uses to fix its code.

export interface SourceInfo {
  /** The script's name as the user sees it (component or tool name). */
  name: string;
  lines: string[];
  /** Stack line = offset + the script's own line (function header lines, a leading newline). */
  offset: number;
}

/** The sourceURL path a named script gets: `<kind>/<name>` with only safe characters. */
export const sourceUrl = (kind: "script" | "component", name: string) => `${kind}/${name.replace(/[^\w.-]/g, "_")}`;

const FRAME = /((?:script|component)\/[\w.-]+):(\d+):(\d+)/g;

/** One frame as "  at <name> line L:C: <source line>", or undefined when it isn't ours. */
export function frameAt(sources: ReadonlyMap<string, SourceInfo>, url: string, line: number, col: number): string | undefined {
  const src = sources.get(url);
  if (!src) return undefined;
  const own = line - src.offset;
  if (own < 1 || own > src.lines.length) return undefined;
  const text = src.lines[own - 1].trim();
  return `  at ${src.name} line ${own}:${col}${text ? `: ${text.slice(0, 160)}` : ""}`;
}

/** "TypeError: msg" (the head) plus up to `max` frames of the stack that point into `sources`. */
export function describeStack(head: string, stack: string | undefined, sources: ReadonlyMap<string, SourceInfo>, max = 4): string {
  const frames: string[] = [];
  for (const m of (stack ?? "").matchAll(FRAME)) {
    const frame = frameAt(sources, m[1], Number(m[2]), Number(m[3]));
    if (!frame || frames.includes(frame)) continue;
    frames.push(frame);
    if (frames.length >= max) break;
  }
  return [head, ...frames].join("\n");
}

/** "TypeError: msg", or just the message for a plain Error. */
export function errorHead(e: { name?: string; message?: string }): string {
  const message = e.message ?? "";
  return e.name && e.name !== "Error" ? `${e.name}: ${message}` : message;
}
