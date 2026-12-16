import { describe, expect, it } from "vitest";
import { isKnownModel } from "../src/background/models";
import { splitBackendId } from "../src/shared/settings";
import type { ToolContext } from "../src/ui/tools/builtin";
import { WORKFLOW_TOOLS, type WorkflowHost } from "../src/ui/tools/workflow";
import { addBlock, CHAT_ROLE, checkLlmRoles, emptyWorkflow, GLOBAL, llmRoleError, mergeWorkflow, resolveLlm, setLlmRoles, visibleLlmRoles, type Workflow } from "../src/ui/workflow/model";
import { exportBlock, exportWorkflow, importBlock, importWorkflow } from "../src/ui/workflow/portable";
import { llmInput } from "../src/ui/workflow/runtime";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe("backend ids", () => {
  it("split on the first colon only", () => {
    expect(splitBackendId("local")).toEqual({ provider: "local" });
    expect(splitBackendId("anthropic")).toEqual({ provider: "anthropic" });
    expect(splitBackendId("local:qwen2.5-0.5b-instruct")).toEqual({ provider: "local", model: "qwen2.5-0.5b-instruct" });
    expect(splitBackendId("anthropic:claude-opus-5-5")).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
    expect(splitBackendId("ollama:llama3:8b")).toEqual({ provider: "ollama", model: "llama3:8b" });
    expect(splitBackendId("openrouter:anthropic/claude-x")).toEqual({ provider: "openrouter", model: "anthropic/claude-x" });
    expect(splitBackendId("anthropic:")).toEqual({ provider: "anthropic" });
  });

  it("know only the provider's models", () => {
    expect(isKnownModel("anthropic", "claude-opus-5-5", "claude-haiku-5-5", {})).toBe(true);
    expect(isKnownModel("anthropic", "my-typo", "claude-haiku-5-5", {})).toBe(false);
    expect(isKnownModel("anthropic", "custom-id", "custom-id", {})).toBe(true);
    expect(isKnownModel("ollama", "llama3:8b", "qwen3", {}, ["llama3:8b"])).toBe(true);
    expect(isKnownModel("ollama", "mistral", "qwen3", {}, ["llama3:8b"])).toBe(false);
    const lists = { openrouter: { fetchedAt: 1, okAt: 1, models: [{ id: "x/new", name: "New", input: ["text" as const], contextWindow: 1000, tools: "native" as const }] } };
    expect(isKnownModel("openrouter", "x/new", "", lists)).toBe(true);
  });
});

function roleWorkflow(): { wf: Workflow; a: string; b: string } {
  const wf = emptyWorkflow();
  wf.defaultBackend = "local";
  const a = addBlock(wf, { title: "A" });
  const b = addBlock(wf, { title: "B" });
  b.parentId = a.id;
  return { wf, a: a.id, b: b.id };
}

describe("LLM roles", () => {
  it("resolve from the block, its ancestors, then the workflow", () => {
    const { wf, a, b } = roleWorkflow();
    setLlmRoles(wf, GLOBAL, { qa: "gemini:gemini-flash", extract: "anthropic" });
    setLlmRoles(wf, a, { extract: "anthropic:claude-opus-5-5" });
    expect(resolveLlm(wf, b, "qa", "fb")).toBe("gemini:gemini-flash");
    expect(resolveLlm(wf, b, "extract", "fb")).toBe("anthropic:claude-opus-5-5");
    expect(resolveLlm(wf, GLOBAL, "extract", "fb")).toBe("anthropic");
    expect(resolveLlm(wf, b, undefined, "fb")).toBe("local");
    expect(() => resolveLlm(wf, b, "missing", "fb")).toThrow(/No LLM role "missing"/);
    expect(visibleLlmRoles(wf, b).map((r) => [r.role, r.id])).toEqual([["extract", "anthropic:claude-opus-5-5"], ["qa", "gemini:gemini-flash"]]);
  });

  it("the chat role falls back to the backend", () => {
    const { wf, a } = roleWorkflow();
    wf.blocks.find((x) => x.id === a)!.backend = "openai";
    expect(resolveLlm(wf, a, CHAT_ROLE, "fb")).toBe("openai");
    setLlmRoles(wf, a, { chat: "anthropic:claude-opus-5-5" });
    expect(resolveLlm(wf, a, CHAT_ROLE, "fb")).toBe("anthropic:claude-opus-5-5");
    setLlmRoles(wf, a, { chat: "" });
    expect(wf.blocks.find((x) => x.id === a)!.llms).toBeUndefined();
  });

  it("check names and ids", () => {
    expect(llmRoleError("extract")).toBeNull();
    expect(llmRoleError("default")).toMatch(/not a role name/);
    expect(llmRoleError("Bad Name")).toMatch(/lowercase/);
    expect(() => checkLlmRoles({ qa: "not an id!" })).toThrow(/not a backend id/);
    expect(() => checkLlmRoles([])).toThrow();
    expect(() => checkLlmRoles(Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`r${i}`, "local"])))).toThrow(/at most/);
  });

  it("merge like other block settings", () => {
    const { wf, a } = roleWorkflow();
    const base = clone(wf);
    const local = clone(wf);
    const stored = clone(wf);
    setLlmRoles(local, a, { qa: "local" });
    stored.name = "Renamed elsewhere";
    const m = mergeWorkflow(base, local, stored);
    expect(m.blocks.find((x) => x.id === a)!.llms).toEqual({ qa: "local" });
    expect(m.name).toBe("Renamed elsewhere");
  });

  it("api.llm takes use", () => {
    expect(llmInput({ prompt: "hi", use: "extract" }).use).toBe("extract");
    expect(llmInput("hi").use).toBeUndefined();
    expect(() => llmInput({ prompt: "hi", use: 3 })).toThrow(/role/);
  });
});

