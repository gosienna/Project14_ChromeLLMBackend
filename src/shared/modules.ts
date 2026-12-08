// The module bank: JavaScript libraries (three.js, PDF.js, Chart.js…) the user pulled into the
// extension, inert until something uses them, plus the tools each module offers. Pure helpers only
// (types, validation, tool declarations, the code a tool run sends to the sandbox), so the router,
// the offscreen host and the extension pages share them and they are unit-tested directly.
//
// A module reaches a model three ways: as a library (workflow apps and step scripts call its global
// directly), through its task tools (curated, one whole job each), and through its code tool
// `<name>_run`, which runs model-written code against the library. Every run happens in the manifest
// sandbox page (ui/tool-sandbox.html): opaque origin, no extension APIs.

import { TOOL_NAME } from "./protocol";

export interface ModuleFile {
  /** File name, for errors and the UI (three.min.js). */
  name: string;
  /** Where it was downloaded from; absent for uploads. */
  url?: string;
  code: string;
  sha256: string;
  size: number;
}

export interface ModuleTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
  /** Async function body; sees `args`, `lib` (the module's global), `fromBase64`, `toBase64`. */
  code: string;
}

export interface BankModule {
  name: string;
  version: string;
  description: string;
  /** Notes for models: what the global is and how to use it. Shown in prompts and the code tool. */
  usage: string;
  /** Global the files define (THREE, pdfjsLib); absent when the library sets none. */
  global?: string;
  /** Run in this order (PDF.js: worker first, so its main-thread fake worker is used). */
  files: ModuleFile[];
  tools: ModuleTool[];
  /** Offer the generated `<name>_run { code, input }` tool. Off unless the user turns it on. */
  codeTool?: boolean;
  source: "url" | "upload" | "preset";
  addedAt: number;
  updatedAt: number;
}

/** A tool as models see it: no code, plus the module it belongs to. */
export interface ModuleToolDecl {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  module: string;
}

/** What a site may use from one module. */
export interface SiteModuleGrant {
  name: string;
  /** Also the module's code tool. */
  code?: boolean;
}

export const MODULE_LIMITS = {
  moduleBytes: 10_000_000,
  bankBytes: 100_000_000,
  filesPerModule: 8,
  toolsPerModule: 30,
  toolCode: 65_536,
  toolDescription: 4096,
  toolSchema: 65_536,
  usage: 4000,
  description: 500,
  /** The code tool's `code` argument. */
  runCode: 20_000,
  /** JSON size of the arguments a page may send. */
  args: 8_000_000,
  /** JSON size of a result a page may get back. */
  result: 1_000_000,
  timeoutMs: 30_000,
};

/** Module names: letters, digits, `_`, `-`; they prefix the code tool's name, so tool-name rules apply. */
export const MODULE_NAME = /^[A-Za-z_][\w-]{0,39}$/;
/** A JavaScript identifier, for `global`. */
export const GLOBAL_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

export const codeToolName = (moduleName: string) => `${moduleName}_run`;

const bytes = (s: string) => new TextEncoder().encode(s).length;
export const moduleSize = (m: Pick<BankModule, "files">) => m.files.reduce((n, f) => n + f.size, 0);

/**
 * True when the code looks like an ES module (top-level import/export). Those can't run in the
 * sandbox: its CSP allows no module URL we could import from. Minified ESM puts `export{…}` after a
 * `;` or `}`, so those count as statement starts too.
 */
export function looksLikeEsm(code: string): boolean {
  const start = String.raw`(?:^|[;}])\s*`;
  const exp = String.raw`export\s*(?:\{|\*|default\b|const\b|let\b|var\b|function\b|class\b|async\s+function\b)`;
  const imp = String.raw`import\s*(?:\{|\*|["']|[A-Za-z_$][\w$]*\s*(?:,|from\b))`;
  return new RegExp(`${start}(?:${exp}|${imp})`, "m").test(code);
}

/** Sniff a download that is a page, not a script (a CDN's 404 page, a login wall). */
export const looksLikeHtml = (code: string) => /^\s*(?:<!doctype html|<html[\s>])/i.test(code);

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function moduleFile(name: string, code: string, url?: string): Promise<ModuleFile> {
  if (looksLikeHtml(code)) throw new Error(`${name} is an HTML page, not a script`);
  if (looksLikeEsm(code)) throw new Error(`${name} is an ES module (import/export). Only classic or UMD scripts can be used; most libraries publish one (look for .umd.js, .min.js or a dist/ build).`);
  return { name, ...(url ? { url } : {}), code, sha256: await sha256Hex(code), size: bytes(code) };
}

