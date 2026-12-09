// App steps (a step with its own index.html): running the step shows its app, which does the
// step's work with the user and ends it with workflowApi.step.done(output) / fail(message).
// runAppStep() moves the run between surfaces: the canvas side panel (or the whole page, "full")
// and the app in its own browser tab (ui/app.html?run=<token>). The canvas always owns the run:
// a tab forwards its app's workflowApi calls here over a BroadcastChannel and gets the results back.

import { isAppSize, type AppSize } from "./model";

/** What a step's app needs to run as the step. */
export interface AppStepRun {
  step: { id: string; title: string; input: unknown };
  size: AppSize;
  /** Serves the app's workflowApi calls, with the step-only methods (tool, tabs…). */
  handle: (method: string, args: unknown[]) => Promise<unknown>;
}

export interface AppRunEvents {
  done(output: unknown): void;
  fail(message: string): void;
  /** The user cancelled the step. */
  cancel(): void;
  resize(size: AppSize): void;
}

/** Where a running app is shown: the panel (sizes panel and full) or its own tab. */
export interface AppSurface {
  start(run: AppStepRun, events: AppRunEvents): void | Promise<void>;
  /** The size changed but the surface didn't (panel ↔ full). */
  resize?(size: AppSize): void;
  end(): void;
}

const abortError = (message: string) => Object.assign(new Error(message), { name: "AbortError" });

/** Show the step's app until it ends the step; resolves with its output. Abort = Stop. */
export function runAppStep(run: AppStepRun, signal: AbortSignal, surfaces: { panel: AppSurface; tab: AppSurface }): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let current: AppSurface | null = null;
    let gen = 0;
    let over = false;
    const finish = (settle: () => void) => {
      if (over) return;
      over = true;
      signal.removeEventListener("abort", onAbort);
      current?.end();
      current = null;
      settle();
    };
    const show = (size: AppSize) => {
      const next = size === "tab" ? surfaces.tab : surfaces.panel;
      if (next === current) {
        next.resize?.(size);
        return;
      }
      current?.end();
      current = next;
      const g = ++gen;
      // Events from a surface the run already left are ignored.
      const live = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => {
        if (g === gen && !over) fn(...a);
      };
      const events: AppRunEvents = {
        done: live((output: unknown) => finish(() => resolve(output))),
        fail: live((message: string) => finish(() => reject(new Error(message || "The app failed")))),
        cancel: live(() => finish(() => reject(abortError("The user cancelled the step")))),
        resize: live((s: AppSize) => show(isAppSize(s) ? s : "panel")),
      };
      Promise.resolve()
        .then(() => next.start({ ...run, size }, events))
        .catch((e: Error) => {
          if (g !== gen || over) return;
          // A tab that can't open falls back to the panel.
          if (size === "tab") show("panel");
          else events.fail(e.message);
        });
    };
    const onAbort = () => finish(() => reject(abortError("Stopped")));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort);
    show(isAppSize(run.size) ? run.size : "panel");
  });
}

// ---- The app in its own tab ---------------------------------------------------------

/** Messages on the `workflow-run:<workflow id>` channel, all tagged with the run's token. */
export type ChannelMessage =
  | { type: "hello"; token: string }
  | { type: "run"; token: string; step: AppStepRun["step"] | null }
  | { type: "api"; token: string; callId: string; method: string; args: unknown[] }
  | { type: "api-result"; token: string; callId: string; result?: unknown; error?: string }
  | { type: "done"; token: string; output: unknown }
  | { type: "fail"; token: string; message: string }
  | { type: "cancel"; token: string }
  | { type: "resize"; token: string; size: AppSize };

export const runChannelName = (wfId: string) => `workflow-run:${wfId}`;

const newToken = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Canvas side: opens the step's app in a tab and serves it over the channel. */
export class TabSurface implements AppSurface {
  private channel: BroadcastChannel | null = null;
  private token = "";
  private tabId: number | undefined;
  private onRemoved = (id: number) => {
    if (id !== this.tabId) return;
    this.tabId = undefined;
    // The user closed the tab mid-run: the app goes back to the panel.
    this.closedTab?.();
  };
  private closedTab: (() => void) | null = null;

  constructor(
    private wfId: () => string,
    private deps: { open(scope: string, token: string): Promise<number | undefined>; close(tabId: number): void },
  ) {}

  async start(run: AppStepRun, events: AppRunEvents) {
    this.end();
    const token = (this.token = newToken());
    const channel = (this.channel = new BroadcastChannel(runChannelName(this.wfId())));
    const post = (m: ChannelMessage) => channel.postMessage(m);
    channel.onmessage = (ev: MessageEvent<ChannelMessage>) => {
      const m = ev.data;
      if (!m || m.token !== token) return;
      switch (m.type) {
        case "hello":
          return post({ type: "run", token, step: run.step });
        case "api":
          return void run.handle(String(m.method), Array.isArray(m.args) ? m.args : []).then(
            (result) => post({ type: "api-result", token, callId: m.callId, result: result ?? null }),
            (e: Error) => post({ type: "api-result", token, callId: m.callId, error: e?.message ?? String(e) }),
          );
        case "done":
          return events.done(m.output);
        case "fail":
          return events.fail(String(m.message ?? ""));
        case "cancel":
          return events.cancel();
        case "resize":
          return events.resize(m.size);
      }
    };
    this.closedTab = () => events.resize("panel");
    chrome.tabs.onRemoved.addListener(this.onRemoved);
    const id = await this.deps.open(run.step.id, token);
    if (id === undefined) throw new Error("Chrome did not open the tab");
    if (this.token === token) this.tabId = id;
    else this.deps.close(id);
  }

  end() {
    if (!this.channel) return;
    this.channel.postMessage({ type: "run", token: this.token, step: null } satisfies ChannelMessage);
    this.channel.close();
    this.channel = null;
    this.token = "";
    this.closedTab = null;
    chrome.tabs.onRemoved.removeListener(this.onRemoved);
    if (this.tabId !== undefined) this.deps.close(this.tabId);
    this.tabId = undefined;
  }
}
