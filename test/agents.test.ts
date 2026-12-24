import { describe, expect, it, vi } from "vitest";
import { AgentLink, linkError } from "../src/background/agent-link";
import { PLAIN_TEXT_CALLS } from "../src/offscreen/tools/prompted";
import { withTools } from "../src/offscreen/tools/with-tools";
import type { ToolDecl } from "../src/shared/protocol";
import { AgentBackend, AgentCalls } from "../src/offscreen/agent-backend";
import type { FromHelper, ToHelper } from "../src/shared/agent-protocol";
import { AGENTS, isAgentId, withModels, type AgentFacts } from "../src/shared/agents";
import { backendStatus, defaultFor, statusText, type BackendFacts } from "../src/shared/backend-status";
import { allProviders, DEFAULT_SETTINGS } from "../src/shared/settings";

const event = <T extends unknown[]>() => {
  const fns: Array<(...a: T) => void> = [];
  return { addListener: (f: (...a: T) => void) => void fns.push(f), emit: (...a: T) => fns.forEach((f) => f(...a)) };
};

function fakeLink(protocol = 1) {
  const ports: Array<{ sent: ToHelper[]; onMessage: ReturnType<typeof event<[unknown]>>; onDisconnect: ReturnType<typeof event<[]>>; postMessage(m: ToHelper): void; disconnect(): void }> = [];
  let error: string | undefined;
  const link = new AgentLink({
    connect() {
      const p = {
        sent: [] as ToHelper[], onMessage: event<[unknown]>(), onDisconnect: event<[]>(), disconnect: vi.fn(),
        postMessage(m: ToHelper) {
          p.sent.push(m);
          if (m.type === "hello") queueMicrotask(() => p.onMessage.emit({ type: "hello", id: m.id, protocol, version: "9" }));
        },
      };
      ports.push(p);
      return p as any;
    },
    lastError: () => error,
  });
  return { link, ports, fail: (e: string) => ((error = e), ports.at(-1)!.onDisconnect.emit()) };
}
const generate = (id: string): Extract<ToHelper, { type: "generate" }> => ({ type: "generate", id, agent: "grok-cli", messages: [{ role: "user", content: "hi" }] });

describe("agent ids", () => {
  it("are not providers, and don't clash with one", () => {
    const providers = allProviders(DEFAULT_SETTINGS).map((p) => p.id);
    expect(AGENTS.map((a) => a.id)).toEqual(["grok-cli", "codex-cli", "claude-code", "gemini-cli"]);
    for (const a of AGENTS) expect(providers).not.toContain(a.id);
    for (const id of ["grok-cli:grok-4.5", "codex-cli:gpt-6.3-astra", "claude-code:sonnet", "gemini-cli:gemini-3.8-flash"]) {
      expect(isAgentId(id)).toBe(true);
    }
    for (const id of ["xai", "openai", "anthropic", "gemini"]) expect(isAgentId(id)).toBe(false);
  });
});

describe("the worker's link to the helper", () => {
  it("greets once, matches replies to requests, and drops malformed ones", async () => {
    const { link, ports } = fakeLink();
    const a: FromHelper[] = [];
    const b: FromHelper[] = [];
    await Promise.all([link.request(generate("a"), (m) => a.push(m)), link.request(generate("b"), (m) => b.push(m))]);
    expect(ports.length).toBe(1);
    expect(ports[0].sent.map((m) => m.type)).toEqual(["hello", "generate", "generate"]);
    ports[0].onMessage.emit({ type: "text", id: "b", text: "B" });
    ports[0].onMessage.emit({ type: "text", id: "a", text: "A", extra: 1 });
    ports[0].onMessage.emit({ type: "done", id: "b" });
    ports[0].onMessage.emit({ type: "text", id: "b", text: "late" });
    expect([a, b]).toEqual([[], [{ type: "text", id: "b", text: "B" }, { type: "done", id: "b" }]]);
  });

  it("fails what was running when the helper ends, and connects again next time", async () => {
    const { link, ports, fail } = fakeLink();
    const got: FromHelper[] = [];
    await link.request(generate("a"), (m) => got.push(m));
    fail("Native host has exited.");
    expect(got).toEqual([{ type: "error", id: "a", name: "OperationError", message: "The helper stopped" }]);
    await link.request(generate("b"), () => {});
    expect(ports.length).toBe(2);
  });

  it("refuses a helper with another protocol version", async () => {
    const { link } = fakeLink(2);
    const got: FromHelper[] = [];
    await link.request(generate("a"), (m) => got.push(m));
    expect(got.length).toBe(1);
    expect(got[0]).toMatchObject({ type: "error", id: "a" });
    await expect(link.hello()).rejects.toThrow("different versions");
  });

  it("explains Chrome's errors", () => {
    expect(linkError("Specified native messaging host not found.")).toContain("isn't installed");
    expect(linkError("Access to the specified native messaging host is forbidden.")).toContain("doesn't allow this extension");
  });
});