/** A file name from a URL (…/build/three.min.js → three.min.js). */
export function fileNameFromUrl(url: string): string {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop();
    return last ? decodeURIComponent(last).slice(0, 100) : "script.js";
  } catch {
    return "script.js";
  }
}

function jsonSize(v: unknown): number {
  try {
    return JSON.stringify(v).length;
  } catch {
    return Infinity;
  }
}

export function validateTool(t: ModuleTool): string | null {
  if (!TOOL_NAME.test(t.name)) return `Tool name "${t.name}" must be letters, digits, _ or - (max 64), starting with a letter or _`;
  if (!t.description.trim() || t.description.length > MODULE_LIMITS.toolDescription) return `Tool ${t.name}: a description of at most ${MODULE_LIMITS.toolDescription} characters is required`;
  if (typeof t.parameters !== "object" || t.parameters === null || Array.isArray(t.parameters) || jsonSize(t.parameters) > MODULE_LIMITS.toolSchema) return `Tool ${t.name}: parameters must be a JSON Schema object`;
  if (!t.code.trim() || t.code.length > MODULE_LIMITS.toolCode) return `Tool ${t.name}: code is required (at most 64 KB)`;
  return null;
}

/** A reason `m` can't be saved next to `others` (the rest of the bank), or null. */
export function validateModule(m: BankModule, others: BankModule[]): string | null {
  if (!MODULE_NAME.test(m.name)) return "Module names are letters, digits, _ or - (max 40), starting with a letter or _";
  if (m.global !== undefined && !GLOBAL_NAME.test(m.global)) return "The global must be a JavaScript name (THREE, pdfjsLib)";
  if (m.description.length > MODULE_LIMITS.description) return `The description is at most ${MODULE_LIMITS.description} characters`;
  if (m.usage.length > MODULE_LIMITS.usage) return `Usage notes are at most ${MODULE_LIMITS.usage} characters`;
  if (!m.files.length) return "A module needs at least one script file";
  if (m.files.length > MODULE_LIMITS.filesPerModule) return `A module has at most ${MODULE_LIMITS.filesPerModule} files`;
  if (moduleSize(m) > MODULE_LIMITS.moduleBytes) return "A module is at most 10 MB";
  const rest = others.filter((o) => o.name !== m.name);
  if (moduleSize(m) + rest.reduce((n, o) => n + moduleSize(o), 0) > MODULE_LIMITS.bankBytes) return "The module bank holds at most 100 MB; remove a module first";
  if (m.tools.length > MODULE_LIMITS.toolsPerModule) return `A module has at most ${MODULE_LIMITS.toolsPerModule} tools`;

  const taken = new Map<string, string>();
  for (const o of rest) for (const n of toolNames(o)) taken.set(n, o.name);
  const own = new Set<string>();
  for (const n of toolNames(m)) {
    if (own.has(n)) return `Tool name ${n} is used twice`;
    if (taken.has(n)) return `Tool name ${n} is already used by module ${taken.get(n)}`;
    own.add(n);
  }
  for (const t of m.tools) {
    const err = validateTool(t);
    if (err) return err;
  }
  return null;
}

/** Every tool name a module can offer, its code tool's included (reserved even while it is off). */
const toolNames = (m: BankModule) => [...m.tools.map((t) => t.name), codeToolName(m.name)];

/** The generated code tool's declaration. */
export function codeToolDecl(m: BankModule): ModuleToolDecl {
  const lib = m.global ? `\`lib\` is the library's global (${m.global})` : "`lib` is undefined (the library sets no global)";
  const usage = m.usage.trim() ? `\nUsage notes: ${m.usage.trim().slice(0, 2000)}` : "";
  return {
    name: codeToolName(m.name),
    module: m.name,
    description:
      `Run JavaScript with ${m.name}${m.version ? ` ${m.version}` : ""} loaded. \`code\` is the body of an async function: ${lib}, \`input\` is the input argument, and fromBase64(s) → Uint8Array / toBase64(bytes) → string are available. \`return\` JSON, or a canvas, ImageBitmap or Blob (returned as a PNG/data: URL). It runs in a sandbox without page access.${usage}`,
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Async function body; return the result" },
        input: { description: "Any JSON value the code reads as `input`" },
      },
      required: ["code"],
    },
  };
}

/** The tools a module offers to a caller allowed (or not) to use its code tool. */
export function moduleToolDecls(m: BankModule, opts: { code: boolean }): ModuleToolDecl[] {
  const tools = m.tools.map((t): ModuleToolDecl => ({ name: t.name, description: t.description, inputSchema: t.parameters, module: m.name }));
  return opts.code && m.codeTool ? [...tools, codeToolDecl(m)] : tools;
}

