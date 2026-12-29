// The sandbox of an app's agent chat: runs the app's blocks and tests for a local agent, and answers its
// tool calls. Blocks run only in ui/app-sandbox.html, shown in the page's preview, with the api of a
// TestSession: AI model calls are real (counted, and asked about past a limit); tabs, tools and saved
// data are faked unless the user allows them for that run. The app's auto-run switch doesn't count here.

import type { BankModule } from "../../shared/modules";
import { AppFrame } from "../workflow/app-frame";
import { blobToDataUrl, toBlob } from "../workflow/data-files";
import { GLOBAL, type Component, type Scope, type Workflow } from "../workflow/model";
import type { Runtime } from "../workflow/runtime";
import { REAL_KINDS, TestSession, type RealKind } from "../workflow/test-api";
import { TestRunner, type TestHost } from "../workflow/testing";
import { diffText, listFiles, replaceOnce, searchFiles, type AppFs, type Applied, type Change } from "./app-fs";
import { ACTIONS } from "./app-tools";
import type { ToolAnswer } from "./client";

type Args = Record<string, unknown>;

const LLM_PER_MIN = 30;
const LLM_PER_TURN = 50;

const REAL_TEXT: Record<RealKind, string> = {
  tabs: "open and use browser tabs",
  tool: "run the extension's tools",
  writes: "change the app's saved data",
  llm: "call AI models",
};

export interface AppSessionHost {
  fs: AppFs;
  runtime: Runtime;
  get(): Workflow;
  modules(): Promise<BankModule[]>;
  /** Bring the page's copy of the app up to date with what is stored, and store its own edits. */
  sync(): Promise<void>;
  /** The preview's box for the frame. */
  mount: HTMLElement;
  /** The box for what the user picks to see there. */
  viewMount: HTMLElement;
  /** What the user picked ended, failed or logged something. */
  viewChanged(): void;
  /** Ask the user, in the chat. */
  ask(text: string, yes: string): Promise<boolean>;
  /** The preview shows `title` now. */
  showing(title: string): void;
}

