import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { gate } from "../src/background/policy";
import { MODULE_PRESETS } from "../src/shared/module-presets";
import { deleteModule, getModule, listModules, saveModule, updateModule } from "../src/shared/module-store";
import {
  codeToolDecl,
  codeToolName,
  describeModules,
  findModuleTool,
  grantLevel,
  looksLikeEsm,
  moduleFile,
  moduleRef,
  moduleToolDecls,
  sandboxLib,
  toolRunCode,
  validateModule,
  withGrant,
  type BankModule,
} from "../src/shared/modules";
import { parsePageRequest } from "../src/shared/protocol";
import { defaultSite } from "../src/shared/settings";
import type { ToolContext } from "../src/ui/tools/builtin";
import { WORKFLOW_TOOLS, type WorkflowHost } from "../src/ui/tools/workflow";
import { composeBlock } from "../src/ui/workflow/block-doc";
import { activeModules, addBlock, emptyWorkflow, GLOBAL, setModuleActive, writeComponent, type Workflow } from "../src/ui/workflow/model";
import { exportWorkflow, importWorkflow } from "../src/ui/workflow/portable";

const UMD = `!function(t,e){"object"==typeof exports&&"undefined"!=typeof module?module.exports=e():(t=t||self).Fixture=e()}(this,function(){return{ok:true}});`;

