// The workflow test harness: loaded as a library into the tool sandbox (ui/tool-sandbox.html)
// before a test file runs. It defines test / describe / expect and the `t` helper on top of the
// sandbox's `api`, whose test.* methods the runner (testing.ts) serves on the canvas page.
// Self-contained: serialized with toString(), so it may use nothing from outside the function.

interface TestApi {
  log(...a: unknown[]): Promise<unknown>;
  module(name: string): Promise<unknown>;
  testFilter?: string;
  test: Record<string, (...a: unknown[]) => Promise<unknown>>;
}

export function testHarness() {
  type Fn = (t: unknown) => unknown;
  interface Entry {
    name: string;
    fn: Fn;
    timeout?: number;
  }
  const DEFAULT_TIMEOUT = 30_000;
  const g = globalThis as Record<string, unknown>;

  class AssertionError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "AssertionError";
    }
  }

  const show = (v: unknown): string => {
    if (typeof v === "string") return JSON.stringify(v.length > 300 ? `${v.slice(0, 300)}…` : v);
    if (typeof v === "function") return "a function";
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    try {
      const s = JSON.stringify(v);
      if (s === undefined) return String(v);
      return s.length > 300 ? `${s.slice(0, 300)}…` : s;
    } catch {
      return String(v);
    }
  };

  const equal = (a: unknown, b: unknown): boolean => {
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a as object).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
    const kb = Object.keys(b as object).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  };

  const errorMatches = (e: unknown, want: unknown): boolean => {
    const msg = e instanceof Error ? e.message : String(e);
    if (want === undefined) return true;
    if (want instanceof RegExp) return want.test(msg);
    return msg.includes(String(want));
  };

  function expect(actual: unknown) {
    const make = (negate: boolean) => {
      const check = (pass: boolean, what: string, expected?: unknown, hasExpected = true) => {
        if (pass === negate) {
          throw new AssertionError(`expected ${show(actual)} ${negate ? "not " : ""}${what}${hasExpected ? ` ${show(expected)}` : ""}`);
        }
      };
      const len = (v: unknown) => (v && typeof (v as { length?: unknown }).length === "number" ? (v as { length: number }).length : undefined);
      const throws = async (want: unknown) => {
        let threw = false;
        let error: unknown;
        try {
          await (typeof actual === "function" ? (actual as () => unknown)() : actual);
        } catch (e) {
          threw = true;
          error = e;
        }
        const ok = threw && errorMatches(error, want);
        if (ok === negate) {
          const got = threw ? `it threw ${show(error)}` : "it did not throw";
          throw new AssertionError(`expected ${negate ? "no error" : want === undefined ? "an error" : `an error matching ${show(want instanceof RegExp ? String(want) : want)}`}, but ${got}`);
        }
      };
      return {
        toBe: (e: unknown) => check(Object.is(actual, e), "to be", e),
        toEqual: (e: unknown) => check(equal(actual, e), "to equal", e),
        toContain: (e: unknown) =>
          check(typeof actual === "string" ? actual.includes(String(e)) : Array.isArray(actual) ? actual.some((x) => equal(x, e)) : false, "to contain", e),
        toMatch: (re: unknown) => check(typeof actual === "string" && (re instanceof RegExp ? re.test(actual) : actual.includes(String(re))), "to match", re instanceof RegExp ? String(re) : re),
        toBeTruthy: () => check(!!actual, "to be truthy", undefined, false),
        toBeFalsy: () => check(!actual, "to be falsy", undefined, false),
        toBeNull: () => check(actual === null, "to be null", undefined, false),
        toBeDefined: () => check(actual !== undefined, "to be defined", undefined, false),
        toHaveLength: (n: number) => check(len(actual) === n, `to have length ${n}, but its length is ${len(actual) ?? "undefined"}; got`, undefined, false),
        toHaveProperty: (key: string, value?: unknown) => {
          const has = actual !== null && typeof actual === "object" && key in (actual as object);
          check(has && (value === undefined || equal((actual as Record<string, unknown>)[key], value)), `to have property ${JSON.stringify(key)}${value === undefined ? "" : " equal to"}`, value, value !== undefined);
        },
        toBeGreaterThan: (n: number) => check(typeof actual === "number" && actual > n, "to be greater than", n),
        toBeLessThan: (n: number) => check(typeof actual === "number" && actual < n, "to be less than", n),
        toBeInstanceOf: (c: new (...a: unknown[]) => unknown) => check(actual instanceof c, `to be an instance of ${c?.name ?? "?"}`, undefined, false),
        /** expect(fn or promise).toThrow(text | /re/): await it. */
        toThrow: (want?: unknown) => throws(want),
        /** await expect(promise).rejects.toThrow(…) */
        rejects: { toThrow: (want?: unknown) => throws(want) },
      };
    };
    return Object.assign(make(false), { not: make(true) });
  }

  let tests: Entry[] = [];
  let prefix: string[] = [];
  let api: TestApi | null = null;

  interface State {
    allowErrors: boolean;
    timeout?: number;
    /** Restart the test's timer (t.timeout changed it). */
    rearm?: () => void;
  }

  function test(name: string, fn: Fn, timeout?: number) {
    if (typeof name !== "string" || typeof fn !== "function") throw new Error("test(name, async (t) => { … })");
    tests.push({ name: [...prefix, name].join(" › "), fn, ...(typeof timeout === "number" ? { timeout } : {}) });
  }

  function describe(name: string, fn: () => void) {
    prefix.push(name);
    try {
      fn();
    } finally {
      prefix.pop();
    }
  }

  function helper(a: TestApi, state: State) {
    const T = a.test;
    const dom =
      (cmd: string) =>
      (...args: unknown[]) =>
        T.dom(cmd, args);
    return {
      api: a,
      /** Run a block off-screen: t.block(), t.block({ input }), t.block("Clock", { input }). */
      block: (target?: unknown, o?: unknown) => (target !== null && typeof target === "object" ? T.block(null, target) : T.block(target ?? null, o ?? {})),
      /** Set an input variable of the block under test (its watchers fire), and read an output. */
      setInput: (name: string, value: unknown) => T.setInput(name, value === undefined ? null : value),
      output: (name: string) => T.output(name),
      click: dom("click"),
      type: dom("type"),
      select: dom("select"),
      check: dom("check"),
      press: (key: string, target?: unknown) => T.dom("press", [key, target ?? null]),
      text: dom("text"),
      value: dom("value"),
      attr: dom("attr"),
      count: dom("count"),
      exists: dom("exists"),
      visible: dom("visible"),
      waitFor: dom("waitFor"),
      outline: dom("outline"),
      html: dom("html"),
      evaluate: (code: unknown) => T.dom("evaluate", [typeof code === "function" ? `(${String(code)})()` : String(code)]),
      /** A once block's output once it ends (api.done, or main.js's return value); throws on api.fail. */
      done: (ms?: number) => T.done(ms ?? 5000),
      /** Wait (ms) for timers and listeners in the block. */
      wait: (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, Math.min(30_000, Number(ms) || 0)))),
      tool: (name: string, args?: unknown) => T.tool(name, args ?? {}),
      module: (name: string) => a.module(name),
      real: (...kinds: string[]) => T.real(kinds),
      mock: {
        llm: (spec: unknown) => T.mock("llm", spec),
        tool: (name: string, result: unknown) => T.mock("tool", { name, result }),
        page: (op: string, result: unknown) => T.mock("page", { op, result }),
      },
      calls: (method?: string) => T.calls(method ?? null),
      writes: {
        data: (name?: string) => T.writes("data", name ?? null),
        vars: (name?: string) => T.writes("vars", name ?? null),
        files: (name?: string) => T.writes("files", name ?? null),
      },
      appErrors: () => T.appErrors(),
      allowErrors: () => {
        state.allowErrors = true;
      },
      timeout: (ms: number) => {
        state.timeout = ms;
        state.rearm?.();
      },
      log: (...v: unknown[]) => a.log(...v),
    };
  }

  const describeError = (e: unknown): string => {
    const d = g.__describeError as ((e: unknown) => string) | undefined;
    return d ? d(e) : e instanceof Error ? e.message : String(e);
  };

  async function runAll() {
    const a = api!;
    const filter = typeof a.testFilter === "string" && a.testFilter ? a.testFilter : "";
    const results: Array<Record<string, unknown>> = [];
    const list = tests;
    tests = [];
    prefix = [];
    if (!list.length) throw new Error("This file defines no tests: add test(\"what it checks\", async (t) => { … })");
    for (const entry of list) {
      if (filter && !entry.name.includes(filter)) continue;
      const state: State = { allowErrors: false };
      const started = Date.now();
      await a.test.begin(entry.name);
      let status = "pass";
      let error: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const t = helper(a, state);
        const ms = () => state.timeout ?? entry.timeout ?? DEFAULT_TIMEOUT;
        await Promise.race([
          new Promise((_, reject) => {
            state.rearm = () => {
              clearTimeout(timer);
              timer = setTimeout(() => reject(new Error(`The test did not finish within ${ms()} ms`)), Math.max(0, ms() - (Date.now() - started)));
            };
            state.rearm();
          }),
          Promise.resolve().then(() => entry.fn(t)),
        ]);
      } catch (e) {
        status = e instanceof AssertionError ? "fail" : "error";
        error = describeError(e);
      } finally {
        clearTimeout(timer);
      }
      const end = ((await a.test.end()) ?? {}) as { appErrors?: string[]; logs?: string[] };
      const appErrors = end.appErrors ?? [];
      if (status === "pass" && appErrors.length && !state.allowErrors) {
        status = "fail";
        error = "The app reported errors (see appErrors; call t.allowErrors() if they are expected)";
      }
      results.push({
        name: entry.name,
        status,
        ms: Date.now() - started,
        ...(error ? { error } : {}),
        ...(appErrors.length ? { appErrors } : {}),
        ...(end.logs?.length ? { logs: end.logs } : {}),
      });
    }
    return results;
  }

  g.__wfTest = {
    /** Called at the top of each test file: fresh registry, and the names the file uses. */
    session(a: TestApi) {
      api = a;
      tests = [];
      prefix = [];
      return { test, it: test, describe, expect };
    },
    runAll,
    expect,
  };
}

/** The harness as a sandbox library file. */
export const TEST_HARNESS_SCRIPT = `(${testHarness.toString()})();`;
