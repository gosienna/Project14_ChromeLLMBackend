// One block in a sandbox frame (ui/app-sandbox.html), driven by code instead of by the user: it runs
// as it does for real, with the api of a TestSession and the test agent (test-agent.ts) that
// clicks, types and reads its UI. Used by the tests (testing.ts, off-screen) and by the agent
// chat's sandbox (ui/agent/app-session.ts, in its preview).

import type { BankModule } from "../../shared/modules";
import type { SourceInfo } from "../../shared/stack";
import { composeBlock, locateAppError, type AppErrorReport } from "./block-doc";
import { appSandboxUrl } from "./blocks";
import { blockEntry, blockMode, GLOBAL, requireBlock, type Block, type Component, type BlockMode, type Scope, type Workflow } from "./model";
import type { TestSession } from "./test-api";

const APP_LOAD_TIMEOUT_MS = 10_000;
const DOM_TIMEOUT_MS = 15_000;

interface RunningApp {
  frame: HTMLIFrameElement;
  scope: Scope;
  mode: BlockMode;
  sources: ReadonlyMap<string, SourceInfo>;
  /** The composed document, sent when the sandbox page is ready. */
  html: string;
  loaded: Promise<void>;
  markLoaded: () => void;
  cmds: Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  result: { output?: unknown; fail?: string } | null;
  onResult: Array<() => void>;
}

export interface AppFrameHost {
  get(): Workflow;
  /** The workflow's active modules with their code. */
  modules(): Promise<BankModule[]>;
  /** The api calls and errors of the block that runs go here. */
  session(): TestSession;
  /** Where the frame shows; absent: off-screen. */
  mount?: HTMLElement;
  /** An error, a log line or the end of the block came in. */
  changed?(): void;
}

export class AppFrame {
  private app: RunningApp | null = null;
  private counter = 0;
  private listener = (ev: MessageEvent) => this.onMessage(ev);

  constructor(private host: AppFrameHost) {}

  /** Start hearing from frames; dispose() ends it. */
  listen() {
    window.addEventListener("message", this.listener);
  }

  dispose() {
    this.close();
    window.removeEventListener("message", this.listener);
  }

  /** The block that runs, if one does. */
  get running(): { scope: Scope; mode: BlockMode; ended: boolean; result: RunningApp["result"] } | null {
    return this.app && { scope: this.app.scope, mode: this.app.mode, ended: !!this.app.result, result: this.app.result };
  }

