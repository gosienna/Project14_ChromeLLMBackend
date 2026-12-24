import { describe, expect, it } from "vitest";
import {
  checkGeometry,
  checkPageConfig,
  cleanAttr,
  describeMatches,
  effectiveMatches,
  cleanCss,
  isExtensionPage,
  matchPattern,
  parseIndex,
  pageMatches,
  parsePageBlockMessage,
  patternError,
  permissionOrigins,
  scriptMatches,
  TokenBook,
  TOKEN_TTL_MS,
} from "../src/shared/page-blocks";
import type { ToolContext } from "../src/ui/tools/builtin";
import { WORKFLOW_TOOLS, type WorkflowHost } from "../src/ui/tools/workflow";
import { addBlock, emptyWorkflow, mergeWorkflow, pageBlockIndex, writeComponent, type Workflow } from "../src/ui/workflow/model";
import { exportWorkflow, importWorkflow } from "../src/ui/workflow/portable";

describe("page patterns", () => {
  it("accepts Chrome-style http(s) patterns and refuses the rest", () => {
    for (const p of ["https://example.com/*", "*://*.example.com/orders/*", "http://localhost:8790/*", "http://localhost:*/a.html", "https://*/*"]) expect(patternError(p)).toBeNull();
    for (const p of ["example.com", "ftp://x.com/*", "https://exa mple.com/*", "file:///etc/*", "<all_urls>", "https://example.com", "", 3]) expect(patternError(p)).not.toBeNull();
  });

  it("matches scheme, host, subdomains, port and path (query included, hash not)", () => {
    expect(matchPattern("https://example.com/*", "https://example.com/a?b=1#c")).toBe(true);
    expect(matchPattern("https://example.com/*", "http://example.com/a")).toBe(false);
    expect(matchPattern("*://example.com/*", "http://example.com/a")).toBe(true);
    expect(matchPattern("https://*.example.com/*", "https://shop.example.com/x")).toBe(true);
    expect(matchPattern("https://*.example.com/*", "https://example.com/x")).toBe(true);
    expect(matchPattern("https://*.example.com/*", "https://badexample.com/x")).toBe(false);
    expect(matchPattern("https://example.com/orders/*", "https://example.com/cart")).toBe(false);
    expect(matchPattern("https://example.com/search?q=*", "https://example.com/search?q=cats")).toBe(true);
    expect(matchPattern("http://localhost:8790/*", "http://localhost:8790/x")).toBe(true);
    expect(matchPattern("http://localhost:8790/*", "http://localhost:9000/x")).toBe(false);
    expect(matchPattern("http://localhost/*", "http://localhost:9000/x")).toBe(true);
    expect(matchPattern("https://example.com/*", "chrome://settings/")).toBe(false);
  });

  it("derives host permissions and content-script matches", () => {
    expect(permissionOrigins(["*://Shop.example.com/a/*", "https://x.org/*"])).toEqual(["http://shop.example.com/*", "https://shop.example.com/*", "https://x.org/*"]);
    expect(scriptMatches(["http://localhost:8790/a.html", "https://x.org/b/*"])).toEqual(["http://localhost/a.html", "https://x.org/b/*"]);
  });
});

describe("surface geometry and page config", () => {
  it("keeps valid geometry and refuses unknown fields and bad lengths", () => {
    expect(checkGeometry({ place: { right: 16, bottom: "5vh", width: "40%" }, drag: false, z: 3 })).toEqual({ place: { right: "16px", bottom: "5vh", width: "40%" }, drag: false, z: 3 });
    expect(checkGeometry({ anchor: { selector: "h1", side: "after", offset: 8 } })).toEqual({ anchor: { selector: "h1", side: "after", offset: 8 } });
    expect(() => checkGeometry({ place: { width: "calc(1px + url(x))" } })).toThrow(/length/);
    expect(() => checkGeometry({ color: "red" })).toThrow(/not a surface field/);
    expect(() => checkGeometry({ anchor: { side: "after" } })).toThrow(/selector/);
    expect(() => checkGeometry({ z: 5000 })).toThrow(/z/);
  });

  it("checks a page config and never takes `enabled` from outside", () => {
    expect(checkPageConfig({ matches: ["https://a.com/*", "https://a.com/*"], start: "auto", enabled: true })).toEqual({ matches: ["https://a.com/*"], start: "auto" });
    expect(() => checkPageConfig({ matches: ["nope"] })).toThrow(/URL pattern/);
    expect(() => checkPageConfig({ matches: [], start: "later" })).toThrow(/start/);
  });
});

