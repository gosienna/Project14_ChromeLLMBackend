import { describe, expect, it } from "vitest";
import { emptyWorkflow, type Block, type Workflow } from "../src/ui/workflow/model";
import { installSummary } from "../src/ui/workflow/install-summary";

const block = (patch: Partial<Block>): Block => ({
  id: `b${Math.random()}`, title: "B", instruction: "", position: { x: 0, y: 0 }, components: [], ...patch,
} as Block);

describe("installSummary", () => {
  it("counts code, backends, tools, page blocks and modules", () => {
    const wf: Workflow = {
      ...emptyWorkflow(),
      globals: [{ id: "g", name: "util.js", kind: "script", content: "export const x = 1", updatedAt: 0 }],
      modules: [{ name: "pdfjs", version: "4.2" }, { name: "chart" }],
      blocks: [
        block({ title: "Summarize", backend: "anthropic", components: [
          { id: "c1", name: "main.js", kind: "script", content: 'const t = await api.tool("read_page", {}); return api.llm({ prompt: t });', updatedAt: 0 },
          { id: "c2", name: "data.json", kind: "dataset", content: "[]", updatedAt: 0 },
        ] }),
        block({ title: "Helper", location: "page", page: { matches: ["https://docs.google.com/*"] }, components: [{ id: "c3", name: "index.html", kind: "html", content: "<p>hi</p>", updatedAt: 0 }] }),
        block({ title: "Everywhere", location: "page", page: { matches: [] } }),
      ],
    };
    const s = installSummary(wf);
    expect(s).toMatchObject({ blocks: 3, scripts: 3, usesLlm: true, backends: ["anthropic"], tools: ["read_page"], modules: ["pdfjs 4.2", "chart"] });
    expect(s.pageBlocks).toEqual([
      { title: "Helper", sites: ["https://docs.google.com/*"], everySite: false },
      { title: "Everywhere", sites: ["https://*/*", "http://*/*"], everySite: true },
    ]);
  });

  it("is empty for an empty workflow", () => {
    expect(installSummary(emptyWorkflow())).toMatchObject({ blocks: 0, scripts: 0, usesLlm: false, backends: [], tools: [], pageBlocks: [], modules: [], files: { count: 0, bytes: 0 } });
  });
});
