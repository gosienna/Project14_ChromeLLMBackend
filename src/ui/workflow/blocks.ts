// Running blocks: each block that runs (or is previewed) gets its own app-sandbox frame with its
// composed document (block-doc.ts). The runner routes each frame's api calls by the frame they come
// from (`ev.source`), so a block acts only in its own scope; pushes the variable and dataset changes
// the block can see (api.vars.watch / api.data.watch); and ends the frame on done, fail or Stop.
//
// Frames never move in the DOM (moving an iframe reloads it): they live in one layer, and
// FrameLayer lays each one over a slot element (under its node on the canvas, the App tab, the
// block's own tab), or hides it. So a block moves between the canvas and the panel without reloading.

import type { BankModule } from "../../shared/modules";
import type { SourceInfo } from "../../shared/stack";
import { composeBlock, locateAppError, type AppErrorReport } from "./block-doc";
import { blockMode, GLOBAL, resolveVar, type Block, type BlockMode, type Scope, type UiSize, type Workflow } from "./model";

type Handle = (method: string, args: unknown[]) => Promise<unknown>;

const LOAD_TIMEOUT_MS = 10_000;
/** Time a block gets to run its onStop handlers. */
const STOP_GRACE_MS = 150;

/** api.llm in a live block: one call at a time, and at most this many a minute. */
export const LIVE_LLM_PER_MINUTE = 30;

/**
 * The live-block LLM gate: calls queue behind the one in flight, and beyond LIVE_LLM_PER_MINUTE
 * started in the last minute they are refused, so a listener that fires on every keystroke can't
 * flood the backend. Pure apart from the clock it is given.
 */
export class LlmGate {
  private starts: number[] = [];
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private perMinute = LIVE_LLM_PER_MINUTE, private now: () => number = Date.now) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    const t = this.now();
    this.starts = this.starts.filter((s) => t - s < 60_000);
    if (this.starts.length >= this.perMinute) {
      return Promise.reject(new Error(`A live block makes at most ${this.perMinute} api.llm calls a minute: wait for changes to settle (debounce the listener) before calling the model`));
    }
    this.starts.push(t);
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => {});
    return next;
  }
}

export type FrameStatus = "loading" | "running" | "live" | "preview" | "done" | "failed";

export interface RunningBlock {
  id: string;
  title: string;
  mode: BlockMode;
  /** false: a preview (api.done, tools, tabs refuse). */
  running: boolean;
  kind: "html" | "script";
  status: FrameStatus;
  frame: HTMLIFrameElement;
  box: HTMLElement;
  sources: ReadonlyMap<string, SourceInfo>;
  /** Errors the block reported, located in its components (newest last, at most 20). */
  errors: string[];
  /** Ends with the block's output (api.done, or main.js's return value), or rejects (api.fail, Stop). */
  result: Promise<unknown>;
  html: string;
}

interface Internal extends RunningBlock {
  handle: Handle;
  /** Its log: the run's record (block_run's logs) and the page's log view. */
  log: (line: string) => void;
  settle: { resolve(v: unknown): void; reject(e: Error): void };
  loaded: Promise<void>;
  markLoaded(): void;
  ready: boolean;
}

export interface BlockRunnerHost {
  get(): Workflow;
  /** The active modules with their code (preloaded in every block). */
  modules(): Promise<BankModule[]>;
  /** The api a block's frame is served by. */
  handler(block: Block, opts: { running: boolean; log: (line: string) => void }): Handle;
  log(blockId: string, line: string): void;
  /** Something about the running blocks changed (started, ended, failed, an error): redraw. */
  changed(): void;
  /** The block asked for another UI size (api.ui.resize). */
  resize?(blockId: string, size: Partial<UiSize>): void;
}

/**
 * The block sandbox page's address. app-sandbox.html is web-accessible with a dynamic URL, because
 * a page block's frame on a web page nests it, and there only the dynamic URL (chrome.runtime.getURL)
 * loads. Extension pages can't load that one: they use the static address.
 */
export function appSandboxUrl(onWebPage = false): string {
  return onWebPage ? chrome.runtime.getURL("ui/app-sandbox.html?transparent") : `chrome-extension://${chrome.runtime.id}/ui/app-sandbox.html`;
}

const abortError = (message: string) => Object.assign(new Error(message), { name: "AbortError" });

export class BlockRunner {
  private blocks = new Map<string, Internal>();
  /** Last seen variable values and dataset contents, by `${scope}\u0000${name}`. */
  private seenVars = new Map<string, string>();
  private seenData = new Map<string, string>();