describe("the page-block index", () => {
  function wfWithPageBlock(enabled = true) {
    const wf = emptyWorkflow("w");
    const b = addBlock(wf, { title: "Translate" });
    b.location = "page";
    b.page = { matches: ["https://a.com/*"], enabled };
    writeComponent(wf, b.id, "index.html", "html", "<button>Go</button>");
    const other = addBlock(wf, { title: "Canvas block" });
    writeComponent(wf, other.id, "main.js", "script", "return 1");
    return { wf, b };
  }

  it("lists only switched-on page blocks of allowed workflows with something to run, without code", () => {
    const { wf, b } = wfWithPageBlock();
    const index = pageBlockIndex([wf]);
    expect(index).toEqual([{ wf: wf.id, block: b.id, title: "Translate", matches: ["https://a.com/*"], start: "button" }]);
    expect(JSON.stringify(index)).not.toContain("button>");
    expect(pageBlockIndex([{ ...wf, untrusted: true }])).toEqual([]);
    expect(pageBlockIndex([wfWithPageBlock(false).wf])).toEqual([]);
    const empty = wfWithPageBlock().wf;
    empty.blocks[0].components = [];
    expect(pageBlockIndex([empty])).toEqual([]);
  });

  it("treats no URL patterns as every website (http and https)", () => {
    const { wf, b } = wfWithPageBlock();
    b.page = { matches: [], enabled: true };
    expect(pageBlockIndex([wf])[0].matches).toEqual(["https://*/*", "http://*/*"]);
    expect(effectiveMatches([])).toEqual(["https://*/*", "http://*/*"]);
    expect(effectiveMatches(["https://a.com/*"])).toEqual(["https://a.com/*"]);
    expect(describeMatches([])).toBe("every website");
    expect(pageMatches({ matches: [] }, "https://news.example.com/a?b=1")).toBe(true);
    expect(pageMatches({ matches: [] }, "http://localhost:8790/x.html")).toBe(true);
    expect(pageMatches({ matches: [] }, "file:///tmp/a.html")).toBe(false);
    expect(pageMatches({ matches: [] }, "chrome://settings")).toBe(false);
    expect(pageMatches({ matches: ["https://a.com/*"] }, "https://b.com/")).toBe(false);
    expect(permissionOrigins(effectiveMatches([]))).toEqual(["http://*/*", "https://*/*"]);
    // Switched off, or an untrusted workflow: still nothing, all-sites or not.
    b.page.enabled = false;
    expect(pageBlockIndex([wf])).toEqual([]);
  });

  it("parses the stored index defensively", () => {
    expect(parseIndex([{ wf: "w", block: "b", title: "T", matches: ["https://a.com/*", "bad"], start: "auto" }, { wf: 1 }, null, { wf: "w", block: "c", title: "T", matches: ["bad"] }])).toEqual([
      { wf: "w", block: "b", title: "T", matches: ["https://a.com/*"], start: "auto" },
    ]);
    expect(parseIndex("x")).toEqual([]);
  });

  it("travels in exports (patterns, not the switch) and merges", () => {
    const { wf } = wfWithPageBlock();
    const file = JSON.stringify(exportWorkflow(wf));
    expect(file).not.toContain("enabled");
    const imported = importWorkflow(file);
    expect(imported.untrusted).toBe(true);
    expect(imported.blocks[0].location).toBe("page");
    expect(imported.blocks[0].page).toEqual({ matches: ["https://a.com/*"] });
    const base = structuredClone(wf);
    const local = structuredClone(wf);
    local.blocks[0].page = { matches: ["https://b.com/*"], enabled: true };
    expect(mergeWorkflow(base, local, structuredClone(wf)).blocks[0].page?.matches).toEqual(["https://b.com/*"]);
  });
});