/** A CSS selector, or the visible text of a control. "text=…" always means text. */
export function asTarget(v: unknown): unknown {
  if (typeof v !== "string" || !v) return undefined;
  if (v.startsWith("text=")) return { text: v.slice(5) };
  const tag = /^([a-z][\w-]*)/.exec(v)?.[1];
  const known = tag !== undefined && (tag.includes("-") || !(document.createElement(tag) instanceof HTMLUnknownElement));
  if (!known && !/^[#.[*:]/.test(v)) return { text: v };
  try {
    document.createDocumentFragment().querySelector(v);
    return v;
  } catch {
    return { text: v };
  }
}

/** Advice written for test files, as an agent running the app can follow it. */
export const forAgent = (text: string) =>
  text
    .replace(/(?:Add t\.mock\.\w+\([^]*?\) before it, or |Use )t\.real\("(\w+)"\)[^.\n]*/g, 'Call run_app with real: ["$1"] to ask the user to allow it')
    .replace(/, which a test doesn't have\. Add t\.mock\.page\([^\n]*?before it/g, ", which the sandbox doesn't have: test it with t.mock.page in a *.test.js file");

export class AppSession {
  private frame: AppFrame;
  private session: TestSession;
  private tests: TestRunner | null = null;
  /** What the user picked in the preview: a frame and a session of its own, apart from the agent's run. */
  private viewFrame: AppFrame;
  private viewSession: TestSession;
  private viewError = "";
  /** Counts what the user picked: an earlier pick that finishes loading later is dropped. */
  private views = 0;
  private viewing = false;
  /** Counts runs: an answer the user gives after the next one started no longer counts. */
  private run = 0;
  private calls: number[] = [];
  private left = LLM_PER_TURN;
  private more: Promise<boolean> | null = null;
  private pending = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private host: AppSessionHost) {
    this.session = this.newSession();
    this.viewSession = this.newViewSession();
    this.frame = new AppFrame({ get: () => host.get(), modules: () => host.modules(), session: () => this.session, mount: host.mount });
    this.frame.listen();
    this.viewFrame = new AppFrame({ get: () => host.get(), modules: () => host.modules(), session: () => this.viewSession, mount: host.viewMount, changed: () => host.viewChanged() });
    this.viewFrame.listen();
  }

  // ---- What the user looks at ------------------------------------------------------

  /** Run a block, or show an html component, for the user. The same sandbox as the agent's: tabs, tools and saved data are faked. */
  view(scope: Scope, page?: Component) {
    const mine = ++this.views;
    this.viewing = true;
    this.viewError = "";
    this.viewFrame.close();
    this.viewSession = this.newViewSession();
    const open = this.host.get().untrusted ? Promise.reject(new Error("This app has imported code that isn't allowed yet: click Allow scripts first.")) : this.viewFrame.open(scope, undefined, page);
    void open.then(() => {}, (e: Error) => {
      if (mine === this.views) this.viewError = e.message;
    }).then(() => {
      if (!this.viewing) this.viewFrame.close();
      else if (mine === this.views) this.host.viewChanged();
    });
  }

  closeView() {
    this.views++;
    this.viewing = false;
    this.viewFrame.close();
  }

  /** Errors, the output and the last log lines of what the user looks at. */
  viewReport(): string {
    const { viewSession: s, viewError } = this;
    const result = this.viewFrame.running?.result;
    return [
      ...new Set([viewError, ...s.appErrors, result?.fail ?? ""].filter(Boolean)),
      ...(result && result.fail === undefined ? [`Finished. Output: ${cut(JSON.stringify(result.output) ?? "null", 2000)}`] : []),
      ...s.logs.slice(-5).map((l) => cut(l, 300)),
    ].join("\n");
  }

  private newViewSession(): TestSession {
    const mine = this.views;
    return this.newSession(() => mine === this.views, false);
  }

  /** A new turn of the agent: its own count of model calls. */
  newTurn() {
    this.left = LLM_PER_TURN;
  }

  /** The turn ended or was stopped: its tests end too. The previewed block stays for the user. */
  endTurn() {
    this.tests?.dispose();
    this.tests = null;
  }

  close() {
    this.run++;
    this.endTurn();
    this.frame.dispose();
    this.closeView();
    this.viewFrame.dispose();
  }

  // ---- The sandbox ---------------------------------------------------------------

  /** Before a real model call: at most so many a minute, and a question past the turn's limit. */
  private async meter() {
    if (this.left <= 0) {
      this.more ??= this.host.ask(`The app has made ${LLM_PER_TURN} AI model calls since the last message or question. They use your quota or cost money. Allow ${LLM_PER_TURN} more?`, "Allow").finally(() => (this.more = null));
      if (!(await this.more)) throw new Error("The user stopped the app's AI model calls for now");
      if (this.left <= 0) this.left = LLM_PER_TURN;
    }
    this.left--;
    for (;;) {
      const now = Date.now();
      this.calls = this.calls.filter((t) => now - t < 60_000);
      if (this.calls.length < LLM_PER_MIN) break;
      await new Promise((r) => setTimeout(r, 60_000 - (now - this.calls[0])));
    }
    this.calls.push(Date.now());
  }

  /** The app's real api, with its model calls counted. */
  private handler: TestHost["runtime"]["handler"] = (scope, log, opts) => this.metered(scope, log, opts, true);

  /** `agent`: its run, so its reports count the calls still running. */
  private metered(...[scope, log, opts, agent]: [...Parameters<TestHost["runtime"]["handler"]>, boolean]): ReturnType<TestHost["runtime"]["handler"]> {
    const real = this.host.runtime.handler(scope, log, opts);
    return async (method, args) => {
      if (method !== "llm") return real(method, args);
      await this.meter();
      if (agent) this.pending++;
      try {
        return await real(method, args);
      } finally {
        if (agent) this.pending--;
      }
    };
  }

  private get runtime(): TestHost["runtime"] {
    const { runtime } = this.host;
    return { handler: this.handler, moduleTools: runtime.moduleTools, checkLlm: (s, i) => runtime.checkLlm(s, i) };
  }

  private async allow(kinds: RealKind[], what: string): Promise<boolean> {
    // Model calls are allowed here, within the limits above.
    const asked = kinds.filter((k) => k !== "llm");
    return !asked.length || this.host.ask(`The agent wants ${what} to ${asked.map((k) => REAL_TEXT[k]).join(", and to ")} for real, not in the sandbox. Allow it for this run?`, "Allow");
  }

  private newSession(current?: () => boolean, agent = true): TestSession {
    const run = this.run;
    const alive = current ?? (() => run === this.run);
    const s: TestSession = new TestSession({
      real: (scope, method, args) => {
        if (!alive()) throw new Error("This run has ended");
        return this.metered(scope, (line) => s.log(line), { running: true, ...(scope === GLOBAL ? {} : { blockId: scope }) }, agent)(method, args);
      },
      moduleTool: (name, args) => this.host.runtime.moduleTools.run(this.host.get(), name, args),
      confirmReal: (kinds) => this.allow(kinds, "this run"),
      toBlob,
      blobToDataUrl,
      checkLlm: (scope, input) => this.host.runtime.checkLlm(scope, input),
    }, new Set<RealKind>(["llm"]));
    return s;
  }

  // ---- The agent's tools -----------------------------------------------------------

  /** One call at a time, in order. `show` puts more in the call's card than the agent gets. */
  tool(name: string, args: Args, show: (text: string) => void): Promise<ToolAnswer> {
    const next = this.queue.then(() => this.answer(name, args, show));
    this.queue = next.catch(() => {});
    return next;
  }

  private async answer(name: string, a: Args, show: (text: string) => void): Promise<ToolAnswer> {
    const { fs } = this.host;
    const ok = (text: string): ToolAnswer => ({ text, isError: false });
    await this.host.sync();
    switch (name) {
      case "list_files":
        return ok(listFiles(await fs.files()));
      case "read_file":
        return ok(await fs.read(a.path, num(a.from_line), num(a.lines)));
      case "search_files":
        return ok(searchFiles(await fs.files(), a.query));
      case "edit_file":
        return ok(await this.write(show, (files) => {
          const path = String(a.path ?? "").trim().replace(/^(\.\/)+/, "");
          const text = files.texts.get(path);
          if (text === undefined) throw new Error(`${path} doesn't exist. list_files shows the app's files; write_files creates new ones`);
          if (typeof a.old_text !== "string" || typeof a.new_text !== "string") throw new Error("old_text and new_text must be text");
          return [{ path, content: replaceOnce(text, a.old_text, a.new_text, path) }];
        }));
      case "write_files": {
        if (!Array.isArray(a.files)) throw new Error('files must be a list of { path, content } or { path, delete: true }');
        const changes = a.files.map((f: Args): Change => (f?.delete === true ? { path: String(f.path ?? ""), delete: true } : { path: String(f?.path ?? ""), content: f?.content as string }));
        return ok(await this.write(show, () => changes));
      }
      case "run_app":
        return ok(await this.runApp(a));
      case "app_action":
        return ok(await this.action(a));
      case "run_tests":
        return ok(await this.runTests(a));
    }
    throw new Error(`Unknown tool ${name}`);
  }

  private async write(show: (text: string) => void, make: Parameters<AppFs["write"]>[0]): Promise<string> {
    const r: Applied = await this.host.fs.write(make);
    await this.host.sync();
    show(r.edited.map(diffText).join("\n\n"));
    const off = r.switchedOff.length ? `\nSwitched off on websites, because the code changed: ${r.switchedOff.join(", ")}. Tell the user: only they can switch it on again.` : "";
    return `Saved: ${r.edited.map((e) => `${e.path}${e.after === undefined ? " (deleted)" : ""}`).join(", ")}${off}`;
  }

  private async runApp(a: Args): Promise<string> {
    const ref = String(a.block ?? "");
    if (!ref) throw new Error("Name the block to run: its folder under blocks/");
    const id = await this.host.fs.blockId(ref);
    const kinds = Array.isArray(a.real) ? a.real.map(String).filter((k): k is RealKind => (REAL_KINDS as readonly string[]).includes(k)) : [];
    this.frame.close();
    const run = ++this.run;
    const session = this.newSession();
    // Asks for each kind; the error says the user declined.
    if (kinds.length) await session.allowReal(kinds).catch((e: Error) => {
      throw new Error(e.message.replace(" in tests", ""));
    });
    if (run !== this.run) throw new Error("Another run started");
    this.session = session;
    try {
      const opened = await this.frame.open(id, a.input);
      this.host.showing(opened.block);
    } catch (e) {
      throw new Error(forAgent([(e as Error).message, ...session.logs.slice(-10)].join("\n")));
    }
    // What starts on load gets a moment to draw, or to fail.
    await new Promise((r) => setTimeout(r, 400));
    return this.report(true);
  }

  private async report(ui: boolean): Promise<string> {
    const r = this.frame.running;
    if (!r) return "No block is running. Use run_app first.";
    const { session } = this;
    const title = this.host.get().blocks.find((b) => b.id === r.scope)?.title ?? r.scope;
    const lines = [`Block ${JSON.stringify(title)}: ${r.ended ? "ended" : r.mode === "live" ? "running (live)" : "running (it hasn't finished yet)"}`];
    if (r.ended) lines.push(await this.frame.waitDone(100).then((v) => `Output: ${cut(JSON.stringify(v), 4000)}`, (e: Error) => e.message));
    lines.push(session.appErrors.length ? `Errors:\n${session.appErrors.join("\n")}` : "Errors: none");
    if (session.logs.length) lines.push(`Logs:\n${session.logs.slice(-30).map((l) => cut(l, 500)).join("\n")}`);
    const calls = session.calls.slice(-15).map((c) => `${c.method} ${c.args}${c.mocked && !["data.get", "vars.get", "vars.list", "files.get", "files.list", "files.dataUrl"].includes(c.method) ? " (faked)" : ""}`);
    if (calls.length) lines.push(`Calls it made:\n${calls.join("\n")}`);
    if (this.pending) lines.push(`${this.pending} AI model call${this.pending > 1 ? "s are" : " is"} still running: use app_action wait_for or wait_done, then look again.`);
    if (ui) lines.push(`UI:\n${await this.frame.dom("outline", []).then(String, (e: Error) => e.message)}`);
    return forAgent(lines.join("\n\n"));
  }

  private async action(a: Args): Promise<string> {
    const action = String(a.action) as (typeof ACTIONS)[number];
    if (!ACTIONS.includes(action)) throw new Error(`action is one of ${ACTIONS.join(", ")}`);
    if (action === "status") return this.report(false);
    if (!this.frame.running) throw new Error("No block is running: use run_app first");
    const before = this.session.appErrors.length;
    const target = asTarget(a.target);
    const need = () => {
      if (target === undefined) throw new Error(`${action} needs a target: a CSS selector or the visible text of a control`);
      return target;
    };
    const variable = () => {
      if (typeof a.name !== "string" || !a.name) throw new Error(`${action} needs name: the variable`);
      return a.name;
    };
    const dom = (cmd: string, ...args: unknown[]) => this.frame.dom(cmd, args);
    let out: unknown = "Done";
    switch (action) {
      case "click": await dom("click", need()); break;
      case "type": await dom("type", need(), String(a.text ?? "")); break;
      case "select": await dom("select", need(), String(a.text ?? a.value ?? "")); break;
      case "check": await dom("check", need(), a.value !== false); break;
      case "press": await dom("press", String(a.text ?? "Enter"), target ?? null); break;
      case "wait_for": await dom("waitFor", need(), { timeout: num(a.timeout_ms) ?? 10_000 }); out = "It is there"; break;
      case "outline": out = await dom("outline", target ?? null); break;
      case "text": out = await dom("text", target ?? null); break;
      case "html": out = await dom("html", target ?? null); break;
      case "value": out = await dom("value", need()); break;
      case "set_input": out = await this.frame.setInput(variable(), a.value === undefined ? null : a.value); break;
      case "get_output": out = await this.frame.output(variable()); break;
      case "wait_done": out = await this.frame.waitDone(num(a.timeout_ms) ?? 60_000); break;
    }
    // What the action set off gets a moment to fail.
    if (["click", "type", "select", "check", "press", "set_input"].includes(action)) await new Promise((r) => setTimeout(r, 150));
    const errors = this.session.appErrors.slice(before);
    return forAgent([typeof out === "string" ? out : JSON.stringify(out), ...(errors.length ? [`New errors:\n${errors.join("\n")}`] : [])].join("\n\n"));
  }

  private async runTests(a: Args): Promise<string> {
    const scope = typeof a.block === "string" && a.block ? await this.host.fs.blockId(a.block) : GLOBAL;
    if (scope !== GLOBAL && !this.host.get().blocks.some((b) => b.id === scope)) throw new Error(`No block "${String(a.block)}"`);
    const tests = (this.tests = new TestRunner({ get: () => this.host.get(), runtime: this.runtime, modules: () => this.host.modules(), confirmReal: (kinds) => this.allow(kinds, "the tests") }));
    try {
      const file = typeof a.file === "string" && a.file ? a.file.split("/").pop() : undefined;
      return JSON.stringify(await tests.run({ scope, ...(file ? { file } : {}), ...(typeof a.name === "string" && a.name ? { name: a.name } : {}) }), null, 1);
    } finally {
      if (this.tests === tests) this.tests = null;
    }
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
