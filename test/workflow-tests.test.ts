import { afterEach, describe, expect, it } from "vitest";
import { describeStack, errorHead, frameAt, sourceUrl, type SourceInfo } from "../src/shared/stack";
import { composeBlock, locateAppError } from "../src/ui/workflow/block-doc";
import { addBlock, blockEntry, emptyWorkflow, GLOBAL, isTestName, writeComponent } from "../src/ui/workflow/model";
import { TestSession, type TestSessionHost } from "../src/ui/workflow/test-api";
import { testHarness } from "../src/ui/workflow/test-harness";
import { shapeReport, testFiles, wrapTestFile, type TestResult } from "../src/ui/workflow/testing";

describe("stack mapping", () => {
  const sources = new Map<string, SourceInfo>([["script/main.js", { name: "main.js", lines: ["const a = 1;", "a.b.c();", "return a;"], offset: 3 }]]);

  it("maps frames of named scripts to their own lines, with the source line", () => {
    const stack = "TypeError: x\n    at eval (script/main.js:5:3)\n    at other (chrome-extension://abc/ui/tool-sandbox.js:10:1)\n    at eval (script/main.js:5:3)";
    expect(describeStack("TypeError: x", stack, sources)).toBe("TypeError: x\n  at main.js line 2:3: a.b.c();");
  });

  it("skips frames outside the script and unknown scripts", () => {
    expect(frameAt(sources, "script/main.js", 3, 1)).toBeUndefined(); // header line
    expect(frameAt(sources, "script/main.js", 7, 1)).toBeUndefined(); // past the end
    expect(frameAt(sources, "script/other.js", 4, 1)).toBeUndefined();
    expect(describeStack("boom", undefined, sources)).toBe("boom");
  });

  it("names errors and sanitizes source urls", () => {
    expect(errorHead(new TypeError("bad"))).toBe("TypeError: bad");
    expect(errorHead(new Error("plain"))).toBe("plain");
    expect(sourceUrl("component", "my app.js")).toBe("component/my_app.js");
  });
});

const run = { input: null, running: true };

describe("block error locations", () => {
  it("tags inlined scripts and inline html scripts with source urls", () => {
    const wf = emptyWorkflow();
    const b = addBlock(wf);
    writeComponent(wf, GLOBAL, "app.js", "script", "const a = 1;\nnull.x;");
    writeComponent(wf, GLOBAL, "app.test.js", "script", "test('x', () => {})");
    writeComponent(wf, b.id, "index.html", "html", '<html><body>\n<p>hi</p>\n<script>\nlet x = 1;\nboom();\n</script>\n<script type="application/json">{"a":1}</script>\n<script src="app.js"></script>\n<script src="app.test.js"></script>\n</body></html>');
    const app = composeBlock(wf, b, [], run)!;
    expect(app.html).toContain("//# sourceURL=component/app.js");
    expect(app.html).toContain("//# sourceURL=component/index.html-inline-1");
    expect(app.html).not.toContain("index.html-inline-2"); // JSON data is not a script
    expect(app.html).not.toContain("test('x'"); // test files are never app code
    expect(app.missing).toEqual(["app.test.js"]);
    // Chrome numbers an inlined script's lines from its first line (the newline after <script>).
    expect(locateAppError({ message: "Uncaught TypeError: Cannot read properties of null", filename: "component/app.js", lineno: 3, colno: 1 }, app.sources)).toBe(
      "TypeError: Cannot read properties of null\n  at app.js line 2:1: null.x;",
    );
    // An inline script in index.html: its line 1 is the html line holding <script>.
    expect(locateAppError({ message: "ReferenceError: boom is not defined", stack: "ReferenceError: boom is not defined\n    at component/index.html-inline-1:3:1" }, app.sources)).toBe(
      "ReferenceError: boom is not defined\n  at index.html line 5:1: boom();",
    );
  });

  it("maps main.js lines in a headless block", () => {
    const wf = emptyWorkflow();
    const b = addBlock(wf);
    writeComponent(wf, b.id, "main.js", "script", "const a = 1;\nnull.x;\nreturn a;");
    const doc = composeBlock(wf, b, [], run)!;
    expect(doc.kind).toBe("script");
    expect(doc.html).toContain("(async () => {");
    // Line 1 of main.js is line 3 of the inlined script.
    expect(locateAppError({ message: "Uncaught TypeError: x", filename: "component/main.js", lineno: 4, colno: 1 }, doc.sources)).toBe("TypeError: x\n  at main.js line 2:1: null.x;");
  });

  it("adds the test agent only for tests", () => {
    const wf = emptyWorkflow();
    const b = addBlock(wf);
    writeComponent(wf, b.id, "index.html", "html", "<p>x</p>");
    expect(composeBlock(wf, b, [], run)!.html).not.toContain("test-cmd");
    expect(composeBlock(wf, b, [], run, { test: true })!.html).toContain("test-cmd");
  });
});

