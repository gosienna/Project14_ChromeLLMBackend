// Where each running block is, across the extension's pages: the workflow tab (canvas or side
// panel), the block's own tab (ui/workflow.html?id=…&block=…), or the same workflow open twice.
// A running block exists in one place only:
// - Lock: running a block for real holds the Web Lock "wf-block:<workflow>:<block>" (shared by every
//   page of the extension's origin) until its frame is gone. Another page can't take it meanwhile.
// - Channel: pages tell each other on a BroadcastChannel what they run (state), ask an owner to run
//   or stop a block (run / stop → result), and a block tab opened for a run says it is ready.
//   Only extension pages can join it: block frames are sandboxed (opaque origin).
// The message parser and the owner registry are pure, so they are unit-tested.

import { isBlockLocation, newId, type BlockLocation, type RunRecord } from "./model";

export type BlockRunState = "running" | "waiting" | "live" | "idle";
const RUN_STATES = new Set<string>(["running", "waiting", "live", "idle"]);

/** A page that runs a block. */
export interface Owner {
  page: string;
  /** The workflow tab, or the block's own tab. */
  view: "workflow" | "block";
  location: BlockLocation;
  state: BlockRunState;
  chromeTabId?: number;
  /** When it last said so (ms). */
  at: number;
}

export type PresenceMessage =
  | { type: "state"; wf: string; page: string; block: string; view: "workflow" | "block"; location: BlockLocation; state: BlockRunState; chromeTabId?: number }
  | { type: "hello"; wf: string; page: string }
  | { type: "bye"; wf: string; page: string }
  | { type: "ready"; wf: string; page: string; block: string; req: string }
  | { type: "run"; wf: string; page: string; to: string; block: string; req: string; input: unknown; location?: BlockLocation }
  | { type: "ping"; wf: string; page: string }
  | { type: "pong"; wf: string; page: string; to: string }
  | { type: "result"; wf: string; page: string; to: string; block: string; req: string; record?: RunRecord; report?: string; error?: string }
  | { type: "stop"; wf: string; page: string; block?: string; to?: string };

const TYPES = new Set(["state", "hello", "bye", "ready", "run", "result", "stop", "ping", "pong"]);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

/** A channel message, checked: null when it isn't one of ours or is malformed. */
export function parsePresence(x: unknown): PresenceMessage | null {
  if (!x || typeof x !== "object") return null;
  const m = x as Record<string, unknown>;
  if (!TYPES.has(m.type as string) || !isStr(m.wf) || !isStr(m.page)) return null;
  switch (m.type) {
    case "state":
      if (!isStr(m.block) || (m.view !== "workflow" && m.view !== "block") || !isBlockLocation(m.location) || !RUN_STATES.has(m.state as string)) return null;
      if (m.chromeTabId !== undefined && !Number.isInteger(m.chromeTabId)) return null;
      return { type: "state", wf: m.wf, page: m.page, block: m.block, view: m.view, location: m.location, state: m.state as BlockRunState, ...(m.chromeTabId !== undefined ? { chromeTabId: m.chromeTabId as number } : {}) };
    case "hello":
    case "bye":
    case "ping":
      return { type: m.type, wf: m.wf, page: m.page };
    case "pong":
      return isStr(m.to) ? { type: "pong", wf: m.wf, page: m.page, to: m.to } : null;
    case "ready":
      return isStr(m.block) && isStr(m.req) ? { type: "ready", wf: m.wf, page: m.page, block: m.block, req: m.req } : null;
    case "run":
      if (m.location !== undefined && !isBlockLocation(m.location)) return null;
      return isStr(m.block) && isStr(m.req) && isStr(m.to) ? { type: "run", wf: m.wf, page: m.page, to: m.to, block: m.block, req: m.req, input: m.input ?? null, ...(m.location ? { location: m.location } : {}) } : null;
    case "result": {
      if (!isStr(m.block) || !isStr(m.req) || !isStr(m.to)) return null;
      const r: PresenceMessage = { type: "result", wf: m.wf, page: m.page, to: m.to, block: m.block, req: m.req };
      if (m.record && typeof m.record === "object") r.record = m.record as RunRecord;
      if (typeof m.report === "string") r.report = m.report;
      if (typeof m.error === "string") r.error = m.error;
      return r;
    }
    case "stop": {
      if (m.block !== undefined && !isStr(m.block)) return null;
      if (m.to !== undefined && !isStr(m.to)) return null;
      return { type: "stop", wf: m.wf, page: m.page, ...(m.block ? { block: m.block } : {}), ...(m.to ? { to: m.to } : {}) };
    }
  }
  return null;
}

/** Owners say what they run at least this often; an owner not heard from for longer is gone. */
export const HEARTBEAT_MS = 4000;
export const OWNER_TTL_MS = 3 * HEARTBEAT_MS;

/** Which other page runs which block, from their state messages. */
export class OwnerRegistry {
  private owners = new Map<string, Owner>();

