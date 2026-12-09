// Workflow tests: script components named *.test.js, run by the workflow LLM's run_tests tool and
// the Run tab's Run tests button. A test file runs in the tool sandbox with the harness library
// (test-harness.ts: test / describe / expect / t); its t.* calls come here as api.test.* methods.
// t.app() renders an app in an off-screen app-sandbox frame with the test agent (test-agent.ts)
// that clicks, types and reads it; t.step() runs a step script in a second sandbox; both get the
// fake api of test-api.ts. Every error comes back with the component, line and source line.

import { Sandbox } from "../../shared/sandbox";
import type { BankModule, SandboxLib } from "../../shared/modules";
import { composeApp, locateAppError, type AppErrorReport, type AppStepInfo } from "./app";
import { blobToDataUrl, toBlob } from "./data-files";
import { findStep, GLOBAL, isAppStep, isTestName, requireStep, resolveComponent, scopeComponents, scopeLabel, type Scope, type Workflow } from "./model";
import { STEP_METHODS, type Runtime } from "./runtime";
import { TestSession, type RealKind, type TestSessionHost } from "./test-api";
import { TEST_HARNESS_SCRIPT } from "./test-harness";
import type { SourceInfo } from "../../shared/stack";

const FILE_TIMEOUT_MS = 5 * 60_000;
const RUN_TIMEOUT_MS = 5 * 60_000;
const STEP_SCRIPT_TIMEOUT_MS = 60_000;
const APP_LOAD_TIMEOUT_MS = 10_000;
const DOM_TIMEOUT_MS = 15_000;

const HARNESS_LIB: SandboxLib = { key: `wf-test-harness:${TEST_HARNESS_SCRIPT.length}`, name: "test-harness", files: [TEST_HARNESS_SCRIPT], global: "__wfTest" };

const TEST_METHODS = ["test.begin", "test.end", "test.mock", "test.real", "test.calls", "test.writes", "test.appErrors", "test.app", "test.dom", "test.done", "test.step", "test.tool"];

export interface TestHost {
  get(): Workflow;
  runtime: Runtime;
  /** The workflow's active modules with their code (preloaded in apps). */
  modules(): Promise<BankModule[]>;
  /** Ask the user before tests make real calls (auto-run answers yes). */
  confirmReal(kinds: RealKind[]): Promise<boolean>;
}

export interface TestOptions {
  /** "global" runs the global tests and every step's; a step runs its own. */
  scope: Scope;
  /** One test file (name). */
  file?: string;
  /** Only tests whose name contains this. */
  name?: string;
  /** Test code to run once without saving it (as if it were a test file in `scope`). */
  code?: string;
}

export interface TestResult {
  file: string;
  scope: string;
  name: string;
  status: "pass" | "fail" | "error";
  ms: number;
  error?: string;
  appErrors?: string[];
  logs?: string[];
}

export interface TestReport {
  passed: number;
  failed: number;
  total: number;
  results: TestResult[];
}

interface TestFile {
  file: string;
  scope: Scope;
  code: string;
}

/** The test files a run covers. */
export function testFiles(wf: Workflow, opts: TestOptions): TestFile[] {
  if (opts.code !== undefined) {
    const file = opts.file && isTestName(opts.file) ? opts.file : "inline.test.js";
    return [{ file, scope: opts.scope, code: opts.code }];
  }
  const scopes = opts.scope === GLOBAL ? [GLOBAL, ...wf.steps.map((s) => s.id)] : [opts.scope];
  if (opts.file) {
    for (const s of scopes) {
      const found = resolveComponent(wf, s, opts.file);
      if (found && found.component.kind === "script") return [{ file: found.component.name, scope: found.scope, code: found.component.content }];
    }
    throw new Error(`No script component "${opts.file}" in ${scopeLabel(wf, opts.scope)}`);
  }
  return scopes.flatMap((s) => scopeComponents(wf, s).filter((c) => c.kind === "script" && isTestName(c.name)).map((c) => ({ file: c.name, scope: s, code: c.content })));
}

/**
 * The file as the sandbox runs it: the harness names on the file's first line (so line numbers
 * stay the file's own), and the run of its tests at the end.
 */
export const wrapTestFile = (code: string) => `const { test, it, describe, expect } = __wfTest.session(api); ${code}\n;return await __wfTest.runAll();`;

