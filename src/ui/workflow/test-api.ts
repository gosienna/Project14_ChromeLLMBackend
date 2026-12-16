// The api code under test sees during a workflow test (testing.ts): the block api (api.* in block
// scripts, workflowApi.* in apps) with its side effects faked. Reads see the real workflow; writes
// (datasets, variables, files) go to an in-memory overlay that is thrown away with the test;
// api.llm answers from replies the test mocked; tools answer from mocks (module tools, which have no
// side effects, run for real); tabs can't be opened. A test opts in to the real thing with
// t.real("llm" | "tool" | "tabs" | "writes"), which asks the user first (auto-run skips that).
// Pure apart from what the host gives it, so it is unit-tested with a stub handler.

export const REAL_KINDS = ["llm", "tool", "tabs", "writes"] as const;
export type RealKind = (typeof REAL_KINDS)[number];

type Handle = (method: string, args: unknown[]) => Promise<unknown>;

export interface TestSessionHost {
  /** The real api for `scope` (runtime.handler): reads, and calls the test made real. */
  real(scope: string, method: string, args: unknown[]): Promise<unknown>;
  /** Runs a tool of the workflow's active modules; undefined when `name` isn't one. */
  moduleTool(name: string, args: Record<string, unknown>): Promise<{ value: unknown } | undefined>;
  /** Ask the user before tests make real calls of these kinds; false when they decline. */
  confirmReal(kinds: RealKind[]): Promise<boolean>;
  /** File data (Blob, bytes, data: URL, base64) as a Blob, as api.files.save takes it. */
  toBlob(data: unknown, mime?: string): Blob;
  blobToDataUrl(blob: Blob): Promise<string>;
  /**
   * Throws what a real api.llm(input) from `scope` would throw before reaching the model: a bad
   * argument, an image that can't be read, or images for a backend that reads text only.
   */
  checkLlm(scope: string, input: unknown): Promise<void>;
}

/** One recorded api call: what the code under test asked for (arguments shortened). */
export interface TestCall {
  method: string;
  args: string;
  mocked: boolean;
}

const DELETED = Symbol("deleted");
type Slot<T> = T | typeof DELETED;

/** A mocked api.llm reply rule: a reply for prompts that contain `match` (or match it as /re/flags). */
interface LlmRule {
  match: string;
  reply: string;
}