  constructor(
    private host: BlockRunnerHost,
    /** Where frames live (FrameLayer.element). */
    private layer: HTMLElement,
    /** A page block's frame on a web page: transparent block frames, the dynamic sandbox URL. */
    private onWebPage = false,
  ) {
    window.addEventListener("message", (ev) => this.onMessage(ev));
    const seen = this.snapshot();
    this.seenVars = seen.vars;
    this.seenData = seen.data;
  }

  get(id: string): RunningBlock | undefined {
    return this.blocks.get(id);
  }

  list(): RunningBlock[] {
    return [...this.blocks.values()];
  }

  /** Blocks running for real (not previews). */
  get active(): RunningBlock[] {
    return this.list().filter((b) => b.running);
  }

  /**
   * Start `block` in a new frame (a running block or preview of it is stopped first). Resolves once
   * the document loaded; `result` settles when the block ends.
   */
  async start(block: Block, opts: { running: boolean; input: unknown; handle?: Handle; log?: (line: string) => void }): Promise<RunningBlock> {
    this.stop(block.id, "Restarted");
    const wf = this.host.get();
    const modules = await this.host.modules();
    const composed = composeBlock(wf, block, modules, { input: opts.input, running: opts.running });
    if (!composed) throw new Error(`Block "${block.title}" has nothing to run: give it a private index.html (a UI) or main.js (code)`);
    const mode = blockMode(block);
    const frame = document.createElement("iframe");
    frame.src = appSandboxUrl(this.onWebPage);
    if (this.onWebPage) frame.setAttribute("allowtransparency", "true");
    frame.title = `Block: ${block.title}`;
    frame.className = "wf-block-frame";
    const box = document.createElement("div");
    box.className = "wf-frame-box";
    box.dataset.block = block.id;
    box.dataset.title = block.title;
    box.append(frame);
    let settle!: Internal["settle"];
    const result = new Promise<unknown>((resolve, reject) => (settle = { resolve, reject }));
    // Nobody may be waiting (a live block, a preview): an unhandled rejection would be noise.
    result.catch(() => {});
    let markLoaded!: () => void;
    const loaded = new Promise<void>((r) => (markLoaded = r));
    const log = opts.log ?? ((line: string) => this.host.log(block.id, line));
    const b: Internal = {
      id: block.id,
      title: block.title,
      mode,
      running: opts.running,
      kind: composed.kind,
      status: "loading",
      frame,
      box,
      sources: composed.sources,
      errors: [],
      result,
      html: composed.html,
      handle: opts.handle ?? this.host.handler(block, { running: opts.running, log }),
      log,
      settle,
      loaded,
      markLoaded,
      ready: false,
    };
    if (composed.missing.length) b.errors.push(`Not found as components: ${composed.missing.join(", ")}`);
    this.blocks.set(block.id, b);
    this.layer.append(box);
    this.host.changed();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([loaded, new Promise<void>((r) => (timer = setTimeout(r, LOAD_TIMEOUT_MS)))]);
    clearTimeout(timer);
    if (this.blocks.get(block.id) === b && b.status === "loading") {
      b.status = !opts.running ? "preview" : mode === "live" ? "live" : "running";
      this.host.changed();
    }
    return b;
  }

  /** Wait for a block to settle after loading: "ok", or what went wrong (errors with their lines). */
  async report(b: RunningBlock, graceMs = 300): Promise<string> {
    await new Promise((r) => setTimeout(r, graceMs));
    const out: string[] = [];
    if (b.status === "loading") out.push(`The block did not finish loading within ${LOAD_TIMEOUT_MS / 1000} s`);
    if (b.status === "failed") out.push("The block failed");
    out.push(...b.errors.map((e) => (e.startsWith("Not found") ? e : `Error: ${e}`)));
    return out.length ? out.join("\n") : "ok";
  }

  /** End a block's frame (its result rejects with `reason` if it hadn't ended). */
  stop(id: string, reason = "Stopped") {
    const b = this.blocks.get(id);
    if (!b) return;
    this.blocks.delete(id);
    b.settle.reject(abortError(reason));
    b.frame.contentWindow?.postMessage({ type: "block-stop" }, "*");
    // Off screen at once (a new frame may take its place); its onStop handlers get a moment, then
    // the frame (and anything still running in it) goes.
    b.box.dataset.block = "";
    b.box.dataset.style = "";
    b.box.style.cssText = "";
    b.box.classList.add("wf-frame-hidden", "wf-frame-ending");
    setTimeout(() => b.box.remove(), STOP_GRACE_MS);
    this.host.changed();
  }

  /** Push an event to a running block (api.page.on listeners: kind "page", name = the subscription). */
  emit(id: string, kind: "page", name: string, value: unknown) {
    this.blocks.get(id)?.frame.contentWindow?.postMessage({ type: "api-event", kind, name, value }, "*");
  }