  /** Apply a message; true when what the registry says changed. */
  apply(m: PresenceMessage, now: number): boolean {
    if (m.type === "state") {
      const before = this.owners.get(m.block);
      if (m.state === "idle") {
        if (before?.page !== m.page) return false;
        this.owners.delete(m.block);
        return true;
      }
      const next: Owner = { page: m.page, view: m.view, location: m.location, state: m.state, at: now, ...(m.chromeTabId !== undefined ? { chromeTabId: m.chromeTabId } : {}) };
      this.owners.set(m.block, next);
      return !before || before.page !== next.page || before.state !== next.state || before.location !== next.location;
    }
    if (m.type === "bye") return this.forgetPage(m.page);
    return false;
  }

  forgetPage(page: string): boolean {
    let changed = false;
    for (const [block, o] of this.owners) if (o.page === page) changed = this.owners.delete(block) || changed;
    return changed;
  }

  /** Drop owners not heard from for OWNER_TTL_MS; true if any went. */
  expire(now: number): boolean {
    let changed = false;
    for (const [block, o] of this.owners) if (now - o.at > OWNER_TTL_MS) changed = this.owners.delete(block) || changed;
    return changed;
  }

  owner(block: string): Owner | undefined {
    return this.owners.get(block);
  }

  entries(): Array<[string, Owner]> {
    return [...this.owners];
  }
}

// ---- The lock --------------------------------------------------------------------

const lockName = (wf: string, block: string) => `wf-block:${wf}:${block}`;

/**
 * Take the block's lock: resolves with a release function, or null when another page holds it
 * (after waiting up to `waitMs` for it to let go).
 */
export function claimBlock(wf: string, block: string, waitMs = 0): Promise<(() => void) | null> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  // No Web Locks (tests): nothing to coordinate with.
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const opts: LockOptions = waitMs > 0 ? { signal: AbortSignal.timeout(waitMs) } : { ifAvailable: true };
    locks
      .request(lockName(wf, block), opts, (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        resolve(release);
        return held;
      })
      .catch(() => resolve(null));
  });
}

// ---- The channel -------------------------------------------------------------------

/** What this page runs now, for state messages. */
export interface LocalBlock {
  block: string;
  location: BlockLocation;
  state: BlockRunState;
}

export interface PresenceHost {
  view: "workflow" | "block";
  /** The blocks this page runs now. */
  local(): LocalBlock[];
  /** Another page asks this one to run a block (it owns it, or it is that block's tab), at `location` if given. */
  run(block: string, input: unknown, location?: BlockLocation): Promise<{ record: RunRecord; report?: string }>;
  /** Another page asks this one to stop a block (or all of them: block undefined). */
  stop(block: string | undefined): void;
  /** Who runs what elsewhere changed. */
  changed(): void;
}

const REQUEST_TIMEOUT_MS = 30_000;

export class Presence {
  readonly page = newId("page_");
  readonly registry = new OwnerRegistry();
  private channel: BroadcastChannel | null = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("workflow-blocks");
  private pending = new Map<string, { to: string; resolve(v: { record: RunRecord; report?: string }): void; reject(e: Error): void }>();
  private waitingReady = new Map<string, (page: string) => void>();
  private waitingPong: Array<(page: string) => void> = [];
  private chromeTabId: number | undefined;
  private beat: ReturnType<typeof setInterval>;

  constructor(
    readonly wf: string,
    private host: PresenceHost,
  ) {
    this.channel?.addEventListener("message", (ev) => this.onMessage(ev.data));
    void chrome.tabs?.getCurrent?.().then((t) => {
      this.chromeTabId = t?.id;
      this.announce();
    });
    this.beat = setInterval(() => {
      this.announce();
      if (this.registry.expire(Date.now())) this.host.changed();
    }, HEARTBEAT_MS);
    addEventListener("pagehide", () => this.post({ type: "bye", wf: this.wf, page: this.page }));
    this.post({ type: "hello", wf: this.wf, page: this.page });
  }

  /** The page that runs `block`, if another one does. */
  owner(block: string): Owner | undefined {
    return this.registry.owner(block);
  }

  /** Say what this page runs (after a block starts or ends, and on every heartbeat). */
  announce(only?: { block: string; state: BlockRunState; location: BlockLocation }) {
    const list = only ? [only] : this.host.local();
    for (const b of list) {
      this.post({ type: "state", wf: this.wf, page: this.page, block: b.block, view: this.host.view, location: b.location, state: b.state, ...(this.chromeTabId !== undefined ? { chromeTabId: this.chromeTabId } : {}) });
    }
  }

  /** Ask `page` to run `block` with `input` (at `location`); resolves with its record (a live block: its start). */
  request(page: string, block: string, input: unknown, location?: BlockLocation): Promise<{ record: RunRecord; report?: string }> {
    const req = newId("req_");
    return new Promise((resolve, reject) => {
      this.pending.set(req, { to: page, resolve, reject });
      this.post({ type: "run", wf: this.wf, page: this.page, to: page, block, req, input, ...(location ? { location } : {}) });
    });
  }