describe("one-time tokens", () => {
  it("redeem once, from the tab they were issued for, before they expire", () => {
    let now = 1000;
    const book = new TokenBook({}, () => now);
    book.issue({ tabId: 5, wf: "w", block: "b", url: "https://a.com/" }, "tok1");
    expect(book.redeem("tok1", 6)).toBeNull();
    // A wrong tab spends it too.
    expect(book.redeem("tok1", 5)).toBeNull();
    book.issue({ tabId: 5, wf: "w", block: "b", url: "https://a.com/" }, "tok2");
    expect(book.redeem("tok2", 5)).toMatchObject({ tabId: 5, wf: "w", block: "b" });
    expect(book.redeem("tok2", 5)).toBeNull();
    book.issue({ tabId: 5, wf: "w", block: "b", url: "https://a.com/" }, "tok3");
    now += TOKEN_TTL_MS + 1;
    expect(book.redeem("tok3", 5)).toBeNull();
    book.issue({ tabId: 9, wf: "w", block: "b", url: "https://a.com/" }, "tok4");
    book.dropTab(9);
    expect(book.redeem("tok4", 9)).toBeNull();
    expect(book.redeem("__proto__", 5)).toBeNull();
  });
});

describe("messages and extension pages", () => {
  it("parses page-block messages strictly", () => {
    expect(parsePageBlockMessage({ type: "page-blocks:query" })).toEqual({ type: "page-blocks:query" });
    expect(parsePageBlockMessage({ type: "page-blocks:query", url: "https://evil/" })).toBeNull();
    expect(parsePageBlockMessage({ type: "page-blocks:redeem", token: "abcdefghijklmnop" })).toEqual({ type: "page-blocks:redeem", token: "abcdefghijklmnop" });
    expect(parsePageBlockMessage({ type: "page-blocks:redeem", token: "short" })).toBeNull();
    expect(parsePageBlockMessage({ type: "page-blocks:redeem", token: "abcdefghijklmnop", tabId: 3 })).toBeNull();
    expect(parsePageBlockMessage({ type: "page-blocks:off", wf: "wf_1", block: "s_2" })).toEqual({ type: "page-blocks:off", wf: "wf_1", block: "s_2" });
    expect(parsePageBlockMessage({ type: "page-blocks:off", wf: "wf_1" })).toBeNull();
    expect(parsePageBlockMessage({ type: "page-blocks:off", wf: "wf 1", block: "b" })).toBeNull();
    expect(parsePageBlockMessage({ type: "page-blocks:off", wf: "wf_1", block: "b", url: "https://x/" })).toBeNull();
  });

  it("recognizes the frame page by id and path, static or dynamic", () => {
    expect(isExtensionPage("chrome-extension://abc/ui/page-block.html#x", "/ui/page-block.html", "abc")).toBe(true);
    expect(isExtensionPage("chrome-extension://665ffdde-cbf4-498b-b668-29d6d4abf2b8/ui/page-block.html", "/ui/page-block.html", "abc")).toBe(true);
    expect(isExtensionPage("chrome-extension://other/ui/page-block.html", "/ui/page-block.html", "abc")).toBe(false);
    expect(isExtensionPage("https://abc/ui/page-block.html", "/ui/page-block.html", "abc")).toBe(false);
    expect(isExtensionPage("chrome-extension://abc/ui/workflow.html", "/ui/page-block.html", "abc")).toBe(false);
  });
});

