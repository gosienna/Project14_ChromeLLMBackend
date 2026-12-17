// Runs registry tools for the playground and workflow pages: built-ins in this page, custom tools
// in the sandbox page (ui/tool-sandbox.html: opaque origin, no extension APIs), each after the
// enabled and "ask before running" checks. Workflow step scripts run in their own Sandbox.

import { findBuiltin, type ToolContext } from "./builtin";
import { registryTools } from "./meta";
import { getTool, type ToolRecord } from "./registry";
import { Sandbox } from "../../shared/sandbox";
import type { Skill } from "../../shared/skills";
import type { ImageInput } from "../../shared/protocol";
import { splitToolImages } from "./tool-images";

export { Sandbox, type SandboxRun } from "../../shared/sandbox";

type Args = Record<string, unknown>;

export interface RunOptions {
  /** Ask the user to approve a run; false declines it. */
  confirm(rec: ToolRecord, args: Args): Promise<boolean>;
  webSearch(args: Args): Promise<unknown>;
  /** The tab browser tools use when a call names none (a workflow run's current tab). */
  defaultTabId?: () => number | undefined;
  /** The open workflow, for the workflow tools (workflow page only). */
  workflow?: ToolContext["workflow"];
  /** Refuse tools in these groups (step scripts can't run workflow tools). */
  denyGroups?: string[];
  /** The skills this chat has; skill tools refuse others. Absent: none. */
  skills?: () => Promise<Skill[]>;
}

/** Custom tools calling tools calling tools: stop before it loops. */
const MAX_DEPTH = 4;

/** Run a tool and return its result as text for the model. Throws if it can't or mustn't run. */
export async function runTool(name: string, args: Args, opts: RunOptions, depth = 0): Promise<string> {
  return (await runToolValue(name, args, opts, depth)).text;
}

/**
 * runTool for a chat: `text` is what the model reads, with images (data: URLs in the value, e.g.
 * get_page_image) replaced by placeholders and returned in `images` to send with the result;
 * `value` is the tool's value before it became text (the chat shows images from it).
 */
export async function runToolWithValue(name: string, args: Args, opts: RunOptions, depth = 0): Promise<{ text: string; value: unknown; images: ImageInput[] }> {
  const { value } = await runToolValue(name, args, opts, depth);
  return { ...splitToolImages(value), value };
}

/** Run a tool; `text` is its full value as text (scripts get image data URLs whole). */
async function runToolValue(name: string, args: Args, opts: RunOptions, depth = 0): Promise<{ text: string; value: unknown }> {
  if (depth > MAX_DEPTH) throw new Error("Too many nested tool calls");
  const rec = await getTool(name);
  if (!rec?.enabled) throw new Error(`Tool "${name}" is not enabled`);
  if (opts.denyGroups?.includes(rec.group)) throw new Error(`Tool "${name}" can't be used here`);
  if (rec.group === "browser" && args.tabId == null) {
    const tabId = opts.defaultTabId?.();
    if (tabId != null) args = { ...args, tabId };
  }
  if (rec.confirm && !(await opts.confirm(rec, args))) throw new Error("The user declined to run this tool");
  let value: unknown;
  if (rec.kind === "builtin") {
    const b = findBuiltin(name);
    if (!b) throw new Error(`Built-in tool "${name}" has no implementation`);
    const skills: ToolContext["skills"] = {
      active: opts.skills ?? (async () => []),
      // Skill scripts run like custom tools: in the sandbox page, reaching other tools through api.callTool.
      runScript: (code, a, scriptName) => runInSandbox(code, a, (n, a2) => runTool(n, a2, opts, depth + 1), scriptName),
    };
    const ctx: ToolContext = { webSearch: opts.webSearch, registry: registryTools, skills, ...(opts.workflow ? { workflow: opts.workflow } : {}) };
    value = await b.run(args, ctx);
  } else {
    value = await runInSandbox(rec.code ?? "", args, (n, a) => runTool(n, a, opts, depth + 1), rec.name);
  }
  return { text: typeof value === "string" ? value : (JSON.stringify(value) ?? "null"), value };
}

const shared = new Sandbox();

/** Run a custom tool's code in the sandbox page; `callTool` serves its api.callTool(). */
export function runInSandbox(code: string, args: Args, callTool: (name: string, args: Args) => Promise<string>, name?: string): Promise<unknown> {
  return shared.run(code, args, {
    name,
    handle: async (method, a) => {
      if (method !== "callTool") throw new Error(`api.${method} is not available here`);
      return callTool(String(a[0]), (a[1] ?? {}) as Args);
    },
  });
}