  /** Run a block; with `page`, show that html component of the scope `ref` instead. */
  async open(ref: string, input: unknown, page?: Component): Promise<{ block: string; runs: string; mode: BlockMode; missing: string[] }> {
    const wf = this.host.get();
    // A global component has no block: it sees what every block sees.
    const block = page && ref === GLOBAL ? ({ id: GLOBAL, title: page.name, mode: "live", components: [] } as unknown as Block) : requireBlock(wf, ref);
    if (!page && !blockEntry(block)) throw new Error(`Block "${block.title}" has nothing to run: give it a private index.html (a UI) or main.js (code)`);
    const composed = composeBlock(wf, block, await this.host.modules(), { input: input === undefined ? null : input, running: true }, { test: true, page });
    if (!composed) throw new Error(`Block "${block.title}" has nothing to run`);
    this.close();
    const session = this.host.session();
    if (composed.missing.length) session.log(`[warn] not found as components: ${composed.missing.join(", ")}`);
    const frame = document.createElement("iframe");
    frame.src = appSandboxUrl();
    if (this.host.mount) {
      frame.title = `Preview of ${block.title}`;
      frame.className = "ag-preview-frame";
    } else {
      frame.title = "App test block";
      // Off-screen but laid out, so sizes and visibility mean what they do for the user.
      frame.style.cssText = "position:fixed;left:-12000px;top:0;width:1024px;height:768px;border:0;visibility:visible";
      frame.setAttribute("aria-hidden", "true");
    }
    let markLoaded!: () => void;
    const loaded = new Promise<void>((r) => (markLoaded = r));
    const app: RunningApp = { frame, scope: block.id, mode: blockMode(block), sources: composed.sources, html: composed.html, loaded, markLoaded, cmds: new Map(), result: null, onResult: [] };
    this.app = app;
    (this.host.mount ?? document.body).append(frame);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      app.loaded,
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The block did not finish loading within ${APP_LOAD_TIMEOUT_MS / 1000} s${session.appErrors.length ? `:\n${session.appErrors.join("\n")}` : ""}`)), APP_LOAD_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    // Scripts that start on load get a moment to run.
    await new Promise((r) => setTimeout(r, 50));
    return { block: block.title, runs: composed.entry, mode: app.mode, missing: composed.missing };
  }

  private need(what: string): RunningApp {
    if (!this.app) throw new Error(`Run the block first: ${what}`);
    return this.app;
  }

  /** Write the variable (faked unless writes are real) and tell the block, as a Work card does. */
  async setInput(name: string, value: unknown): Promise<unknown> {
    const app = this.need("await t.block() before t.setInput()");
    const v = await this.host.session().handler(app.scope)("vars.set", [name, value]);
    app.frame.contentWindow?.postMessage({ type: "api-event", kind: "vars", name, value: v }, "*");
    return v;
  }

  output(name: string): Promise<unknown> {
    const app = this.need("await t.block() before t.output()");
    return this.host.session().handler(app.scope)("vars.get", [name]);
  }

  close() {
    const app = this.app;
    if (!app) return;
    this.app = null;
    for (const c of app.cmds.values()) c.reject(new Error("The app was closed"));
    app.frame.remove();
  }

  async dom(cmd: string, args: unknown[]): Promise<unknown> {
    const app = this.need(`await t.block() before t.${cmd}()`);
    const id = `c${++this.counter}`;
    const wait = cmd === "waitFor" ? Number((args[1] as { timeout?: unknown } | undefined)?.timeout ?? 5000) + 5000 : DOM_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        app.cmds.delete(id);
        reject(new Error(`t.${cmd} got no answer from the app within ${Math.round(wait / 1000)} s (is a script stuck in a loop?)`));
      }, wait);
      app.cmds.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      app.frame.contentWindow?.postMessage({ type: "test-cmd", id, cmd, args }, "*");
    });
  }

  async waitDone(ms: number): Promise<unknown> {
    const app = this.need("await t.block() before t.done()");
    if (app.mode === "live") throw new Error("t.done() is for once blocks: a live block runs until it is stopped; check its outputs with t.output(name)");
    if (!app.result) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`The block did not end (api.done / fail, or main.js returning) within ${ms} ms`)), ms);
        app.onResult.push(() => (clearTimeout(timer), resolve()));
      });
    }
    const r = app.result!;
    if (r.fail !== undefined) throw new Error(`The block failed: ${r.fail}`);
    return r.output ?? null;
  }

  private onMessage(ev: MessageEvent) {
    const app = this.app;
    if (!app || ev.source !== app.frame.contentWindow) return;
    const m = ev.data as { type?: string; id?: string; callId?: string; method?: string; args?: unknown[]; result?: unknown; error?: string; level?: string; text?: string; output?: unknown; message?: string; stack?: string; blockId?: string };
    const session = this.host.session();
    switch (m?.type) {
      case "app-sandbox-ready":
        app.frame.contentWindow?.postMessage({ type: "render", html: app.html }, "*");
        return;
      case "app-loaded":
        app.markLoaded();
        return;
      case "app-error": {
        const located = locateAppError(ev.data as AppErrorReport, app.sources);
        if (session.appErrors.length < 20 && !session.appErrors.includes(located)) session.appErrors.push(located);
        this.host.changed?.();
        return;
      }
      case "app-console":
        session.log(`[${m.level ?? "log"}] ${m.text ?? ""}`);
        this.host.changed?.();
        return;
      case "test-result": {
        const c = m.id ? app.cmds.get(m.id) : undefined;
        if (!c) return;
        app.cmds.delete(m.id!);
        if (m.error !== undefined) c.reject(new Error(m.error));
        else c.resolve(m.result);
        return;
      }
      case "block-done":
      case "block-fail":
        if (m.blockId !== app.scope || app.result) return;
        app.result = m.type === "block-done" ? { output: m.output ?? null } : { fail: m.stack ? locateAppError({ message: String(m.message ?? ""), stack: m.stack }, app.sources) : String(m.message ?? "") };
        app.onResult.splice(0).forEach((f) => f());
        this.host.changed?.();
        return;
      case "app-api": {
        if (!m.callId) return;
        const reply = (msg: object) => app.frame.contentWindow?.postMessage({ type: "app-api-result", callId: m.callId, ...msg }, "*");
        const method = String(m.method);
        session.handler(app.scope)(method, Array.isArray(m.args) ? m.args : []).then(
          (result) => {
            reply({ result: result ?? null });
            if (method === "log") this.host.changed?.();
            // The block's own writes reach its watchers, as they would for real.
            if (method === "vars.set") app.frame.contentWindow?.postMessage({ type: "api-event", kind: "vars", name: String(m.args?.[0] ?? ""), value: result ?? null }, "*");
            if (method === "data.set") app.frame.contentWindow?.postMessage({ type: "api-event", kind: "data", name: String(m.args?.[0] ?? "") }, "*");
          },
          (e: Error) => reply({ error: e.message }),
        );
        return;
      }
    }
  }
}
