// Adding modules to the bank from extension pages: download from https URLs (CORS, no cookies),
// read uploaded files, or install a preset. Every file is checked (not HTML, not an ES module,
// size) before anything is stored. Shared by Settings → Tools → Modules and the workflow canvas.

import { findPreset } from "../shared/module-presets";
import { getModule, saveModule } from "../shared/module-store";
import { fileNameFromUrl, MODULE_LIMITS, moduleFile, type BankModule, type ModuleFile, type ModuleTool } from "../shared/modules";

export interface ModuleMeta {
  name: string;
  version?: string;
  description?: string;
  usage?: string;
  global?: string;
  tools?: ModuleTool[];
  codeTool?: boolean;
}

const FETCH_TIMEOUT_MS = 60_000;

export function checkUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new Error(`"${url}" is not a URL`);
  }
  if (u.protocol !== "https:") throw new Error(`Only https URLs can be downloaded (${url})`);
  return u.href;
}

/** Download one script. CORS mode without credentials: CDNs such as jsDelivr and unpkg allow it. */
export async function downloadScript(url: string): Promise<ModuleFile> {
  const href = checkUrl(url);
  let res: Response;
  try {
    res = await fetch(href, { mode: "cors", credentials: "omit", redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`Could not download ${href}: ${(e as Error).message}. The server must allow cross-origin requests (CDNs like cdn.jsdelivr.net and unpkg.com do).`);
  }
  if (!res.ok) throw new Error(`${href} answered ${res.status}`);
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MODULE_LIMITS.moduleBytes) throw new Error(`${href} is larger than 10 MB`);
  const type = res.headers.get("content-type") ?? "";
  if (/text\/html/i.test(type)) throw new Error(`${href} is an HTML page, not a script`);
  const code = await res.text();
  return moduleFile(fileNameFromUrl(href), code, href);
}

function build(meta: ModuleMeta, files: ModuleFile[], source: BankModule["source"], prev?: BankModule): BankModule {
  const now = Date.now();
  return {
    name: meta.name.trim(),
    version: meta.version?.trim() ?? "",
    description: meta.description?.trim() ?? "",
    usage: meta.usage?.trim() ?? "",
    ...(meta.global?.trim() ? { global: meta.global.trim() } : {}),
    files,
    // Re-downloading a module keeps the tools the user wrote for it unless new ones are given.
    tools: meta.tools ?? prev?.tools ?? [],
    ...((meta.codeTool ?? prev?.codeTool) ? { codeTool: true } : {}),
    source,
    addedAt: prev?.addedAt ?? now,
    updatedAt: now,
  };
}

/** Download `urls` (in load order) into the bank as one module; replaces a module of that name. */
export async function addModuleFromUrls(meta: ModuleMeta, urls: string[], source: "url" | "preset" = "url"): Promise<BankModule> {
  if (!urls.length) throw new Error("Give at least one script URL");
  const files: ModuleFile[] = [];
  for (const url of urls) files.push(await downloadScript(url));
  return saveModule(build(meta, files, source, await getModule(meta.name.trim())));
}

/** Uploaded .js files (in the order given) as one module. */
export async function addModuleFromFiles(meta: ModuleMeta, uploads: File[]): Promise<BankModule> {
  if (!uploads.length) throw new Error("Choose at least one .js file");
  const files: ModuleFile[] = [];
  for (const f of uploads) {
    if (f.size > MODULE_LIMITS.moduleBytes) throw new Error(`${f.name} is larger than 10 MB`);
    files.push(await moduleFile(f.name, await f.text()));
  }
  return saveModule(build(meta, files, "upload", await getModule(meta.name.trim())));
}

/** Download a preset (pinned CDN build with its tools). */
export async function addPreset(name: string): Promise<BankModule> {
  const p = findPreset(name);
  if (!p) throw new Error(`No preset "${name}"`);
  return addModuleFromUrls({ name: p.name, version: p.version, description: p.description, usage: p.usage, global: p.global, tools: p.tools, codeTool: p.codeTool }, p.urls, "preset");
}