  /** A workflow tab of this workflow that is open now (the first to answer), or null. */
  findWorkflowPage(waitMs = 800): Promise<string | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waitingPong = this.waitingPong.filter((f) => f !== got);
        resolve(null);
      }, waitMs);
      const got = (page: string) => {
        clearTimeout(timer);
        this.waitingPong = this.waitingPong.filter((f) => f !== got);
        resolve(page);
      };
      this.waitingPong.push(got);
      this.post({ type: "ping", wf: this.wf, page: this.page });
    });
  }

  /** Open the block's own tab and run it there. */
  async runInNewTab(block: string, input: unknown, active: boolean): Promise<{ record: RunRecord; report?: string }> {
    const req = newId("req_");
    const ready = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waitingReady.delete(req);
        reject(new Error("The block's tab did not open in time"));
      }, REQUEST_TIMEOUT_MS);
      this.waitingReady.set(req, (page) => {
        clearTimeout(timer);
        resolve(page);
      });
    });
    await chrome.tabs.create({ url: blockTabUrl(this.wf, block, req), active });
    const page = await ready;
    return this.request(page, block, input);
  }

  /** The block's tab says it opened for request `req` (block-view.ts). */
  ready(block: string, req: string) {
    this.post({ type: "ready", wf: this.wf, page: this.page, block, req });
  }

  /** Ask whoever runs `block` (or this workflow's blocks: undefined) elsewhere to stop it. */
  stopElsewhere(block?: string) {
    this.post({ type: "stop", wf: this.wf, page: this.page, ...(block ? { block } : {}) });
  }

  /** Stop `block` in the page that runs it and wait until it let go (its lock is free). */
  async stopAndWait(block: string, waitMs = 5000): Promise<void> {
    this.stopElsewhere(block);
    const release = await claimBlock(this.wf, block, waitMs);
    if (!release) throw new Error("The block didn't stop in the other tab");
    release();
    this.registry.apply({ type: "state", wf: this.wf, page: this.owner(block)?.page ?? "", block, view: "block", location: "tab", state: "idle" }, Date.now());
    this.host.changed();
  }

  /** Bring the tab that runs `block` to the front. */
  async focus(block: string): Promise<boolean> {
    const id = this.owner(block)?.chromeTabId;
    if (id === undefined) return false;
    const tab = await chrome.tabs.update(id, { active: true }).catch(() => undefined);
    if (tab?.windowId !== undefined) await chrome.windows?.update(tab.windowId, { focused: true }).catch(() => {});
    return !!tab;
  }

  dispose() {
    clearInterval(this.beat);
    this.post({ type: "bye", wf: this.wf, page: this.page });
    this.channel?.close();
  }

  private post(m: PresenceMessage) {
    this.channel?.postMessage(m);
  }

  private onMessage(data: unknown) {
    const m = parsePresence(data);
    if (!m || m.wf !== this.wf || m.page === this.page) return;
    switch (m.type) {
      case "hello":
        this.announce();
        return;
      case "ping":
        if (this.host.view === "workflow") this.post({ type: "pong", wf: this.wf, page: this.page, to: m.page });
        return;
      case "pong":
        if (m.to === this.page) this.waitingPong[0]?.(m.page);
        return;
      case "ready":
        this.waitingReady.get(m.req)?.(m.page);
        this.waitingReady.delete(m.req);
        return;
      case "run": {
        if (m.to !== this.page) return;
        const reply = (r: { record?: RunRecord; report?: string; error?: string }) => this.post({ type: "result", wf: this.wf, page: this.page, to: m.page, block: m.block, req: m.req, ...r });
        this.host.run(m.block, m.input, m.location).then(
          (r) => reply(r),
          (e: Error) => reply({ error: e?.message ?? String(e) }),
        );
        return;
      }
      case "result": {
        if (m.to !== this.page) return;
        const p = this.pending.get(m.req);
        if (!p) return;
        this.pending.delete(m.req);
        if (m.error !== undefined && !m.record) p.reject(new Error(m.error));
        else p.resolve({ record: m.record ?? { status: "error", startedAt: Date.now(), ms: 0, error: m.error ?? "No result", logs: [] }, ...(m.report !== undefined ? { report: m.report } : {}) });
        return;
      }
      case "stop":
        if (m.to && m.to !== this.page) return;
        this.host.stop(m.block);
        return;
      case "bye":
        for (const [req, p] of this.pending) {
          if (p.to !== m.page) continue;
          this.pending.delete(req);
          p.reject(new Error("The block's tab was closed before it finished"));
        }
        break;
    }
    if (this.registry.apply(m, Date.now())) this.host.changed();
  }
}

/** The address of the workflow tab (`run`: a block to run there at `location` once it opened). */
export function workflowTabUrl(wf: string, run?: { block: string; location: BlockLocation }): string {
  return chrome.runtime.getURL(`ui/workflow.html?id=${encodeURIComponent(wf)}${run ? `&run=${encodeURIComponent(run.block)}&in=${run.location}` : ""}`);
}

/** The address of a block's own tab (`req`: a run it was opened for). */
export function blockTabUrl(wf: string, block: string, req?: string): string {
  return chrome.runtime.getURL(`ui/workflow.html?id=${encodeURIComponent(wf)}&block=${encodeURIComponent(block)}${req ? `&req=${encodeURIComponent(req)}` : ""}`);
}
