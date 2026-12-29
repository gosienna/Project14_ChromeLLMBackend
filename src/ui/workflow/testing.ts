// Workflow tests: script components named *.test.js, run by the workflow LLM's run_tests tool and
// the Chat tab's Run tests button (Log). A test file runs in the tool sandbox with the harness library
// (test-harness.ts: test / describe / expect / t); its t.* calls come here as api.test.* methods.
// t.block() runs a block in an off-screen app-sandbox frame (app-frame.ts), as it runs for real but with the
// fake api of test-api.ts, plus the test agent (test-agent.ts) that clicks, types and reads its UI;
// t.setInput / t.output work its I/O variables (watchers fire), t.done waits for a once block's
// output. Every error comes back with the component, line and source line.

import { Sandbox } from "../../shared/sandbox";
import type { BankModule, SandboxLib } from "../../shared/modules";
import { AppFrame } from "./app-frame";
import { BLOCK_METHODS } from "./block-doc";
import { blobToDataUrl, toBlob } from "./data-files";
import { activeModuleLib } from "./modules";
import { GLOBAL, isTestName, resolveComponent, scopeComponents, scopeLabel, type Scope, type Workflow } from "./model";
import type { Runtime } from "./runtime";
import { TestSession, type RealKind, type TestSessionHost } from "./test-api";
import { TEST_HARNESS_SCRIPT } from "./test-harness";

const FILE_TIMEOUT_MS = 5 * 60_000;
const RUN_TIMEOUT_MS = 5 * 60_000;

const HARNESS_LIB: SandboxLib = { key: `wf-test-harness:${TEST_HARNESS_SCRIPT.length}`, name: "test-harness", files: [TEST_HARNESS_SCRIPT], global: "__wfTest" };

const TEST_METHODS = ["test.begin", "test.end", "test.mock", "test.real", "test.calls", "test.writes", "test.appErrors", "test.block", "test.dom", "test.done", "test.setInput", "test.output", "test.tool"];

export interface TestHost {
  get(): Workflow;
  runtime: Pick<Runtime, "handler" | "moduleTools" | "checkLlm">;
  /** The workflow's active modules with their code (preloaded in blocks). */
  modules(): Promise<BankModule[]>;
  /** Ask the user before tests make real calls (auto-run answers yes). */
  confirmReal(kinds: RealKind[]): Promise<boolean>;
}

export interface TestOptions {
  /** "global" runs the global tests and every block's; a block runs its own. */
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
  const scopes = opts.scope === GLOBAL ? [GLOBAL, ...wf.blocks.map((s) => s.id)] : [opts.scope];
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

/** One run of tests on the canvas page. */
export class TestRunner {
  private sandbox = new Sandbox();
  /** Kinds of real calls the user allowed for this run. */
  private real = new Set<RealKind>();
  private session: TestSession | null = null;
  private app: AppFrame;

  constructor(private host: TestHost) {
    this.app = new AppFrame({ get: () => host.get(), modules: () => host.modules(), session: () => this.current() });
  }

  async run(opts: TestOptions): Promise<TestReport> {
    const wf = this.host.get();
    if (wf.untrusted) throw new Error("This app was imported: review its scripts and click Allow scripts first");
    const files = testFiles(wf, opts);
    if (!files.length) {
      throw new Error(`No test files in ${scopeLabel(wf, opts.scope)}: write a script component whose name ends in .test.js, e.g. app.test.js with test("…", async (t) => { … })`);
    }
    const results: TestResult[] = [];
    const started = Date.now();
    this.app.listen();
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
            methods: [...BLOCK_METHODS, "modules.code", ...TEST_METHODS],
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
          this.app.close();
          this.session = null;
        }
      }
    } finally {
      this.dispose();
    }
    return shapeReport(results);
  }

  dispose() {
    this.app.dispose();
    this.sandbox.reset("Tests ended");
  }

  // ---- api calls from the test file ----------------------------------------------------

  private current(): TestSession {
    // Code outside a test (top level of the file) still gets a session.
    return (this.session ??= this.newSession());
  }

  private newSession(): TestSession {
    const runtime = this.host.runtime;
    const sessionHost: TestSessionHost = {
      real: (scope, method, args) => runtime.handler(scope, (line) => this.session?.log(line), { running: true, ...(scope === GLOBAL ? {} : { blockId: scope }) })(method, args),
      moduleTool: (name, args) => runtime.moduleTools.run(this.host.get(), name, args),
      confirmReal: (kinds) => this.host.confirmReal(kinds),
      toBlob,
      blobToDataUrl,
      checkLlm: (scope, input) => runtime.checkLlm(scope, input),
    };
    return new TestSession(sessionHost, this.real);
  }

  private handle(fileScope: Scope, method: string, a: unknown[]): Promise<unknown> {
    if (method.startsWith("test.")) return this.testCall(fileScope, method.slice(5), a);
    // t.module(name) in the test file loads the module into the tool sandbox.
    if (method === "modules.code") return activeModuleLib(this.host.get(), String(a[0] ?? ""));
    return this.current().handler(fileScope)(method, a);
  }

  private async testCall(fileScope: Scope, m: string, a: unknown[]): Promise<unknown> {
    switch (m) {
      case "begin":
        this.app.close();
        this.session = this.newSession();
        return null;
      case "end": {
        const s = this.current();
        this.app.close();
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
      case "block":
        return this.openBlock(fileScope, a[0], (a[1] ?? {}) as { input?: unknown });
      case "dom":
        return this.app.dom(String(a[0]), Array.isArray(a[1]) ? a[1] : []);
      case "done":
        return this.app.waitDone(typeof a[0] === "number" ? a[0] : 5000);
      case "setInput":
        return this.app.setInput(String(a[0] ?? ""), a[1] === undefined ? null : a[1]);
      case "output":
        return this.app.output(String(a[0] ?? ""));
      case "tool":
        return this.current().handler(fileScope)("tool", [a[0], a[1] ?? {}]);
    }
    throw new Error(`t.${m} is not a test method`);
  }

  // ---- Blocks -------------------------------------------------------------------------

  private async openBlock(fileScope: Scope, target: unknown, o: { input?: unknown }): Promise<unknown> {
    const ref = typeof target === "string" && target ? target : fileScope !== GLOBAL ? fileScope : undefined;
    if (!ref) throw new Error('Name the block to run: t.block("Clock", { input }) (this test file is global)');
    return this.app.open(ref, o.input);
  }
}
