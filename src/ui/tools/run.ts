// Runs registry tools for the playground and workflow pages: built-ins in this page, custom tools
// in the sandbox page (ui/tool-sandbox.html: opaque origin, no extension APIs), each after the
// enabled and "ask before running" checks. Workflow step scripts run in their own Sandbox.

import { findBuiltin, type ToolContext } from "./builtin";
import { registryTools } from "./meta";
import { getTool, type ToolRecord } from "./registry";

type Args = Record<string, unknown>;

export interface RunOptions {
  /** Ask the user to approve a run; false declines it. */
  confirm(rec: ToolRecord, args: Args): Promise<boolean>;
  webSearch(args: Args): Promise<unknown>;
  /** The tab browser tools use when a call names none (a workflow run's current tab). */
  defaultTabId?: () => number | undefined;
  /** The open workflow, for the workflow tools (workflow page only). */
  workflow?: ToolContext["workflow"];
  /** Refuse tools in these groups (step scripts can't run workflow tools). */
  denyGroups?: string[];
}

/** Custom tools calling tools calling tools: stop before it loops. */
const MAX_DEPTH = 4;
const SANDBOX_TIMEOUT_MS = 30_000;

/** Run a tool and return its result as text for the model. Throws if it can't or mustn't run. */
export async function runTool(name: string, args: Args, opts: RunOptions, depth = 0): Promise<string> {
  return (await runToolWithValue(name, args, opts, depth)).text;
}

/** runTool, also returning the tool's value before it became text (the playground shows images from it). */
export async function runToolWithValue(name: string, args: Args, opts: RunOptions, depth = 0): Promise<{ text: string; value: unknown }> {
  if (depth > MAX_DEPTH) throw new Error("Too many nested tool calls");
  const rec = await getTool(name);
  if (!rec?.enabled) throw new Error(`Tool "${name}" is not enabled`);
  if (opts.denyGroups?.includes(rec.group)) throw new Error(`Tool "${name}" can't be used here`);
  if (rec.group === "browser" && args.tabId == null) {
    const tabId = opts.defaultTabId?.();
    if (tabId != null) args = { ...args, tabId };
  }
  if (rec.confirm && !(await opts.confirm(rec, args))) throw new Error("The user declined to run this tool");
  let value: unknown;
  if (rec.kind === "builtin") {
    const b = findBuiltin(name);
    if (!b) throw new Error(`Built-in tool "${name}" has no implementation`);
    const ctx: ToolContext = { webSearch: opts.webSearch, registry: registryTools, ...(opts.workflow ? { workflow: opts.workflow } : {}) };
    value = await b.run(args, ctx);
  } else {
    value = await runInSandbox(rec.code ?? "", args, (n, a) => runTool(n, a, opts, depth + 1), rec.name);
  }
  return { text: typeof value === "string" ? value : (JSON.stringify(value) ?? "null"), value };
}

// ---- Sandbox ------------------------------------------------------------------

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
}

/** One hidden sandbox iframe. reset() throws away the frame (and any code still running in it). */
export class Sandbox {
  private frame: HTMLIFrameElement | null = null;
  private ready: Promise<Window> | null = null;
  private runs = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; handle: ApiHandler }>();
  private counter = 0;
  private listener = (ev: MessageEvent) => this.onMessage(ev);

  private window(): Promise<Window> {
    return (this.ready ??= new Promise((resolve, reject) => {
      const frame = (this.frame = document.createElement("iframe"));
      frame.src = chrome.runtime.getURL("ui/tool-sandbox.html");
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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.runs.delete(id);
        reject(new Error(`Code did not finish within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.runs.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
        handle: opts.handle,
      });
      // The sandbox's origin is opaque, so "*" is the only target that reaches it; it holds no secrets.
      win.postMessage({ type: "run", id, code, args, methods: opts.methods ?? [], values: opts.values ?? {}, ...(opts.name ? { name: opts.name } : {}) }, "*");
    });
  }

  /** Stop everything: pending runs reject and the frame is replaced on next use. */
  reset(reason = "Stopped") {
    for (const r of this.runs.values()) r.reject(Object.assign(new Error(reason), { name: "AbortError" }));
    this.runs.clear();
    this.frame?.remove();
    this.frame = null;
    this.ready = null;
    window.removeEventListener("message", this.listener);
  }
}

const shared = new Sandbox();

/** Run a custom tool's code in the sandbox page; `callTool` serves its api.callTool(). */
export function runInSandbox(code: string, args: Args, callTool: (name: string, args: Args) => Promise<string>, name?: string): Promise<unknown> {
  return shared.run(code, args, {
    name,
    handle: async (method, a) => {
      if (method !== "callTool") throw new Error(`api.${method} is not available here`);
      return callTool(String(a[0]), (a[1] ?? {}) as Args);
    },
  });
}