  stopAll(reason = "Stopped") {
    for (const id of [...this.blocks.keys()]) this.stop(id, reason);
  }

  /** Stop previews only (a real run is about to start, or the selection moved). */
  stopPreviews() {
    for (const b of this.list()) if (!b.running) this.stop(b.id, "Preview closed");
  }

  // ---- Change events ----------------------------------------------------------------

  private snapshot(): { vars: Map<string, string>; data: Map<string, string> } {
    const vars = new Map<string, string>();
    const data = new Map<string, string>();
    let wf: Workflow;
    try {
      wf = this.host.get();
    } catch {
      return { vars, data };
    }
    if (!wf) return { vars, data };
    const scopes: Array<{ scope: Scope; vars?: Workflow["vars"]; components: Workflow["globals"] }> = [
      { scope: GLOBAL, vars: wf.vars, components: wf.globals },
      ...wf.blocks.map((b) => ({ scope: b.id, vars: b.vars, components: b.components })),
    ];
    for (const s of scopes) {
      for (const v of s.vars ?? []) vars.set(`${s.scope}\u0000${v.name}`, JSON.stringify(v.value) ?? "null");
      for (const c of s.components) if (c.kind === "dataset") data.set(`${s.scope}\u0000${c.name}`, c.content);
    }
    return { vars, data };
  }

  /**
   * The workflow changed (any edit: a block, the chat, a Work card, the Data tab, another tab):
   * tell each running block about the variables and datasets it sees that changed.
   */
  changed() {
    const now = this.snapshot();
    const diff = (before: Map<string, string>, after: Map<string, string>) => {
      const out: Array<{ scope: Scope; name: string }> = [];
      for (const [k, v] of after) if (before.get(k) !== v) out.push(split(k));
      for (const k of before.keys()) if (!after.has(k)) out.push(split(k));
      return out;
    };
    const vars = diff(this.seenVars, now.vars);
    const data = diff(this.seenData, now.data);
    this.seenVars = now.vars;
    this.seenData = now.data;
    if (!vars.length && !data.length) return;
    const wf = this.host.get();
    for (const b of this.blocks.values()) {
      const post = (m: object) => b.frame.contentWindow?.postMessage({ type: "api-event", ...m }, "*");
      for (const c of vars) {
        // Only a change to the variable this block's name resolves to (its own shadows a global one).
        const found = resolveVar(wf, b.id, c.name);
        if (found ? found.scope === c.scope : c.scope === GLOBAL || c.scope === b.id) post({ kind: "vars", name: c.name, value: found?.variable.value ?? null });
      }
      for (const c of data) if (c.scope === GLOBAL || c.scope === b.id) post({ kind: "data", name: c.name });
    }
  }

  // ---- Messages from block frames -------------------------------------------------------

  private onMessage(ev: MessageEvent) {
    let b: Internal | undefined;
    for (const x of this.blocks.values()) if (ev.source === x.frame.contentWindow) b = x;
    if (!b) return;
    const m = ev.data as { type?: string; callId?: string; method?: string; args?: unknown[]; output?: unknown; message?: string; stack?: string; size?: { width?: unknown; height?: unknown } };
    switch (m?.type) {
      case "app-sandbox-ready":
        // The sandbox page (re)loaded: it shows nothing until it gets the document.
        b.ready = true;
        b.frame.contentWindow?.postMessage({ type: "render", html: b.html }, "*");
        return;
      case "app-loaded":
        b.markLoaded();
        return;
      case "app-error": {
        const located = locateAppError(ev.data as AppErrorReport, b.sources);
        if (!b.errors.includes(located)) b.errors.push(located);
        if (b.errors.length > 20) b.errors.shift();
        b.log(`error: ${located}`);
        this.host.changed();
        return;
      }
      case "app-console":
        b.log(`[${(ev.data as { level?: string }).level ?? "log"}] ${(ev.data as { text?: string }).text ?? ""}`);
        return;
      case "block-done":
        if (!b.running) return;
        b.status = "done";
        b.settle.resolve(m.output ?? null);
        this.host.changed();
        return;
      case "block-fail": {
        if (!b.running) return;
        const at = ev.data as AppErrorReport;
        const message = m.stack || at.lineno ? locateAppError({ ...at, message: String(m.message || "The block failed") }, b.sources) : String(m.message || "The block failed");
        b.status = "failed";
        b.log(`error: ${message}`);
        if (!b.errors.includes(message)) b.errors.push(message);
        b.settle.reject(new Error(message));
        this.host.changed();
        return;
      }
      case "api-ui": {
        const size: Partial<UiSize> = {};
        for (const k of ["width", "height"] as const) {
          const n = Number(m.size?.[k]);
          if (Number.isFinite(n) && n > 0) size[k] = n;
        }
        if (size.width !== undefined || size.height !== undefined) this.host.resize?.(b.id, size);
        return;
      }
      case "app-api": {
        if (!m.callId) return;
        const target = b;
        const method = String(m.method);
        const reply = (msg: object) => target.frame.contentWindow?.postMessage({ type: "app-api-result", callId: m.callId, ...msg }, "*");
        target.handle(method, Array.isArray(m.args) ? m.args : []).then(
          (result) => reply({ result: result ?? null }),
          (e: Error) => {
            const error = e?.message ?? String(e);
            // Logged even when the block catches it, so its log (and block_run, for the chat) says what failed.
            if (method !== "log") target.log(`error: api.${method}: ${error}`);
            reply({ error });
          },
        );
        return;
      }
    }
  }
}