describe("test files", () => {
  it("are never a block's entry", () => {
    const wf = emptyWorkflow();
    const s = addBlock(wf);
    expect(isTestName("app.test.js")).toBe(true);
    expect(isTestName("app.js")).toBe(false);
    writeComponent(wf, s.id, "main.test.js", "script", "");
    expect(blockEntry(s)).toBeNull();
    writeComponent(wf, s.id, "main.js", "script", "");
    expect(blockEntry(s)?.name).toBe("main.js");
  });

  it("are collected per scope, globally from every block, or by name", () => {
    const wf = emptyWorkflow();
    const s = addBlock(wf);
    writeComponent(wf, GLOBAL, "g.test.js", "script", "g");
    writeComponent(wf, s.id, "s.test.js", "script", "s");
    writeComponent(wf, s.id, "main.js", "script", "m");
    expect(testFiles(wf, { scope: s.id }).map((f) => f.file)).toEqual(["s.test.js"]);
    expect(testFiles(wf, { scope: GLOBAL }).map((f) => f.file)).toEqual(["g.test.js", "s.test.js"]);
    expect(testFiles(wf, { scope: GLOBAL, file: "s.test.js" })[0].scope).toBe(s.id);
    expect(testFiles(wf, { scope: s.id, code: "x" })).toEqual([{ file: "inline.test.js", scope: s.id, code: "x" }]);
    expect(() => testFiles(wf, { scope: s.id, file: "nope.test.js" })).toThrow(/No script component/);
  });

  it("keep their line numbers when wrapped", () => {
    expect(wrapTestFile("a\nb").split("\n")[1]).toBe("b");
  });

  it("shorten long reports", () => {
    const results: TestResult[] = Array.from({ length: 40 }, (_, i) => ({ file: "a.test.js", scope: "global", name: `t${i}`, status: i ? "pass" : "fail", ms: 1, error: "x".repeat(5000), logs: Array(50).fill("y".repeat(400)) }));
    const r = shapeReport(results);
    expect(r).toMatchObject({ passed: 39, failed: 1, total: 40 });
    expect(r.results[0].error!.length).toBeLessThanOrEqual(1501);
    expect(r.results[1].logs).toBeUndefined();
  });
});

describe("fake test api", () => {
  const realCalls: string[] = [];
  const store: Record<string, unknown> = { "data.get:items": ["a"], "vars.get:n": 1 };
  let allow = true;
  const host: TestSessionHost = {
    real: async (_scope, method, args) => {
      realCalls.push(method);
      if (method === "vars.list") return [{ name: "n", kind: "persistent", value: 1 }];
      if (method === "files.list") return [{ name: "real.png" }];
      if (method === "llm") return "real reply";
      return store[`${method}:${args[0]}`] ?? null;
    },
    moduleTool: async (name) => (name === "mod_tool" ? { value: "from module" } : undefined),
    confirmReal: async () => allow,
    toBlob: (data, mime) => new Blob([String(data)], { type: mime ?? "text/plain" }),
    blobToDataUrl: async (b) => `data:${b.type};base64,…`,
    checkLlm: async (_scope, input) => {
      if ((input as { images?: unknown })?.images) throw new Error("Text Model does not accept images");
    },
  };
  afterEach(() => {
    realCalls.length = 0;
    allow = true;
  });

  it("reads the real workflow and keeps writes in a throwaway overlay", async () => {
    const s = new TestSession(host, new Set());
    const api = s.handler("step1");
    expect(await api("data.get", ["items"])).toEqual(["a"]);
    await api("data.set", ["items", ["a", "b"]]);
    expect(await api("data.get", ["items"])).toEqual(["a", "b"]);
    expect(s.written("data", "items")).toEqual(["a", "b"]);
    await api("vars.set", ["n", 5]);
    expect(await api("vars.get", ["n"])).toBe(5);
    expect(await api("vars.list", [])).toEqual([{ name: "n", kind: "persistent", value: 5 }]);
    await api("files.save", ["out.txt", "hello", "text/plain"]);
    expect(s.written("files", "out.txt")).toEqual({ mime: "text/plain", size: 5 });
    expect((await api("files.list", [])) as unknown[]).toHaveLength(2);
    await api("vars.delete", ["n"]);
    expect(await api("vars.get", ["n"])).toBeNull();
    expect(realCalls).not.toContain("data.set");
    expect(realCalls).not.toContain("vars.set");
    // A new session starts clean.
    expect(new TestSession(host, new Set()).written("data", "items")).toBeNull();
  });

  it("answers api.llm from mocks, in order or by match, and says how when none is left", async () => {
    const s = new TestSession(host, new Set());
    const api = s.handler("step1");
    s.mock("llm", ["one", "two"]);
    s.mock("llm", { "/capital of (\\w+)/": "Paris", weather: "sunny" });
    expect(await api("llm", ["what is the capital of France"])).toBe("Paris");
    expect(await api("llm", [{ messages: [{ role: "user", content: "weather today?" }] }])).toBe("sunny");
    expect(await api("llm", ["hi"])).toBe("one");
    expect(await api("llm", [{ prompt: "hi" }])).toBe("two");
    await expect(api("llm", ["again"])).rejects.toThrow(/no reply is mocked.*t\.mock\.llm/);
    expect(s.calls.filter((c) => c.method === "llm")).toHaveLength(5);
    expect(realCalls).not.toContain("llm");
  });

  it("fails a mocked api.llm where the real one would, and logs failed calls", async () => {
    const s = new TestSession(host, new Set());
    const api = s.handler("step1");
    s.mock("llm", ["unused"]);
    await expect(api("llm", [{ prompt: "what is this?", images: ["a.png"] }])).rejects.toThrow("does not accept images");
    expect(s.logs).toContain("error: api.llm: Text Model does not accept images");
    // The mocked reply wasn't used up.
    expect(await api("llm", ["hi"])).toBe("unused");
  });

  it("mocks tools, runs module tools, and blocks tabs", async () => {
    const s = new TestSession(host, new Set());
    const api = s.handler("step1");
    s.mock("tool", { name: "read_page", result: { text: "page" } });
    expect(await api("tool", ["read_page", {}])).toEqual({ text: "page" });
    expect(await api("tool", ["mod_tool", {}])).toBe("from module");
    await expect(api("tool", ["navigate", { url: "https://x" }])).rejects.toThrow(/not mocked/);
    await expect(api("tabs.open", ["https://x"])).rejects.toThrow(/t\.real\("tabs"\)/);
    expect(await api("tabs.list", [])).toEqual([]);
  });

  it("makes calls real only after the user allows it, once per run", async () => {
    const real = new Set<"llm" | "tool" | "tabs" | "writes">();
    const s = new TestSession(host, real);
    allow = false;
    await expect(s.allowReal(["llm"])).rejects.toThrow(/declined/);
    await expect(s.allowReal(["nope"])).rejects.toThrow(/takes/);
    allow = true;
    await s.allowReal(["llm"]);
    expect(await s.handler("step1")("llm", ["hi"])).toBe("real reply");
    // The next test of the run doesn't ask again.
    allow = false;
    await expect(new TestSession(host, real).allowReal(["llm"])).resolves.toEqual(["llm"]);
  });
});

