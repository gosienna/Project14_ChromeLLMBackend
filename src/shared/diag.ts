// Request diagnostics: what happened to each LLM request on its way through the extension UI,
// the service worker and the offscreen host, so a request that hangs shows the last hop it
// reached. In memory only, bounded, never persisted. Records ids, message kinds, backends,
// timings and error names: never prompt text, replies, tool arguments or keys.

export interface DiagEvent {
  /** ms since epoch */
  t: number;
  ev: string;
  rid?: string;
  info?: string;
}

/** One context's log: events, then a snapshot of its state when the log is read. */
export interface DiagDump {
  where: string;
  /** When this context started (a worker restart shows as a later boot). */
  boot: number;
  events: DiagEvent[];
  state?: unknown;
  /** Set instead of events when the context could not be reached. */
  error?: string;
}

/** Stream messages (chunks, reasoning, tool input…) are counted; only the first of each kind is an event. */
const STREAM_KINDS = new Set(["chunk", "reasoning", "tool-input", "trace", "usage", "progress"]);
const MAX_EVENTS = 600;
const MAX_STREAMS = 200;

export class DiagLog {
  readonly boot = Date.now();
  private events: DiagEvent[] = [];
  private streams = new Map<string, Record<string, number>>();

  constructor(readonly where: string) {}

  add(ev: string, rid?: string, info?: string) {
    this.events.push({ t: Date.now(), ev, ...(rid ? { rid } : {}), ...(info ? { info: info.slice(0, 240) } : {}) });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  /** A response message on its way: stream kinds are counted, the first one of each is logged. */
  message(ev: string, rid: string, kind: string, info?: string) {
    if (!STREAM_KINDS.has(kind)) return this.add(`${ev} ${kind}`, rid, info);
    let counts = this.streams.get(rid);
    if (!counts) {
      counts = {};
      this.streams.set(rid, counts);
      if (this.streams.size > MAX_STREAMS) this.streams.delete(this.streams.keys().next().value!);
    }
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (counts[kind] === 1) this.add(`${ev} first ${kind}`, rid, info);
  }

  /** The request is over: log how many stream messages it had, and forget them. */
  end(ev: string, rid: string, info?: string) {
    const counts = this.streams.get(rid);
    this.streams.delete(rid);
    const tally = counts ? Object.entries(counts).map(([k, n]) => `${k}×${n}`).join(" ") : "";
    this.add(ev, rid, [info, tally].filter(Boolean).join(" · ") || undefined);
  }

  dump(state?: unknown): DiagDump {
    return { where: this.where, boot: this.boot, events: [...this.events], ...(state === undefined ? {} : { state }) };
  }
}

/** An error's name and a short message, for the log. */
export function errInfo(e: unknown): string {
  const err = e as { name?: string; message?: string } | null;
  return `${err?.name ?? "Error"}: ${String(err?.message ?? e).slice(0, 160)}`;
}

/** Every context's events merged into one timeline, oldest first, as text lines. */
export function timeline(dumps: DiagDump[]): string {
  const rows = dumps.flatMap((d) => d.events.map((e) => ({ ...e, where: d.where })));
  rows.sort((a, b) => a.t - b.t);
  const fmt = (t: number) => new Date(t).toISOString().slice(11, 23);
  return rows.map((r) => `${fmt(r.t)} ${r.where.padEnd(7)} ${r.ev}${r.rid ? ` [${r.rid}]` : ""}${r.info ? ` ${r.info}` : ""}`).join("\n");
}