async function mod(name: string, extra: Partial<BankModule> = {}): Promise<BankModule> {
  return {
    name,
    version: "1.0.0",
    description: `${name} lib`,
    usage: "",
    global: "Fixture",
    files: [await moduleFile(`${name}.js`, UMD, `https://cdn.example/${name}.js`)],
    tools: [],
    source: "url",
    addedAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

const echo = { name: "fixture_echo", description: "Echo", parameters: { type: "object", properties: {} }, code: "return args;" };

describe("looksLikeEsm", () => {
  it("spots ES modules, minified ones included", () => {
    expect(looksLikeEsm("import * as THREE from 'three';")).toBe(true);
    expect(looksLikeEsm("export default function f() {}")).toBe(true);
    expect(looksLikeEsm('const t="170";function a(){}export{a as WebGLRenderer};')).toBe(true);
    expect(looksLikeEsm('import "./side-effect.js";')).toBe(true);
    expect(looksLikeEsm("import x, { y } from 'z';")).toBe(true);
  });
  it("lets classic and UMD scripts through", () => {
    expect(looksLikeEsm(UMD)).toBe(false);
    expect(looksLikeEsm("var exported = 1; window.important = exported; const p = import('x');")).toBe(false);
  });
  it("refuses ESM and HTML files when building a module file", async () => {
    await expect(moduleFile("a.mjs", "export const a = 1;")).rejects.toThrow(/ES module/);
    await expect(moduleFile("404.js", "<!doctype html><title>Not found</title>")).rejects.toThrow(/HTML/);
    const f = await moduleFile("ok.js", UMD);
    expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(f.size).toBe(UMD.length);
  });
});

describe("validateModule", () => {
  it("checks names, globals, size and tool names across the bank", async () => {
    const a = await mod("alpha", { tools: [echo] });
    expect(validateModule(a, [])).toBeNull();
    expect(validateModule({ ...a, name: "bad name" }, [])).toMatch(/Module names/);
    expect(validateModule({ ...a, global: "not-ok" }, [])).toMatch(/global/);
    expect(validateModule({ ...a, files: [] }, [])).toMatch(/at least one/);
    expect(validateModule({ ...a, files: [{ ...a.files[0], size: 11_000_000 }] }, [])).toMatch(/10 MB/);
    const b = await mod("beta", { tools: [echo] });
    expect(validateModule(b, [a])).toMatch(/already used by module alpha/);
    // The code tool's name is reserved even while it is off.
    const c = await mod("gamma", { tools: [{ ...echo, name: codeToolName("alpha") }] });
    expect(validateModule(c, [a])).toMatch(/alpha_run is already used/);
    expect(validateModule({ ...a, tools: [{ ...echo, code: "" }] }, [])).toMatch(/code is required/);
    // Saving a module again (same name) doesn't collide with itself.
    expect(validateModule(a, [a])).toBeNull();
  });

  it("presets are valid modules", async () => {
    const all: BankModule[] = [];
    for (const p of MODULE_PRESETS) {
      const m = await mod(p.name, { global: p.global, tools: p.tools, codeTool: p.codeTool, usage: p.usage, description: p.description });
      expect(validateModule(m, all)).toBeNull();
      all.push(m);
    }
  });
});

describe("module tools", () => {
  it("declare task tools, and the code tool only when on and allowed", async () => {
    const m = await mod("alpha", { tools: [echo], usage: "Call Fixture.ok" });
    expect(moduleToolDecls(m, { code: true }).map((t) => t.name)).toEqual(["fixture_echo"]);
    const on = { ...m, codeTool: true };
    expect(moduleToolDecls(on, { code: false }).map((t) => t.name)).toEqual(["fixture_echo"]);
    expect(moduleToolDecls(on, { code: true }).map((t) => t.name)).toEqual(["fixture_echo", "alpha_run"]);
    expect(codeToolDecl(on).description).toContain("Call Fixture.ok");
    expect(findModuleTool([m], "alpha_run")).toBeUndefined();
    expect(findModuleTool([on], "alpha_run")?.tool).toBeNull();
    expect(findModuleTool([on], "fixture_echo")?.tool?.name).toBe("fixture_echo");
  });

  it("build the sandbox script: task tool code, or the caller's code for the code tool", async () => {
    const m = await mod("alpha", { tools: [echo], codeTool: true });
    const task = toolRunCode(m, echo, {});
    expect(task).toContain('globalThis["Fixture"]');
    expect(task).toContain("return args;");
    const run = toolRunCode(m, null, { code: "return lib.ok", input: 1 });
    expect(run).toContain("return lib.ok");
    expect(run).toContain("args.input");
    expect(() => toolRunCode(m, null, {})).toThrow(/needs a `code`/);
    expect(() => toolRunCode(m, null, { code: "x".repeat(20_001) })).toThrow(/at most/);
    // The built script runs: an AsyncFunction(args, api) like the sandbox page's.
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...x: unknown[]) => Promise<unknown>;
    (globalThis as Record<string, unknown>).Fixture = { ok: true };
    const both = { code: "return [lib.ok, input]", input: 5 };
    await expect(new AsyncFunction("args", "api", toolRunCode(m, null, both))(both, {})).resolves.toEqual([true, 5]);
    await expect(new AsyncFunction("args", "api", toolRunCode(m, null, { code: "return toBase64(fromBase64('aGk='))" }))({}, {})).resolves.toBe("aGk=");
  });

  it("key the sandbox library by its code", async () => {
    const m = await mod("alpha");
    expect(sandboxLib(m).key).toMatch(/^alpha:/);
    expect(sandboxLib(m).files).toEqual([UMD]);
    const changed = { ...m, files: [await moduleFile("alpha.js", `${UMD}//2`)] };
    expect(sandboxLib(changed).key).not.toBe(sandboxLib(m).key);
  });

  it("site grants: off, tools, tools + code", () => {
    let g = withGrant(undefined, "alpha", "tools");
    expect(grantLevel(g, "alpha")).toBe("tools");
    g = withGrant(g, "beta", "code");
    expect(grantLevel(g, "beta")).toBe("code");
    g = withGrant(g, "alpha", "off");
    expect(g).toEqual([{ name: "beta", code: true }]);
    expect(withGrant(g, "beta", "off")).toBeUndefined();
  });
});

describe("gate: module-call", () => {
  const site = { ...defaultSite("https://app.example.com"), consent: "always" as const };
  const base = { permitted: true, onceGrant: false, visible: true, site };
  it("lists without a grant and calls only granted modules", () => {
    expect(gate({ ...base, kind: "module-tools" }).action).toBe("allow");
    expect(gate({ ...base, kind: "module-call" }).action).toBe("deny");
    expect(gate({ ...base, kind: "module-call", moduleTool: { enabled: false, isCode: false, codeAllowed: false } }).action).toBe("deny");
    expect(gate({ ...base, kind: "module-call", moduleTool: { enabled: true, isCode: false, codeAllowed: false } }).action).toBe("allow");
  });
  it("needs the code grant for the code tool", () => {
    expect(gate({ ...base, kind: "module-call", moduleTool: { enabled: true, isCode: true, codeAllowed: false } }).action).toBe("deny");
    expect(gate({ ...base, kind: "module-call", moduleTool: { enabled: true, isCode: true, codeAllowed: true } }).action).toBe("allow");
  });
  it("still needs model consent", () => {
    const granted = { enabled: true, isCode: false, codeAllowed: false };
    expect(gate({ ...base, site: { ...site, consent: undefined }, kind: "module-call", moduleTool: granted }).action).toBe("deny");
    expect(gate({ ...base, site: { ...site, consent: undefined }, onceGrant: true, kind: "module-call", moduleTool: granted }).action).toBe("allow");
    expect(gate({ ...base, site: { ...site, consent: "deny" }, kind: "module-call", moduleTool: granted }).action).toBe("deny");
    expect(gate({ ...base, permitted: false, kind: "module-tools" }).action).toBe("deny");
  });
});

describe("module requests", () => {
  it("are strict", () => {
    expect(parsePageRequest({ kind: "module-tools", id: "r1" })).not.toBeNull();
    expect(parsePageRequest({ kind: "module-tools", id: "r1", module: "x" })).toBeNull();
    expect(parsePageRequest({ kind: "module-call", id: "r1", tool: "pdf_info", args: { data: "x" } })).not.toBeNull();
    expect(parsePageRequest({ kind: "module-call", id: "r1", tool: "pdf_info" })).toBeNull();
    expect(parsePageRequest({ kind: "module-call", id: "r1", tool: "bad name", args: {} })).toBeNull();
    expect(parsePageRequest({ kind: "module-call", id: "r1", tool: "t", args: [] })).toBeNull();
    // A page never sends code or a module: unknown fields are refused.
    expect(parsePageRequest({ kind: "module-call", id: "r1", tool: "t", args: {}, code: "x" })).toBeNull();
    expect(parsePageRequest({ kind: "module-call", id: "r1", tool: "t", args: { data: "x".repeat(8_000_001) } })).toBeNull();
  });
});

describe("module store", () => {
  it("keeps code apart from the listing", async () => {
    await saveModule(await mod("alpha", { tools: [echo] }));
    const [listed] = await listModules();
    expect(listed.name).toBe("alpha");
    expect(listed.files[0].code).toBe("");
    expect(listed.tools).toHaveLength(1);
    expect((await getModule("alpha"))!.files[0].code).toBe(UMD);
    await updateModule("alpha", (m) => ({ ...m, codeTool: true }));
    expect((await getModule("alpha"))!.codeTool).toBe(true);
    expect((await getModule("alpha"))!.files[0].code).toBe(UMD);
    await expect(saveModule(await mod("beta", { tools: [echo] }))).rejects.toThrow(/already used/);
    await deleteModule("alpha");
    expect(await listModules()).toEqual([]);
  });
});

describe("workflows and modules", () => {
  it("activate by reference, export the reference and import it back", async () => {
    const wf = emptyWorkflow("w");
    const m = await mod("alpha");
    setModuleActive(wf, moduleRef(m), true);
    expect(activeModules(wf)).toEqual(["alpha"]);
    const file = exportWorkflow(wf);
    expect(file.workflow.modules).toEqual([{ name: "alpha", version: "1.0.0", urls: ["https://cdn.example/alpha.js"] }]);
    expect(JSON.stringify(file)).not.toContain("Fixture=e()");
    expect(file.summary).toContain("alpha 1.0.0");
    const back = importWorkflow(JSON.stringify(file));
    expect(back.modules).toEqual(file.workflow.modules);
    setModuleActive(wf, { name: "alpha" }, false);
    expect(wf.modules).toBeUndefined();
  });

  it("refuse bad module references on import", () => {
    const file = exportWorkflow(emptyWorkflow("w"));
    const withMods = (modules: unknown) => JSON.stringify({ ...file, workflow: { ...file.workflow, modules } });
    expect(() => importWorkflow(withMods([{ name: "a", urls: ["http://x.example/a.js"] }]))).toThrow(/https/);
    expect(() => importWorkflow(withMods([{ name: "a", code: "x" }]))).toThrow(/Unknown field/);
    expect(() => importWorkflow(withMods([{ name: "a b" }]))).toThrow(/module name/);
  });

  it("blocks get active modules before their own scripts", async () => {
    const wf = emptyWorkflow("w");
    const b = addBlock(wf, { title: "App" });
    writeComponent(wf, b.id, "index.html", "html", '<html><head><script src="app.js"></script></head><body></body></html>');
    writeComponent(wf, GLOBAL, "app.js", "script", "document.body.textContent = Fixture.ok;");
    const m = await mod("alpha", { files: [await moduleFile("alpha.js", `${UMD}/*</script>*/`)] });
    const run = { input: null, running: true };
    const html = composeBlock(wf, b, [m], run)!.html;
    const lib = html.indexOf('data-module="alpha"');
    expect(lib).toBeGreaterThan(-1);
    expect(lib).toBeLessThan(html.indexOf('data-component="app.js"'));
    expect(html).toContain("<\\/script");
    expect(composeBlock(wf, b, [], run)!.html).not.toContain("data-module");
  });

  it("the model can list and activate modules", async () => {
    await saveModule(await mod("gamma", { tools: [{ ...echo, name: "gamma_echo" }] }));
    const wf: Workflow = emptyWorkflow("w");
    let changed = 0;
    const host: WorkflowHost = {
      get: () => wf,
      scope: () => GLOBAL,
      commit: () => {},
      runBlock: async () => ({ status: "ok", startedAt: 0, ms: 1, logs: [] }),
      openTab: async (_id, url) => ({ tabId: 1, url }),
      previewBlock: async () => "ok",
      stopBlock: () => {},
      backends: async () => ["local"],
      fileBlob: async () => undefined,
      deleteFile: async () => {},
      modulesChanged: () => changed++,
    };
    const ctx = { webSearch: async () => null, registry: {} as ToolContext["registry"], workflow: host } as ToolContext;
    const run = (name: string, args: Record<string, unknown> = {}) => WORKFLOW_TOOLS.find((t) => t.name === name)!.run(args, ctx);
    const listed = (await run("module_list")) as { modules: Array<{ name: string; active: boolean; tools: string[] }> };
    expect(listed.modules.find((x) => x.name === "gamma")).toMatchObject({ active: false, tools: ["gamma_echo"] });
    await run("module_activate", { name: "gamma" });
    expect(activeModules(wf)).toEqual(["gamma"]);
    await expect(run("module_activate", { name: "nope" })).rejects.toThrow(/No module/);
    await run("module_tool_write", { module: "gamma", name: "gamma_twice", description: "Twice", parameters: { type: "object" }, code: "return 2;" });
    expect((await getModule("gamma"))!.tools.map((t) => t.name)).toEqual(["gamma_echo", "gamma_twice"]);
    await run("module_deactivate", { name: "gamma" });
    expect(activeModules(wf)).toEqual([]);
    expect(changed).toBe(3);
    expect(WORKFLOW_TOOLS.find((t) => t.name === "module_add")!.confirm).toBe(true);
    expect(WORKFLOW_TOOLS.find((t) => t.name === "module_tool_write")!.confirm).toBe(true);
    expect(describeModules(await listModules(), [])).toContain("Inactive modules in the bank");
  });
});