describe("test harness", () => {
  type Api = Record<string, unknown> & { test: Record<string, (...a: unknown[]) => Promise<unknown>> };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<unknown>;

  function fakeApi(): Api {
    return {
      log: async () => null,
      module: async () => ({}),
      testFilter: "",
      test: {
        begin: async () => null,
        end: async () => ({ appErrors: [], logs: [] }),
        block: async (_target, o) => ({ echo: (o as { input?: unknown }).input }),
        mock: async () => null,
      },
    };
  }

  const run = async (code: string, api: Api = fakeApi()) => {
    testHarness();
    return (await new AsyncFunction("args", "api", `"use strict";\n${wrapTestFile(code)}`)({}, api)) as Array<{ name: string; status: string; error?: string }>;
  };

  it("runs tests and reports pass, fail and error", async () => {
    const results = await run(`
describe("group", () => {
  test("passes", async (t) => { expect(await t.block({ input: 2 })).toEqual({ echo: 2 }); });
  test("fails", () => { expect([1, 2]).toHaveLength(3); });
});
test("errors", () => { null.x; });
test("negates and throws", async () => {
  expect("abc").not.toContain("z");
  expect({ a: [1, { b: 2 }] }).toEqual({ a: [1, { b: 2 }] });
  await expect(() => { throw new Error("nope 42"); }).toThrow(/42/);
  await expect(Promise.reject(new Error("bad"))).rejects.toThrow("bad");
});`);
    expect(results.map((r) => [r.name, r.status])).toEqual([
      ["group › passes", "pass"],
      ["group › fails", "fail"],
      ["errors", "error"],
      ["negates and throws", "pass"],
    ]);
    expect(results[1].error).toMatch(/expected \[1,2\] to have length 3, but its length is 2/);
  });

  it("filters by name, times out, and fails a file without tests", async () => {
    const api = fakeApi();
    api.testFilter = "second";
    const r = await run(`test("first", () => {}); test("second", () => {});`, api);
    expect(r.map((x) => x.name)).toEqual(["second"]);
    const slow = await run(`test("slow", async (t) => { t.timeout(30); await new Promise((r) => setTimeout(r, 200)); });`);
    expect(slow[0]).toMatchObject({ status: "error", error: expect.stringMatching(/did not finish within 30 ms/) });
    await expect(run(`const x = 1;`)).rejects.toThrow(/defines no tests/);
  });

  it("fails a passing test when the app reported errors, unless allowed", async () => {
    const api = fakeApi();
    api.test.end = async () => ({ appErrors: ["TypeError: x\n  at app.js line 3:1: x()"], logs: [] });
    const r = await run(`test("a", () => {}); test("b", (t) => { t.allowErrors(); });`, api);
    expect(r.map((x) => x.status)).toEqual(["fail", "pass"]);
  });
});