/** Results, shortened so the report fits in the model's context. */
export function shapeReport(results: TestResult[]): TestReport {
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  let shaped = results.map((r) => ({
    ...r,
    ...(r.error ? { error: cut(r.error, 1500) } : {}),
    ...(r.appErrors ? { appErrors: r.appErrors.slice(0, 5).map((e) => cut(e, 600)) } : {}),
    ...(r.logs ? { logs: r.logs.slice(-20).map((l) => cut(l, 300)) } : {}),
  }));
  const size = () => JSON.stringify(shaped).length;
  if (size() > 12_000) shaped = shaped.map((r) => (r.status === "pass" ? { ...r, logs: undefined } : r));
  if (size() > 12_000) shaped = shaped.map((r) => ({ ...r, logs: undefined }));
  const passed = shaped.filter((r) => r.status === "pass").length;
  return { passed, failed: shaped.length - passed, total: shaped.length, results: shaped };
}

interface AppUnderTest {
  frame: HTMLIFrameElement;
  scope: Scope;
  sources: ReadonlyMap<string, SourceInfo>;
  /** The composed document, sent when the sandbox page is ready. */
  html: string;
  step: AppStepInfo | null;
  loaded: Promise<void>;
  markLoaded: () => void;
  cmds: Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  result: { output?: unknown; fail?: string } | null;
  onResult: Array<() => void>;
}

/** One run of tests on the canvas page. */
export class TestRunner {
  private sandbox = new Sandbox();
  private stepSandbox = new Sandbox();
  /** Kinds of real calls the user allowed for this run. */
  private real = new Set<RealKind>();
  private session: TestSession | null = null;
  private app: AppUnderTest | null = null;
  private counter = 0;
  private listener = (ev: MessageEvent) => this.onAppMessage(ev);

  constructor(private host: TestHost) {}

  async run(opts: TestOptions): Promise<TestReport> {
    const wf = this.host.get();
    if (wf.untrusted) throw new Error("This workflow was imported: review its scripts and click Allow scripts first");
    const files = testFiles(wf, opts);
    if (!files.length) {
      throw new Error(`No test files in ${scopeLabel(wf, opts.scope)}: write a script component whose name ends in .test.js, e.g. app.test.js with test("…", async (t) => { … })`);
    }
    const results: TestResult[] = [];
    const started = Date.now();
    window.addEventListener("message", this.listener);
    try {
      for (const f of files) {
        const scope = scopeLabel(this.host.get(), f.scope);
        if (Date.now() - started > RUN_TIMEOUT_MS) {
          results.push({ file: f.file, scope, name: "(not run)", status: "error", ms: 0, error: "The test run took more than 5 min; this file was skipped" });
          continue;
        }
        const t0 = Date.now();
        try {
          const list = (await this.sandbox.run(wrapTestFile(f.code), {}, {
            values: { testFilter: opts.name ?? "" },
            methods: [...STEP_METHODS, ...TEST_METHODS],
            handle: (method, args) => this.handle(f.scope, method, args),
            timeoutMs: FILE_TIMEOUT_MS,
            name: f.file,
            libs: [HARNESS_LIB],
          })) as Array<Omit<TestResult, "file" | "scope">>;
          for (const r of list ?? []) results.push({ file: f.file, scope, ...r });
          if (opts.name && !list?.length) results.push({ file: f.file, scope, name: `(no test matches "${opts.name}")`, status: "error", ms: 0 });
        } catch (e) {
          // The file itself failed: a syntax error, code outside a test, or the run timed out.
          const err = e as Error;
          if (/did not finish/.test(err.message)) this.sandbox.reset("Timed out");
          results.push({ file: f.file, scope, name: "(test file)", status: "error", ms: Date.now() - t0, error: err.message, ...(this.session?.appErrors.length ? { appErrors: [...this.session.appErrors] } : {}) });
        } finally {
          this.closeApp();
          this.session = null;
        }
      }
    } finally {
      this.dispose();
    }
    return shapeReport(results);
  }

  dispose() {
    this.closeApp();
    window.removeEventListener("message", this.listener);
    this.sandbox.reset("Tests ended");
    this.stepSandbox.reset("Tests ended");
  }

  // ---- api calls from the test file ----------------------------------------------------