describe("the agent backend", () => {
  const spec = { kind: "agent" as const, agent: "grok-cli", name: "Grok CLI", model: "m" };
  const opts = { temperature: 1, topK: 1 };
  function setup(answer: (id: string, calls: AgentCalls) => void) {
    const sent: ToHelper[] = [];
    const calls: AgentCalls = new AgentCalls((m) => {
      sent.push(m);
      if (m.type === "generate") queueMicrotask(() => answer(m.id, calls));
      return true;
    });
    return { sent, calls, backend: new AgentBackend(spec, calls) };
  }
  async function collect(gen: AsyncGenerator<string, unknown>) {
    let text = "";
    for await (const t of gen) text += t;
    return text;
  }

  it("streams text and thinking, and counts tokens", async () => {
    const { backend, sent } = setup((id, c) => {
      c.receive({ type: "thought", id, text: "hm" });
      c.receive({ type: "text", id, text: "Hel" });
      c.receive({ type: "text", id, text: "lo" });
      c.receive({ type: "done", id });
    });
    const thoughts: string[] = [];
    const gen = backend.generate([{ role: "system", content: "S" }, { role: "user", content: "hi" }], { ...opts, onReasoning: (t) => thoughts.push(t) }, new AbortController().signal);
    expect(await collect(gen)).toBe("Hello");
    expect(thoughts).toEqual(["hm"]);
    expect(sent).toEqual([{ type: "generate", id: expect.any(String), agent: "grok-cli", model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "hi" }] }]);
  });

  it("reminds the agent to type tool calls as text, only when it has tools", async () => {
    const { backend, sent } = setup((id, c) => {
      c.receive({ type: "text", id, text: 'Reading.<tool_call>{"name":"look","arguments":{}}</tool_call>' });
      c.receive({ type: "done", id });
    });
    const ask = async (tools?: ToolDecl[]) => {
      const gen = withTools(backend).generate([{ role: "user", content: "hi" }], { ...opts, tools }, new AbortController().signal);
      let step = await gen.next();
      while (!step.done) step = await gen.next();
      return step.value.toolCalls?.map((c) => c.name);
    };
    expect(await ask([{ name: "look", description: "", inputSchema: {} }])).toEqual(["look"]);
    expect(await ask()).toBeUndefined();
    const last = sent.filter((m) => m.type === "generate").map((m) => m.messages.at(-1)!.content);
    expect(last).toEqual([`hi\n\n${PLAIN_TEXT_CALLS}`, "hi"]);
  });

  it("aborts at the helper, keeps error names, and never hangs without a worker", async () => {
    const ctl = new AbortController();
    const slow = setup(() => ctl.abort());
    await expect(collect(slow.backend.generate([{ role: "user", content: "x" }], opts, ctl.signal))).rejects.toMatchObject({ name: "AbortError" });
    expect(slow.sent.map((m) => m.type)).toEqual(["generate", "abort"]);

    const bad = setup((id, c) => c.receive({ type: "error", id, name: "NotAllowedError", message: "no" }));
    await expect(collect(bad.backend.generate([{ role: "user", content: "x" }], opts, new AbortController().signal))).rejects.toMatchObject({ name: "NotAllowedError", message: "no" });

    const lost = setup((_id, c) => c.failAll());
    await expect(collect(lost.backend.generate([{ role: "user", content: "x" }], opts, new AbortController().signal))).rejects.toThrow("connection to the helper was lost");
    const offline = new AgentBackend(spec, new AgentCalls(() => false));
    await expect(collect(offline.generate([{ role: "user", content: "x" }], opts, new AbortController().signal))).rejects.toThrow("restarting");
  });
});

describe("models a running CLI reports", () => {
  const m = (id: string) => ({ id, name: id });
  const status = (state: "ready" | "error" = "ready") => ({ time: 1, helper: "1", agents: [{ id: "grok-cli", state, models: [m("a")] }] });
  const ids = (s: ReturnType<typeof withModels>) => s?.agents[0].models.map((x) => x.id);

  it("replace the saved list, and keep the default first when the chat named a model", () => {
    expect(ids(withModels(status(), "grok-cli", [m("b"), m("a")], false))).toEqual(["b", "a"]);
    expect(ids(withModels(status(), "grok-cli", [m("b"), m("a")], true))).toEqual(["a", "b"]);
    expect(ids(withModels(status(), "grok-cli", [m("b"), m("c")], true))).toEqual(["b", "c"]);
  });

  it("change nothing when they are the same, or the agent isn't ready", () => {
    expect(withModels(status(), "grok-cli", [m("a")], false)).toBeNull();
    expect(withModels(status("error"), "grok-cli", [m("b")], false)).toBeNull();
    expect(withModels(undefined, "grok-cli", [m("b")], false)).toBeNull();
  });
});

describe("agent status", () => {
  const facts = (agents?: AgentFacts): BackendFacts => ({ settings: DEFAULT_SETTINGS, keystore: { locked: false, unlocked: true, providers: [] }, permitted: [], modelLists: {}, localIds: [], agents });
  const info = (state: any, detail?: string) => ({ on: true, status: { time: 1, helper: "1", agents: [{ id: "grok-cli", state, detail, models: [{ id: "a", name: "a" }] }] } });

  it("goes from off to ready", () => {
    expect(backendStatus("grok-cli", facts())).toBe("agents-off");
    expect(backendStatus("grok-cli", facts({ on: true }))).toBe("helper-missing");
    const missing = facts({ on: true, status: { time: 1, error: "The helper isn't installed", agents: [] } });
    expect(statusText("grok-cli", backendStatus("grok-cli", missing), missing)).toBe("The helper isn't installed");
    const noKey = facts(info("no-key", "Give it a key"));
    expect(backendStatus("grok-cli", noKey)).toBe("agent-no-key");
    expect(statusText("grok-cli", "agent-no-key", noKey)).toBe("Give it a key");
    const ready = facts(info("ready"));
    expect(["grok-cli", "grok-cli:a", "grok-cli:b"].map((id) => backendStatus(id, ready))).toEqual(["ok", "ok", "unknown-model"]);
    expect(defaultFor("grok-cli:b", ready)).toBe("grok-cli");
    expect(defaultFor("grok-cli", facts())).toBeUndefined();
  });
});