describe("the sanitizer's rules", () => {
  it("drops handlers, script URLs and form targets; keeps data-* and safe links", () => {
    expect(cleanAttr("em", "onclick", "alert(1)")).toBeNull();
    expect(cleanAttr("em", "OnMouseOver", "x")).toBeNull();
    // Text edited in place: plain text only.
    expect(cleanAttr("span", "contenteditable", "plaintext-only")).toBe("plaintext-only");
    for (const v of ["true", "", "false", "inherit"]) expect(cleanAttr("span", "contenteditable", v)).toBeNull();
    expect(cleanAttr("a", "href", "javascript:alert(1)")).toBeNull();
    expect(cleanAttr("a", "href", " https://a.com/x ")).toBe("https://a.com/x");
    expect(cleanAttr("a", "href", "#top")).toBe("#top");
    expect(cleanAttr("img", "src", "data:image/svg+xml,<svg onload=alert(1)>")).toBeNull();
    expect(cleanAttr("div", "src", "https://a.com/x")).toBeNull();
    expect(cleanAttr("button", "formaction", "https://evil/")).toBeNull();
    expect(cleanAttr("button", "type", "submit")).toBeNull();
    expect(cleanAttr("button", "type", "button")).toBe("button");
    expect(cleanAttr("span", "style", "background: url(https://evil/)")).toBeNull();
    expect(cleanAttr("span", "style", "color: red")).toBe("color: red");
    expect(cleanAttr("span", "data-action", "translate")).toBe("translate");
    expect(cleanAttr("span", "srcdoc", "<script>")).toBeNull();
  });

  it("keeps CSS to styling", () => {
    expect(cleanCss(".tr { color: #555 }")).toBe(".tr { color: #555 }");
    expect(() => cleanCss("@import url(https://evil/x.css);")).toThrow(/@import/);
    expect(() => cleanCss("p { background: url(https://evil/) }")).toThrow(/url/);
  });
});

describe("the LLM's page-block fields", () => {
  function host(wf: Workflow) {
    const h: WorkflowHost = {
      get: () => wf,
      scope: () => wf.blocks[0]?.id ?? "global",
      commit: () => {},
      runBlock: async () => ({ status: "ok", startedAt: 0, ms: 0, logs: [] }),
      openTab: async (_id, url) => ({ tabId: 1, url }),
      previewBlock: async () => "ok",
      stopBlock: () => {},
      backends: async () => ["local"],
      fileBlob: async () => undefined,
      deleteFile: async () => {},
    };
    const ctx = { webSearch: async () => null, registry: {} as ToolContext["registry"], workflow: h } as ToolContext;
    return (name: string, args: Record<string, unknown> = {}) => WORKFLOW_TOOLS.find((t) => t.name === name)!.run(args, ctx);
  }

  it("set patterns and surface, and leave the block off until the user switches it on", async () => {
    const wf = emptyWorkflow("w");
    const run = host(wf);
    const r = (await run("block_create", { title: "Translate", location: "page", pageMatches: ["https://a.com/*"], pageSurface: { place: { right: 8, bottom: 8 } } })) as { page: { activeOnPages: boolean; note?: string } };
    expect(r.page.activeOnPages).toBe(false);
    expect(r.page.note).toMatch(/switches it on/);
    expect(wf.blocks[0].page).toEqual({ matches: ["https://a.com/*"], surface: { place: { right: "8px", bottom: "8px" } } });
    // The user switched it on; a surface change keeps it on, new patterns switch it off.
    wf.blocks[0].page!.enabled = true;
    await run("block_update", { block: "Translate", pageStart: "auto" });
    expect(wf.blocks[0].page?.enabled).toBe(true);
    await run("block_update", { block: "Translate", pageMatches: ["https://*/*"] });
    expect(wf.blocks[0].page?.enabled).toBeUndefined();
    await expect(run("block_update", { block: "Translate", pageMatches: ["nope"] })).rejects.toThrow(/URL pattern/);
    await expect(run("block_run", { block: "Translate", in: "page" })).rejects.toThrow(/canvas, panel or tab/);
    await expect(run("workflow_update", { blockLocation: "page" })).rejects.toThrow(/canvas, panel or tab/);
    const described = (await run("workflow_get")) as { blocks: Array<{ location: string; page?: { matches: string[] } }> };
    expect(described.blocks[0]).toMatchObject({ location: "page", page: { matches: ["https://*/*"] } });
  });

  it("give a page block without patterns page settings: every website, off until the user switches it on", async () => {
    const wf = emptyWorkflow("w");
    const run = host(wf);
    await run("block_create", { title: "Summarize", location: "page" });
    expect(wf.blocks[0].page).toEqual({ matches: [] });
    wf.blocks[0].page!.enabled = true;
    // Narrowing to patterns is another set of pages: off again.
    await run("block_update", { block: "Summarize", pageMatches: ["https://a.com/*"] });
    expect(wf.blocks[0].page?.enabled).toBeUndefined();
    wf.blocks[0].page!.enabled = true;
    await run("block_update", { block: "Summarize", pageMatches: [] });
    expect(wf.blocks[0].page).toEqual({ matches: [] });
  });
});