describe("LLM roles in files", () => {
  it("round-trip with exact model ids in requires and the summary", () => {
    const { wf, a } = roleWorkflow();
    setLlmRoles(wf, GLOBAL, { qa: "gemini:gemini-flash" });
    setLlmRoles(wf, a, { extract: "anthropic:claude-opus-5-5" });
    const file = exportWorkflow(wf);
    expect(file.workflow.llms).toEqual({ qa: "gemini:gemini-flash" });
    expect(file.requires.backends).toEqual(["anthropic:claude-opus-5-5", "gemini:gemini-flash", "local"]);
    expect(file.summary).toContain("LLM roles: extract → anthropic:claude-opus-5-5, qa → gemini:gemini-flash");
    const back = importWorkflow(JSON.stringify(file));
    expect(back.llms).toEqual({ qa: "gemini:gemini-flash" });
    expect(back.blocks.find((x) => x.title === "A")!.llms).toEqual({ extract: "anthropic:claude-opus-5-5" });
  });

  it("refuse bad roles", () => {
    const { wf, a } = roleWorkflow();
    setLlmRoles(wf, a, { qa: "local" });
    const file = exportWorkflow(wf) as unknown as { workflow: { blocks: Array<{ llms?: Record<string, string> }> } };
    file.workflow.blocks[0].llms = { "Bad Role": "local" };
    expect(() => importWorkflow(JSON.stringify(file))).toThrow(/LLM role/);
    file.workflow.blocks[0].llms = { qa: "bad id!" };
    expect(() => importWorkflow(JSON.stringify(file))).toThrow(/backend id/);
  });

  it("a block file carries the workflow roles it inherits", () => {
    const { wf, a } = roleWorkflow();
    setLlmRoles(wf, GLOBAL, { qa: "gemini:gemini-flash" });
    setLlmRoles(wf, a, { extract: "anthropic:claude-opus-5-5" });
    const file = exportBlock(wf, a);
    expect(file.block.llms).toEqual({ extract: "anthropic:claude-opus-5-5", qa: "gemini:gemini-flash" });
    expect(importBlock(JSON.stringify(file)).blocks[0].llms).toEqual(file.block.llms);
  });
});

describe("LLM role tools", () => {
  const setup = () => {
    const { wf, a } = roleWorkflow();
    const host = {
      get: () => wf,
      scope: () => a,
      commit: () => {},
      backends: async () => ["local", "anthropic", "anthropic:claude-opus-5-5"],
      backendChoices: async () => [["local", "Local · Qwen", "Local"], ["anthropic:claude-opus-5-5", "Anthropic · Claude Opus 5.5", "Anthropic"]],
    } as unknown as WorkflowHost;
    const ctx = { workflow: host } as unknown as ToolContext;
    const run = (name: string, args: Record<string, unknown> = {}) => WORKFLOW_TOOLS.find((t) => t.name === name)!.run(args, ctx);
    return { wf, a, run };
  };

  it("llm_backends lists ids with labels", async () => {
    const { run } = setup();
    const r = (await run("llm_backends")) as { backends: Array<{ id: string; label: string; provider?: string }> };
    expect(r.backends[1]).toEqual({ id: "anthropic:claude-opus-5-5", label: "Anthropic · Claude Opus 5.5", provider: "Anthropic" });
  });

  it("block_update and workflow_update set and clear roles, only with ids set up here", async () => {
    const { wf, a, run } = setup();
    await run("block_update", { llms: { extract: "anthropic:claude-opus-5-5", chat: "local" } });
    expect(wf.blocks.find((x) => x.id === a)!.llms).toEqual({ extract: "anthropic:claude-opus-5-5", chat: "local" });
    await run("block_update", { llms: { chat: "" } });
    expect(wf.blocks.find((x) => x.id === a)!.llms).toEqual({ extract: "anthropic:claude-opus-5-5" });
    await expect(run("block_update", { llms: { qa: "gemini:nope" } })).rejects.toThrow(/not set up/);
    await run("workflow_update", { llms: { qa: "anthropic" } });
    expect(wf.llms).toEqual({ qa: "anthropic" });
  });
});
