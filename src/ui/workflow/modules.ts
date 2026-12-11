// A workflow's active modules (module bank): their tools for the canvas chat and block scripts'
// api.tool(), their code for api.module() and for apps. Tools run in a sandbox on this page, like
// block scripts; only modules the workflow activated are reachable.

import { getModule, listModules } from "../../shared/module-store";
import { findModuleTool, moduleToolDecls, sandboxLib, toolRunCode, type BankModule, type ModuleToolDecl, type SandboxLib } from "../../shared/modules";
import { Sandbox } from "../../shared/sandbox";
import { activeModules, type Workflow } from "./model";

const TOOL_TIMEOUT_MS = 60_000;

/** Bank entries (no code) for the workflow's active modules, in bank order. */
async function activeMeta(wf: Workflow): Promise<BankModule[]> {
  const names = activeModules(wf);
  if (!names.length) return [];
  return (await listModules()).filter((m) => names.includes(m.name));
}

/** Tool declarations of the active modules (code tools where the module has them on). */
export async function activeModuleTools(wf: Workflow): Promise<ModuleToolDecl[]> {
  return (await activeMeta(wf)).flatMap((m) => moduleToolDecls(m, { code: true }));
}

/** An active module's code for the sandbox (api.module). */
export async function activeModuleLib(wf: Workflow, name: string): Promise<SandboxLib> {
  if (!activeModules(wf).includes(name)) throw new Error(`Module "${name}" is not active in this workflow (Modules tab, or module_activate)`);
  const m = await getModule(name);
  if (!m) throw new Error(`Module "${name}" is not in the module bank; add it in Settings → Tools → Modules`);
  return sandboxLib(m);
}

/** Active modules with their code, for composing apps. Missing ones are skipped. */
export async function activeModulesWithCode(wf: Workflow): Promise<BankModule[]> {
  const out: BankModule[] = [];
  for (const m of await activeMeta(wf)) {
    const full = await getModule(m.name);
    if (full) out.push(full);
  }
  return out;
}

/** Workflow refs whose module isn't in the bank. */
export async function missingModules(wf: Workflow): Promise<NonNullable<Workflow["modules"]>> {
  const have = new Set((await listModules()).map((m) => m.name));
  return (wf.modules ?? []).filter((r) => !have.has(r.name));
}

/** Runs active modules' tools for one canvas page. */
export class ModuleToolRunner {
  private sandbox = new Sandbox();

  /** The tool's result, or undefined when `name` is not a tool of an active module. */
  async run(wf: Workflow, name: string, args: Record<string, unknown>): Promise<{ value: unknown } | undefined> {
    const found = findModuleTool(await activeMeta(wf), name);
    if (!found) return undefined;
    const m = await getModule(found.module.name);
    if (!m) return undefined;
    const value = await this.sandbox.run(toolRunCode(m, found.tool, args), args, {
      name,
      libs: [sandboxLib(m)],
      timeoutMs: TOOL_TIMEOUT_MS,
      handle: async (method) => {
        throw new Error(`api.${method} is not available to module tools`);
      },
    }).catch((e: Error) => {
      if (/did not finish/.test(e.message)) this.sandbox.reset("Timed out");
      throw e;
    });
    return { value };
  }

  reset() {
    this.sandbox.reset();
  }
}
