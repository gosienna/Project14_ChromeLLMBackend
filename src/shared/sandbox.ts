// One hidden sandbox iframe (ui/tool-sandbox.html, a manifest sandbox page: opaque origin, no
// extension APIs) that runs code strings and serves their \`api\` calls. Used by the playground's
// custom tools, workflow step scripts, module tools on extension pages, and the offscreen host's
// module tools for web pages (one Sandbox per origin there).

import type { SandboxLib } from "./modules";

type Args = Record<string, unknown>;
const SANDBOX_TIMEOUT_MS = 30_000;
/** Works from any extension page, the offscreen document included. */
const SANDBOX_URL = () => new URL("/ui/tool-sandbox.html", location.href).href;

type ApiHandler = (method: string, args: unknown[]) => Promise<unknown>;

export interface SandboxRun {
  /** Plain values on `api` (workflow scripts: input, step). */
  values?: Record<string, unknown>;
  /** Extra api methods the parent serves (dotted names nest: "data.get"). */
  methods?: string[];
  /** Serves every api call, including callTool. */
  handle: ApiHandler;
  timeoutMs?: number;
  /** The script's name (component or tool), so errors say where in it they happened. */
  name?: string;
  /** Libraries (module bank) evaluated before the code, once per frame. */
  libs?: SandboxLib[];
}

/** One hidden sandbox iframe. reset() throws away the frame (and any code still running in it). */
export class Sandbox {
  private frame: HTMLIFrameElement | null = null;
  private ready: Promise<Window> | null = null;
  private runs = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; handle: ApiHandler }>();
  private counter = 0;
  /** Library keys whose code this frame already got: later runs send the key only. */
  private sentLibs = new Set<string>();
  private listener = (ev: MessageEvent) => this.onMessage(ev);

  private window(): Promise<Window> {
    return (this.ready ??= new Promise((resolve, reject) => {
      const frame = (this.frame = document.createElement("iframe"));
      frame.src = SANDBOX_URL();
      frame.hidden = true;
      frame.onload = () => resolve(frame.contentWindow!);
      frame.onerror = () => reject(new Error("Could not start the tool sandbox"));
      document.body.append(frame);
      window.addEventListener("message", this.listener);
    }));
  }

  private onMessage(ev: MessageEvent) {
    if (!this.frame || ev.source !== this.frame.contentWindow) return;
    const m = ev.data as { type?: string; id?: string; callId?: string; method?: string; args?: unknown[]; result?: unknown; error?: string };
    const run = m.id ? this.runs.get(m.id) : undefined;
    if (!run) return;
    if (m.type === "api") {
      const reply = (msg: object) => this.frame?.contentWindow?.postMessage({ type: "api-result", id: m.id, callId: m.callId, ...msg }, "*");
      run.handle(String(m.method), Array.isArray(m.args) ? m.args : []).then(
        (result) => reply({ result: result === undefined ? null : result }),
        (e: Error) => reply({ error: e?.message ?? String(e) }),
      );
    } else if (m.type === "result") {
      this.runs.delete(m.id!);
      if (m.error !== undefined) run.reject(new Error(m.error));
      else run.resolve(m.result);
    }
  }

  async run(code: string, args: Args, opts: SandboxRun): Promise<unknown> {
    const win = await this.window();
    const id = `run${++this.counter}`;
    const timeoutMs = opts.timeoutMs ?? SANDBOX_TIMEOUT_MS;
    const libs = (opts.libs ?? []).map((l) => this.libFor(l));
    // A failed run may have failed loading a library: send its code again next time.
    const resend = () => libs.forEach((l) => l.files.length && this.sentLibs.delete(l.key));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.runs.delete(id);
        resend();
        reject(new Error(`Code did not finish within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.runs.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), resend(), reject(e)),
        handle: opts.handle,
      });
      // The sandbox's origin is opaque, so "*" is the only target that reaches it; it holds no secrets.
      win.postMessage({ type: "run", id, code, args, methods: opts.methods ?? [], values: opts.values ?? {}, ...(opts.name ? { name: opts.name } : {}), ...(libs.length ? { libs } : {}) }, "*");
    });
  }

  /** A library's code the first time this frame sees it, its key afterwards. */
  private libFor(lib: SandboxLib): SandboxLib {
    if (this.sentLibs.has(lib.key)) return { ...lib, files: [] };
    this.sentLibs.add(lib.key);
    return lib;
  }

  /** Stop everything: pending runs reject and the frame is replaced on next use. */
  reset(reason = "Stopped") {
    for (const r of this.runs.values()) r.reject(Object.assign(new Error(reason), { name: "AbortError" }));
    this.runs.clear();
    this.frame?.remove();
    this.frame = null;
    this.ready = null;
    this.sentLibs.clear();
    window.removeEventListener("message", this.listener);
  }
}