const split = (k: string) => {
  const i = k.indexOf("\u0000");
  return { scope: k.slice(0, i), name: k.slice(i + 1) };
};

/** How a frame is laid over its slot. */
export interface Placement {
  slot: HTMLElement;
  /** Scale of the slot's content (the canvas zoom): the frame keeps the slot's own size, scaled. */
  scale?: number;
  /** Only the part inside this element shows (the canvas viewport). */
  clip?: HTMLElement;
}

/**
 * Lays block frames (and other boxes: canvas I/O cards) over slots: each box is positioned (fixed)
 * over its slot element's rectangle, kept in step while slots move, resize or scroll; a box
 * without a visible slot is hidden but keeps running.
 */
export class FrameLayer {
  readonly element = document.createElement("div");
  private slots = new Map<string, Placement>();
  private raf = 0;

  constructor() {
    this.element.className = "wf-frame-layer";
    const tick = () => {
      this.sync();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Show the box `key` (a block id, for its frame) over `at`, or hide it (null). */
  place(key: string, at: HTMLElement | Placement | null) {
    if (at) this.slots.set(key, at instanceof HTMLElement ? { slot: at } : at);
    else this.slots.delete(key);
    this.sync();
  }

  /** Forget every slot (a new layout is about to place them again). */
  clear() {
    this.slots.clear();
    this.sync();
  }

  /** Add a box of the page's own (not a block frame), laid out like frames under `key`. */
  attach(key: string, el: HTMLElement): HTMLElement {
    let box = [...this.element.children].find((c) => (c as HTMLElement).dataset.block === key) as HTMLElement | undefined;
    if (!box) {
      box = document.createElement("div");
      box.className = "wf-frame-box wf-frame-hidden";
      box.dataset.block = key;
      this.element.append(box);
    }
    if (el.parentElement !== box) box.replaceChildren(el);
    return box;
  }

  /** Remove a box added with attach. */
  detach(key: string) {
    for (const c of [...this.element.children] as HTMLElement[]) if (c.dataset.block === key) c.remove();
    this.slots.delete(key);
  }

  private sync() {
    for (const box of this.element.children as HTMLCollectionOf<HTMLElement>) {
      const at = this.slots.get(box.dataset.block ?? "");
      const slot = at?.slot;
      const r = slot?.isConnected ? slot.getBoundingClientRect() : null;
      let visible = !!r && r.width > 0 && r.height > 0 && !slot!.closest("[hidden]");
      let style = "";
      if (visible) {
        const z = at!.scale ?? 1;
        // Unscaled size: the frame's content is laid out at the slot's own size, then scaled.
        const w = z === 1 ? r!.width : slot!.offsetWidth;
        const hgt = z === 1 ? r!.height : slot!.offsetHeight;
        style = `left:${r!.left}px;top:${r!.top}px;width:${w}px;height:${hgt}px`;
        if (z !== 1) style += `;transform:scale(${z});transform-origin:0 0`;
        const c = at!.clip?.getBoundingClientRect();
        if (c) {
          const top = Math.max(0, c.top - r!.top) / z;
          const left = Math.max(0, c.left - r!.left) / z;
          const bottom = Math.max(0, r!.bottom - c.bottom) / z;
          const right = Math.max(0, r!.right - c.right) / z;
          if (top >= hgt || left >= w || top + bottom >= hgt || left + right >= w) visible = false;
          else if (top || left || bottom || right) style += `;clip-path:inset(${top}px ${right}px ${bottom}px ${left}px)`;
        }
      }
      if (!visible) style = "";
      if (box.dataset.style === style) continue;
      box.dataset.style = style;
      box.classList.toggle("wf-frame-hidden", !visible);
      box.style.cssText = style;
    }
  }

  dispose() {
    cancelAnimationFrame(this.raf);
  }
}