export function preview(v: unknown, max = 160): string {
  let s: string;
  if (v instanceof Blob) s = `Blob(${v.type || "?"}, ${v.size} bytes)`;
  else {
    try {
      s = typeof v === "string" ? v : (JSON.stringify(v) ?? String(v));
    } catch {
      s = String(v);
    }
  }
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** "/re/flags" as a RegExp, else undefined. */
function asRegExp(s: string): RegExp | undefined {
  const m = /^\/(.+)\/([gimsuy]*)$/s.exec(s);
  if (!m) return undefined;
  try {
    return new RegExp(m[1], m[2]);
  } catch {
    return undefined;
  }
}

/** A prompt's text for matching mocked replies: the last user message, else everything. */
export function promptText(input: unknown): string {
  if (typeof input === "string") return input;
  const o = (input ?? {}) as { prompt?: unknown; messages?: unknown };
  if (typeof o.prompt === "string") return o.prompt;
  if (Array.isArray(o.messages)) {
    const last = [...o.messages].reverse().find((m) => (m as { role?: unknown })?.role === "user") as { content?: unknown } | undefined;
    if (typeof last?.content === "string") return last.content;
  }
  return preview(input, 4000);
}

const clone = <T>(v: T): T => (v === undefined || v === null ? v : (JSON.parse(JSON.stringify(v)) as T));

/** The fake api of one test. A new test gets a new session. */
export class TestSession {
  readonly calls: TestCall[] = [];
  readonly logs: string[] = [];
  readonly appErrors: string[] = [];
  private llmQueue: string[] = [];
  private llmRules: LlmRule[] = [];
  private toolMocks = new Map<string, unknown>();
  /** t.mock.page(op, result): what api.page.<op> returns in a test (a page block's page is a real tab). */
  private pageMocks = new Map<string, unknown>();
  private data = new Map<string, Slot<unknown>>();
  private vars = new Map<string, Slot<unknown>>();
  private files = new Map<string, Slot<Blob>>();

  /** `real`: kinds this run already allowed (shared by the run's sessions, so the user is asked once). */
  constructor(
    private host: TestSessionHost,
    private real: Set<RealKind>,
  ) {}

  log(line: string) {
    if (this.logs.length < 200) this.logs.push(line.slice(0, 2000));
  }

  /** t.mock.llm(replies | { match: reply }) and t.mock.tool(name, result). */
  mock(kind: string, spec: unknown) {
    if (kind === "llm") {
      if (typeof spec === "string") this.llmQueue.push(spec);
      else if (Array.isArray(spec)) this.llmQueue.push(...spec.map((r) => (typeof r === "string" ? r : JSON.stringify(r))));
      else if (spec && typeof spec === "object") {
        for (const [match, reply] of Object.entries(spec)) this.llmRules.push({ match, reply: typeof reply === "string" ? reply : JSON.stringify(reply) });
      } else throw new Error("t.mock.llm takes a reply, a list of replies (used in order) or { \"text in the prompt\": reply }");
      return null;
    }
    if (kind === "tool") {
      const o = (spec ?? {}) as { name?: unknown; result?: unknown };
      if (typeof o.name !== "string" || !o.name) throw new Error("t.mock.tool(name, result) needs a tool name");
      this.toolMocks.set(o.name, o.result === undefined ? null : o.result);
      return null;
    }
    if (kind === "page") {
      const o = (spec ?? {}) as { op?: unknown; result?: unknown };
      if (typeof o.op !== "string" || !o.op) throw new Error('t.mock.page(op, result) needs an operation, e.g. t.mock.page("query", [{ ref: "@e1", text: "Hello" }])');
      this.pageMocks.set(o.op.replace(/^page\./, ""), o.result === undefined ? null : o.result);
      return null;
    }
    throw new Error(`Nothing to mock called "${kind}" (llm, tool or page)`);
  }

  /** t.real(...kinds): later calls of these kinds are real. Asks the user for kinds not yet allowed. */
  async allowReal(kinds: unknown[]): Promise<RealKind[]> {
    const want = kinds.map(String);
    const bad = want.filter((k) => !(REAL_KINDS as readonly string[]).includes(k));
    if (bad.length) throw new Error(`t.real() takes ${REAL_KINDS.map((k) => `"${k}"`).join(", ")}; not ${bad.join(", ")}`);
    const fresh = (want as RealKind[]).filter((k) => !this.real.has(k));
    if (fresh.length) {
      if (!(await this.host.confirmReal(fresh))) throw new Error(`The user declined real ${fresh.join(", ")} calls in tests`);
      fresh.forEach((k) => this.real.add(k));
    }
    return [...this.real];
  }

  /** What the code under test wrote: t.writes.data / vars / files (a file as { mime, size }). */
  written(kind: string, name: unknown): unknown {
    const n = String(name ?? "");
    if (kind === "data" || kind === "vars") {
      const map = kind === "data" ? this.data : this.vars;
      if (!name) return Object.fromEntries([...map].filter(([, v]) => v !== DELETED));
      const v = map.get(n);
      return v === undefined || v === DELETED ? null : clone(v);
    }
    if (kind === "files") {
      const describe = (b: Blob) => ({ mime: b.type, size: b.size });
      if (!name) return Object.fromEntries([...this.files].filter(([, v]) => v !== DELETED).map(([k, v]) => [k, describe(v as Blob)]));
      const b = this.files.get(n);
      return b === undefined || b === DELETED ? null : describe(b);
    }
    throw new Error(`t.writes.${kind} is not a thing (data, vars or files)`);
  }

  /** The fake api for code running in `scope` (a block script, an app, the test file itself). */
  handler(scope: string): Handle {
    return async (method, args) => {
      const mocked = !this.passesThrough(method);
      if (method !== "log") this.calls.length < 500 && this.calls.push({ method, args: preview(args.length === 1 ? args[0] : args), mocked });
      try {
        return await (mocked ? this.fake(scope, method, args) : this.host.real(scope, method, args));
      } catch (e) {
        // In the logs even when the code under test catches it, so the result shows what failed.
        if (method !== "log") this.log(`error: api.${method}: ${(e as Error)?.message ?? String(e)}`);
        throw e;
      }
    };
  }

  /** Calls that go to the real api: reads, and the kinds the test made real. */
  private passesThrough(method: string): boolean {
    if (method === "read" || method === "modules.code" || method === "llm.roles") return true;
    if (method === "llm") return this.real.has("llm");
    if (method === "tool") return false; // mocks, then module tools, then real if allowed (fake())
    if (method.startsWith("tabs.")) return this.real.has("tabs");
    if (["data.set", "vars.set", "vars.define", "vars.delete", "files.save", "files.delete"].includes(method)) return this.real.has("writes");
    return false;
  }

  private async fake(scope: string, method: string, a: unknown[]): Promise<unknown> {
    const name = String(a[0] ?? "");
    switch (method) {
      case "log":
        this.log(a.map((x) => (typeof x === "string" ? x : preview(x, 2000))).join(" "));
        return null;
      case "llm": {
        // A mocked reply still fails where the real call would, before the model.
        await this.host.checkLlm(scope, a[0]);
        const text = promptText(a[0]);
        const rule = this.llmRules.find((r) => (asRegExp(r.match) ?? null)?.test(text) || text.includes(r.match));
        if (rule) return rule.reply;
        const next = this.llmQueue.shift();
        if (next !== undefined) return next;
        throw new Error(`api.llm was called but no reply is mocked (prompt: ${JSON.stringify(preview(text, 120))}). Add t.mock.llm(["reply"]) before it, or t.real("llm") to call the model`);
      }
      case "tool": {
        const args = (a[1] && typeof a[1] === "object" ? a[1] : {}) as Record<string, unknown>;
        if (this.toolMocks.has(name)) return clone(this.toolMocks.get(name));
        const mod = await this.host.moduleTool(name, args);
        if (mod) return mod.value;
        if (this.real.has("tool")) return this.host.real(scope, method, a);
        throw new Error(`Tool "${name}" was called but not mocked. Add t.mock.tool("${name}", result) before it, or t.real("tool") to run it`);
      }
      case "data.get":
        if (this.data.has(name)) {
          const v = this.data.get(name);
          return v === DELETED ? null : clone(v);
        }
        return this.host.real(scope, method, a);
      case "data.set":
        this.data.set(name, clone(a[1] === undefined ? null : a[1]));
        return { ok: true, scope: "test" };
      case "vars.get":
        if (this.vars.has(name)) {
          const v = this.vars.get(name);
          return v === DELETED ? null : clone(v);
        }
        return this.host.real(scope, method, a);
      case "vars.set":
        this.vars.set(name, clone(a[1] === undefined ? null : a[1]));
        return clone(a[1] === undefined ? null : a[1]);
      case "vars.define": {
        const o = (a[1] && typeof a[1] === "object" ? a[1] : {}) as { kind?: string; initial?: unknown };
        const value = o.initial === undefined ? null : o.initial;
        if (!this.vars.has(name) || this.vars.get(name) === DELETED) this.vars.set(name, clone(value));
        return { name, kind: o.kind ?? "dynamic", value: clone(this.vars.get(name)) };
      }
      case "vars.delete":
        this.vars.set(name, DELETED);
        return { ok: true };
      case "vars.list": {
        const real = ((await this.host.real(scope, method, a)) ?? []) as Array<{ name: string; value: unknown }>;
        const out = real.filter((v) => this.vars.get(v.name) !== DELETED).map((v) => (this.vars.has(v.name) ? { ...v, value: clone(this.vars.get(v.name)) } : v));
        for (const [n, v] of this.vars) if (v !== DELETED && !out.some((x) => x.name === n)) out.push({ name: n, kind: "dynamic", value: clone(v), scope: "test" } as { name: string; value: unknown });
        return out;
      }
      case "files.save": {
        const blob = this.host.toBlob(a[1], typeof a[2] === "string" && a[2] ? a[2] : undefined);
        this.files.set(name, blob);
        return { ok: true, name, mime: blob.type, size: blob.size, scope: "test" };
      }
      case "files.delete":
        this.files.set(name, DELETED);
        return { ok: true };
      case "files.get":
      case "files.dataUrl": {
        const b = this.files.get(name);
        if (b === DELETED) throw new Error(`No file "${name}" (the test deleted it)`);
        if (b) return method === "files.get" ? b : this.host.blobToDataUrl(b);
        return this.host.real(scope, method, a);
      }
      case "files.list": {
        const real = ((await this.host.real(scope, method, a)) ?? []) as Array<{ name: string }>;
        const out: Array<Record<string, unknown>> = real.filter((f) => !this.files.has(f.name));
        for (const [n, b] of this.files) if (b !== DELETED) out.push({ name: n, mime: b.type, size: b.size, scope: "test" });
        return out;
      }
      case "tabs.list":
        return [];
      case "tabs.current":
        return null;
    }
    if (method.startsWith("page.")) {
      const op = method.slice(5);
      if (this.pageMocks.has(op)) return clone(this.pageMocks.get(op));
      // Changes and listeners do nothing in a test; reads need a mock.
      if (["fill", "fillForm", "click", "insert", "update", "remove", "css", "highlight", "off", "surface.move", "drag", "close"].includes(op)) return op === "insert" || op === "highlight" ? ["@test"] : op === "css" ? "@test" : { ok: true };
      if (op === "on") return `test-${op}-${this.calls.length}`;
      throw new Error(`api.${method} reads a web page, which a test doesn't have. Add t.mock.page("${op}", result) before it`);
    }
    if (method.startsWith("tabs.")) throw new Error(`api.${method} can't run in a test: tabs are real browser tabs. Use t.real("tabs") to allow it`);
    throw new Error(`api.${method} is not available in tests`);
  }
}