export interface FoundTool {
  module: BankModule;
  /** Null for the code tool. */
  tool: ModuleTool | null;
}

/** The module and tool a tool name belongs to; the code tool counts only while it is on. */
export function findModuleTool(modules: BankModule[], toolName: string): FoundTool | undefined {
  for (const m of modules) {
    const tool = m.tools.find((t) => t.name === toolName);
    if (tool) return { module: m, tool };
    if (m.codeTool && codeToolName(m.name) === toolName) return { module: m, tool: null };
  }
  return undefined;
}

/** What `site` was granted for module `name`, if anything. */
export function siteGrant(grants: SiteModuleGrant[] | undefined, name: string): SiteModuleGrant | undefined {
  return grants?.find((g) => g.name === name);
}

/** How a workflow refers to a module: name, version, and its download URLs when all files have one. */
export function moduleRef(m: BankModule): { name: string; version?: string; urls?: string[] } {
  const urls = m.files.map((f) => f.url).filter((u): u is string => !!u);
  return { name: m.name, ...(m.version ? { version: m.version } : {}), ...(urls.length && urls.length === m.files.length ? { urls } : {}) };
}

export type GrantLevel = "off" | "tools" | "code";

export const grantLevel = (grants: SiteModuleGrant[] | undefined, name: string): GrantLevel => {
  const g = siteGrant(grants, name);
  return !g ? "off" : g.code ? "code" : "tools";
};

/** A site's grants with module `name` set to `level` (absent when nothing is left). */
export function withGrant(grants: SiteModuleGrant[] | undefined, name: string, level: GrantLevel): SiteModuleGrant[] | undefined {
  const rest = (grants ?? []).filter((g) => g.name !== name);
  const next = level === "off" ? rest : [...rest, { name, ...(level === "code" ? { code: true } : {}) }];
  return next.length ? next : undefined;
}

/** A loaded-once library for the sandbox: the key changes whenever its code does. */
export interface SandboxLib {
  key: string;
  name: string;
  files: string[];
  global?: string;
}

export const sandboxLib = (m: BankModule): SandboxLib => ({
  key: `${m.name}:${m.files.map((f) => f.sha256.slice(0, 16)).join(".")}`,
  name: m.name,
  files: m.files.map((f) => f.code),
  ...(m.global ? { global: m.global } : {}),
});

// Base64 helpers every tool run gets. Chunked so large files don't overflow the argument stack.
const HELPERS = `const fromBase64 = (s) => {
  const bin = atob(String(s).replace(/^data:[^,]*,/, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const toBase64 = (bytes) => {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
};`;

/**
 * The script a tool run executes in the sandbox (as the body of `async (args, api) => …`). The
 * tool's own code runs in an inner function, so it may declare `lib`, `input` or helpers again.
 */
export function toolRunCode(m: BankModule, tool: ModuleTool | null, args: Record<string, unknown>): string {
  const lib = m.global ? `globalThis[${JSON.stringify(m.global)}]` : "undefined";
  if (tool) return `${HELPERS}\nreturn await (async (lib) => {\n${tool.code}\n})(${lib});`;
  const code = typeof args.code === "string" ? args.code : "";
  if (!code.trim()) throw new Error(`${codeToolName(m.name)} needs a \`code\` string`);
  if (code.length > MODULE_LIMITS.runCode) throw new Error(`\`code\` is at most ${MODULE_LIMITS.runCode} characters`);
  return `${HELPERS}\nreturn await (async (lib, input) => {\n${code}\n})(${lib}, args.input);`;
}

/** Short bank listing for prompts: active modules in full, the rest by name. */
export function describeModules(bank: BankModule[], active: string[]): string {
  const on = bank.filter((m) => active.includes(m.name));
  const off = bank.filter((m) => !active.includes(m.name));
  const lines = on.map((m) => {
    const tools = moduleToolDecls(m, { code: true }).map((t) => t.name);
    return `- ${m.name}${m.version ? ` ${m.version}` : ""}${m.global ? ` (global ${m.global})` : ""}: ${m.description || "no description"}${tools.length ? `. Tools: ${tools.join(", ")}` : ""}${m.usage.trim() ? `. Usage: ${m.usage.trim().slice(0, 600)}` : ""}`;
  });
  const parts = [lines.length ? `Active modules:\n${lines.join("\n")}` : "No modules are active in this workflow."];
  if (off.length) parts.push(`Inactive modules in the bank (module_activate to use one): ${off.map((m) => m.name).join(", ")}`);
  return parts.join("\n");
}