  private current(): TestSession {
    // Code outside a test (top level of the file) still gets a session.
    return (this.session ??= this.newSession());
  }

  private newSession(): TestSession {
    const runtime = this.host.runtime;
    const sessionHost: TestSessionHost = {
      real: (scope, method, args) => runtime.handler(scope, (line) => this.session?.log(line), scope === GLOBAL ? {} : { stepId: scope })(method, args),
      moduleTool: (name, args) => runtime.moduleTools.run(this.host.get(), name, args),
      confirmReal: (kinds) => this.host.confirmReal(kinds),
      toBlob,
      blobToDataUrl,
    };
    return new TestSession(sessionHost, this.real);
  }

  private handle(fileScope: Scope, method: string, a: unknown[]): Promise<unknown> {
    if (method.startsWith("test.")) return this.testCall(fileScope, method.slice(5), a);
    return this.current().handler(fileScope)(method, a);
  }

  private async testCall(fileScope: Scope, m: string, a: unknown[]): Promise<unknown> {
    switch (m) {
      case "begin":
        this.closeApp();
        this.session = this.newSession();
        return null;
      case "end": {
        const s = this.current();
        this.closeApp();
        this.session = null;
        return { appErrors: [...s.appErrors], logs: s.logs.slice(-30) };
      }
      case "mock":
        return this.current().mock(String(a[0]), a[1]);
      case "real":
        return this.current().allowReal(Array.isArray(a[0]) ? a[0] : []);
      case "calls": {
        const calls = this.current().calls;
        return typeof a[0] === "string" ? calls.filter((c) => c.method === a[0]) : calls;
      }
      case "writes":
        return this.current().written(String(a[0]), a[1]);
      case "appErrors":
        return [...this.current().appErrors];
      case "app":
        return this.openApp(fileScope, (a[0] ?? {}) as { scope?: unknown; input?: unknown });
      case "dom":
        return this.dom(String(a[0]), Array.isArray(a[1]) ? a[1] : []);
      case "done":
        return this.waitDone(typeof a[0] === "number" ? a[0] : 5000);
      case "step":
        return this.runStepScript(fileScope, a[0], (a[1] ?? {}) as { input?: unknown; script?: unknown });
      case "tool":
        return this.current().handler(fileScope)("tool", [a[0], a[1] ?? {}]);
    }
    throw new Error(`t.${m} is not a test method`);
  }

  // ---- Step scripts ---------------------------------------------------------------------

  private async runStepScript(fileScope: Scope, target: unknown, o: { input?: unknown; script?: unknown }): Promise<unknown> {
    const wf = this.host.get();
    const ref = typeof target === "string" && target ? target : fileScope !== GLOBAL ? fileScope : undefined;
    if (!ref) throw new Error('Name the step to run: t.step("Step 2", { input }) (this test file is global)');
    const step = requireStep(wf, ref);
    const script = typeof o.script === "string" && o.script ? o.script : step.entry;
    if (!script) throw new Error(`Step "${step.title}" has no entry script; name one: t.step("${step.title}", { script: "name.js" })`);
    const found = resolveComponent(wf, step.id, script);
    if (!found || found.component.kind !== "script") throw new Error(`No script component "${script}" visible from step "${step.title}"`);
    try {
      return await this.stepSandbox.run(found.component.content, {}, {
        values: { input: o.input === undefined ? null : o.input, step: { id: step.id, title: step.title } },
        methods: STEP_METHODS,
        handle: this.current().handler(step.id),
        timeoutMs: STEP_SCRIPT_TIMEOUT_MS,
        name: found.component.name,
      });
    } catch (e) {
      if (/did not finish/.test((e as Error).message)) this.stepSandbox.reset("Timed out");
      throw e;
    }
  }

  // ---- Apps -------------------------------------------------------------------------------

