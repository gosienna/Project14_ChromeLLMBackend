import { describe, expect, it } from "vitest";
import { backendStatus, defaultFor, statusText, type BackendFacts } from "../src/shared/backend-status";
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings";
import { addBlock, backendUses, emptyWorkflow, replaceBackend, setLlmRoles } from "../src/ui/workflow/model";
import { exportWorkflow, importWorkflow } from "../src/ui/workflow/portable";

function facts(over: { settings?: (s: Settings) => void; keys?: string[]; locked?: boolean; permitted?: string[]; localIds?: string[] } = {}): BackendFacts {
  const settings: Settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  over.settings?.(settings);
  return {
    settings,
    keystore: { locked: !!over.locked, unlocked: !over.locked, providers: over.keys ?? [] },
    permitted: over.permitted ?? [],
    modelLists: {},
    localIds: over.localIds ?? [],
  };
}

const anthropicOn = (s: Settings) => (s.providers.anthropic.enabled = true);

describe("backend status", () => {
  it("follows the router's checks in order", () => {
    expect(backendStatus("anthropic:claude-opus-5-5", facts())).toBe("off");
    expect(backendStatus("anthropic", facts({ settings: anthropicOn }))).toBe("no-permission");
    expect(backendStatus("anthropic", facts({ settings: anthropicOn, permitted: ["anthropic"] }))).toBe("no-key");
    expect(backendStatus("anthropic", facts({ settings: anthropicOn, permitted: ["anthropic"], keys: ["anthropic"], locked: true }))).toBe("keystore-locked");
    const ready = facts({ settings: anthropicOn, permitted: ["anthropic"], keys: ["anthropic"] });
    expect(backendStatus("anthropic", ready)).toBe("ok");
    expect(backendStatus("anthropic:claude-opus-5-5", ready)).toBe("ok");
    expect(backendStatus("anthropic:no-such-model", ready)).toBe("unknown-model");
    expect(backendStatus("mycustom:x", ready)).toBe("unknown-provider");
  });

  it("local: the configured one always, a named one when downloaded; Ollama when connected", () => {
    expect(backendStatus("local", facts())).toBe("ok");
    expect(backendStatus("local:qwen", facts())).toBe("local-missing");
    expect(backendStatus("local:qwen", facts({ localIds: ["local:qwen"] }))).toBe("ok");
    expect(backendStatus("ollama:llama3:8b", facts())).toBe("unknown-provider");
    const ollama = facts({ settings: (s) => (s.ollama = { url: "http://localhost:11434/v1", model: "qwen3", models: ["qwen3", "llama3:8b"] }), permitted: ["ollama"] });
    expect(backendStatus("ollama:llama3:8b", ollama)).toBe("ok");
    expect(statusText("ollama:x", "unknown-provider", facts())).toBe("Ollama isn't connected");
  });

  it("defaults: the provider's own model, the configured local model, else the user's default", () => {
    const ready = facts({ settings: anthropicOn, permitted: ["anthropic"], keys: ["anthropic"] });
    expect(defaultFor("anthropic:no-such-model", ready)).toBe("anthropic");
    expect(defaultFor("anthropic:claude-opus-5-5", facts())).toBeUndefined();
    expect(defaultFor("local:qwen", facts())).toBe("local");
    expect(defaultFor("openai", facts())).toBeUndefined();
  });
});

describe("rewriting missing backends", () => {
  function wf() {
    const w = emptyWorkflow();
    w.defaultBackend = "anthropic:claude-opus-5-5";
    setLlmRoles(w, "global", { qa: "anthropic:claude-opus-5-5" });
    const a = addBlock(w, { title: "A" });
    a.backend = "anthropic:claude-opus-5-5";
    setLlmRoles(w, a.id, { extract: "anthropic:claude-opus-5-5", fast: "local:qwen" });
    const b = addBlock(w, { title: "B" });
    b.backend = "anthropic:claude-opus-5-5";
    return { w, a, b };
  }

  it("lists every use", () => {
    const { w, a } = wf();
    expect(backendUses(w).map((u) => u.where)).toEqual(["Workflow default", "Workflow · role qa", 'Block "A" · backend', 'Block "A" · role extract', 'Block "A" · role fast', 'Block "B" · backend']);
    expect(backendUses(w, new Set([a.id])).length).toBe(3);
  });

  it("clears backend fields and gives roles the fallback", () => {
    const { w, a, b } = wf();
    replaceBackend(w, "anthropic:claude-opus-5-5", undefined, "local");
    expect(w.defaultBackend).toBeUndefined();
    expect(w.llms).toEqual({ qa: "local" });
    expect(a.backend).toBeUndefined();
    expect(a.llms).toEqual({ extract: "local", fast: "local:qwen" });
    expect(b.backend).toBeUndefined();
    replaceBackend(w, "local:qwen", "local", "x");
    expect(a.llms!.fast).toBe("local");
  });

  it("touches only the given blocks", () => {
    const { w, a, b } = wf();
    replaceBackend(w, "anthropic:claude-opus-5-5", "anthropic", "local", new Set([a.id]));
    expect(a.backend).toBe("anthropic");
    expect(a.llms!.extract).toBe("anthropic");
    expect(b.backend).toBe("anthropic:claude-opus-5-5");
    expect(w.defaultBackend).toBe("anthropic:claude-opus-5-5");
  });

  it("the reviewed mark stays in this browser", () => {
    const { w } = wf();
    w.backendsReviewed = true;
    const file = exportWorkflow(w);
    expect(JSON.stringify(file)).not.toContain("backendsReviewed");
    expect(importWorkflow(JSON.stringify(file)).backendsReviewed).toBeUndefined();
  });
});