  private async openApp(fileScope: Scope, o: { scope?: unknown; input?: unknown }): Promise<unknown> {
    const wf = this.host.get();
    const ref = typeof o.scope === "string" && o.scope ? o.scope : undefined;
    const scope: Scope = !ref ? fileScope : ref.toLowerCase() === GLOBAL ? GLOBAL : requireStep(wf, ref).id;
    const step = scope === GLOBAL ? undefined : findStep(wf, scope);
    // An app step's app runs as its step, so workflowApi.step.current() / done() / fail() work.
    const info: AppStepInfo | null = step && isAppStep(wf, step) ? { id: step.id, title: step.title, input: o.input === undefined ? null : o.input } : null;
    const composed = composeApp(wf, scope, await this.host.modules(), info, { test: true });
    if (!composed) throw new Error(`No app in ${scopeLabel(wf, scope)}: add an html component named index.html`);
    this.closeApp();
    const session = this.current();
    if (composed.missing.length) session.log(`[warn] not found as components: ${composed.missing.join(", ")}`);
    const frame = document.createElement("iframe");
    frame.src = chrome.runtime.getURL("ui/app-sandbox.html");
    frame.title = "Workflow test app";
    // Off-screen but laid out, so sizes and visibility mean what they do for the user.
    frame.style.cssText = "position:fixed;left:-12000px;top:0;width:1024px;height:768px;border:0;visibility:visible";
    frame.setAttribute("aria-hidden", "true");
    let markLoaded!: () => void;
    const loaded = new Promise<void>((r) => (markLoaded = r));
    const app: AppUnderTest = { frame, scope, sources: composed.sources, html: composed.html, step: info, loaded, markLoaded, cmds: new Map(), result: null, onResult: [] };
    this.app = app;
    document.body.append(frame);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      app.loaded,
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The app did not finish loading within ${APP_LOAD_TIMEOUT_MS / 1000} s${session.appErrors.length ? `:\n${session.appErrors.join("\n")}` : ""}`)), APP_LOAD_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    // Scripts that start on load get a moment to run.
    await new Promise((r) => setTimeout(r, 50));
    return { entry: composed.entry, scope: scopeLabel(wf, scope), appStep: !!info, missing: composed.missing };
  }

  private closeApp() {
    const app = this.app;
    if (!app) return;
    this.app = null;
    for (const c of app.cmds.values()) c.reject(new Error("The app was closed"));
    app.frame.remove();
  }

  private dom(cmd: string, args: unknown[]): Promise<unknown> {
    const app = this.app;
    if (!app) return Promise.reject(new Error(`Render the app first: await t.app() before t.${cmd}()`));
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

  private async waitDone(ms: number): Promise<unknown> {
    const app = this.app;
    if (!app) throw new Error("Render the app first: await t.app() before t.done()");
    if (!app.step) throw new Error("t.done() is for app steps (a step with its own index.html); this app isn't one");
    if (!app.result) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`The app did not call workflowApi.step.done() or fail() within ${ms} ms`)), ms);
        app.onResult.push(() => (clearTimeout(timer), resolve()));
      });
    }
    const r = app.result!;
    if (r.fail !== undefined) throw new Error(`The app failed the step: ${r.fail}`);
    return r.output ?? null;
  }

  private onAppMessage(ev: MessageEvent) {
    const app = this.app;
    if (!app || ev.source !== app.frame.contentWindow) return;
    const m = ev.data as { type?: string; id?: string; callId?: string; method?: string; args?: unknown[]; result?: unknown; error?: string; level?: string; text?: string; output?: unknown; message?: string; stepId?: string };
    const session = this.current();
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
        return;
      }
      case "app-console":
        session.log(`[${m.level ?? "log"}] ${m.text ?? ""}`);
        return;
      case "test-result": {
        const c = m.id ? app.cmds.get(m.id) : undefined;
        if (!c) return;
        app.cmds.delete(m.id!);
        if (m.error !== undefined) c.reject(new Error(m.error));
        else c.resolve(m.result);
        return;
      }
      case "step-done":
      case "step-fail":
        if (!app.step || m.stepId !== app.step.id || app.result) return;
        app.result = m.type === "step-done" ? { output: m.output ?? null } : { fail: String(m.message ?? "") };
        app.onResult.splice(0).forEach((f) => f());
        return;
      case "app-api": {
        if (!m.callId) return;
        const reply = (msg: object) => app.frame.contentWindow?.postMessage({ type: "app-api-result", callId: m.callId, ...msg }, "*");
        session.handler(app.scope)(String(m.method), Array.isArray(m.args) ? m.args : []).then(
          (result) => reply({ result: result ?? null }),
          (e: Error) => reply({ error: e.message }),
        );
        return;
      }
    }
  }
}
