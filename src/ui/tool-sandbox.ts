// Sandbox page for custom tools and workflow step scripts (manifest "sandbox"): its CSP allows
// building functions from strings, and its opaque origin has no extension APIs, storage or page
// access. The parent posts { type: "run", id, code, args, methods?, values? }; every api method is
// proxied back to the parent as { type: "api", id, callId, method, args: [...] }.
//
// Custom tools get api.callTool(name, args). Workflow scripts also get the methods the parent lists
// (dotted names build nested objects: "data.get" -> api.data.get) and plain values (api.input,
// api.step), plus api.lib(name), which evaluates a script component once per run.
//
// Module bank libraries: a run may carry `libs` ({ key, name, files, global }), evaluated before
// the code, and workflow scripts get api.module(name), which fetches one through the parent's
// "modules.code" method. Each library's files run once per frame, in global scope (indirect eval),
// so UMD builds define their globals (THREE, pdfjsLib). A result that is a canvas, ImageBitmap or
// Blob comes back as a data: URL.

type Message = {
  type?: string;
  id?: string;
  callId?: string;
  code?: string;
  args?: unknown;
  result?: unknown;
  error?: string;
  methods?: string[];
  values?: Record<string, unknown>;
  name?: string;
  libs?: Lib[];
};

interface Lib {
  key: string;
  name: string;
  files: string[];
  global?: string;
}

// `site` is where the script made the call, so a failed api call reports the script's line.
const calls = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; site: Error }>();
let counter = 0;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

// Each named script gets a sourceURL, so stack frames say which script and line failed.
// The body is wrapped as "(async function anonymous(<params>\n) {\n\"use strict\";\n<code>", so the
// script's line 1 is the function source's line 4.
const HEADER_LINES = 3;
const sources = new Map<string, { name: string; lines: string[] }>();

function compile(params: string[], code: string, name?: string) {
  const url = name ? `script/${name.replace(/[^\w.-]/g, "_")}` : "";
  try {
    const fn = new AsyncFunction(...params, `"use strict";\n${code}${url ? `\n//# sourceURL=${url}` : ""}`);
    if (url) sources.set(url, { name: name!, lines: code.split("\n") });
    return fn;
  } catch (e) {
    // Syntax errors carry no position; at least name the script.
    if (name && e instanceof Error) e.message = `${e.message} (in ${name})`;
    throw e;
  }
}

/** "TypeError: msg" plus up to 4 frames in the scripts' own line numbers, with the source line. */
function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const head = e.name && e.name !== "Error" ? `${e.name}: ${e.message}` : e.message;
  const frames: string[] = [];
  for (const m of (e.stack ?? "").matchAll(/(script\/[\w.-]+):(\d+):(\d+)/g)) {
    const src = sources.get(m[1]);
    const line = Number(m[2]) - HEADER_LINES;
    if (!src || line < 1 || line > src.lines.length) continue;
    const text = src.lines[line - 1].trim();
    const frame = `  at ${src.name} line ${line}:${m[3]}${text ? `: ${text.slice(0, 160)}` : ""}`;
    if (!frames.includes(frame)) frames.push(frame);
    if (frames.length >= 4) break;
  }
  return [head, ...frames].join("\n");
}

const isBinary = (v: unknown) => v instanceof Blob || v instanceof ArrayBuffer || ArrayBuffer.isView(v);
/** JSON-shaped values, keeping Blobs and bytes anywhere inside (e.g. api.llm({ images: [blob] })). */
function cloneArg(v: unknown): unknown {
  if (isBinary(v)) return v;
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : cloneArg(x)));
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined && typeof x !== "function") out[k] = cloneArg(x);
    return out;
  }
  return v === undefined ? null : JSON.parse(JSON.stringify(v));
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  let o = obj;
  for (const p of parts.slice(0, -1)) o = (o[p] ??= {}) as Record<string, unknown>;
  o[parts.at(-1)!] = value;
}

// ---- Module bank libraries ---------------------------------------------------

/** Library key -> its global, once loaded. */
const loaded = new Map<string, unknown>();

function loadLib(lib: Lib): unknown {
  if (loaded.has(lib.key)) return loaded.get(lib.key);
  if (!lib.files.length) throw new Error(`Module ${lib.name} is not loaded in this sandbox; run again`);
  lib.files.forEach((code, i) => {
    try {
      // Indirect eval: global scope, sloppy mode, no `module`/`exports`, so UMD builds set globals.
      (0, eval)(`${code}\n//# sourceURL=module/${lib.name.replace(/[^\w-]/g, "_")}/${i}.js`);
    } catch (e) {
      throw new Error(`Module ${lib.name} failed to load: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  const value = lib.global ? (globalThis as Record<string, unknown>)[lib.global] : true;
  if (lib.global && value === undefined) throw new Error(`Module ${lib.name} loaded but defined no global ${lib.global}`);
  loaded.set(lib.key, value);
  return value;
}

const blobToDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

/** Pictures become PNG data: URLs; everything else must be JSON-shaped. */
async function toResult(v: unknown): Promise<unknown> {
  if (v instanceof HTMLCanvasElement) return v.toDataURL("image/png");
  if (typeof OffscreenCanvas !== "undefined" && v instanceof OffscreenCanvas) return blobToDataUrl(await v.convertToBlob({ type: "image/png" }));
  if (typeof ImageBitmap !== "undefined" && v instanceof ImageBitmap) {
    const c = document.createElement("canvas");
    c.width = v.width;
    c.height = v.height;
    c.getContext("2d")!.drawImage(v, 0, 0);
    return c.toDataURL("image/png");
  }
  if (v instanceof Blob) return blobToDataUrl(v);
  return v === undefined ? null : JSON.parse(JSON.stringify(v));
}

window.addEventListener("message", async (ev: MessageEvent<Message>) => {
  if (ev.source !== parent) return;
  const m = ev.data;
  if (m?.type === "api-result" && m.callId) {
    const call = calls.get(m.callId);
    calls.delete(m.callId);
    if (m.error !== undefined && call) {
      const err = new Error(m.error);
      err.stack = `Error: ${m.error}\n${call.site.stack?.split("\n").slice(1).join("\n") ?? ""}`;
      call.reject(err);
    } else call?.resolve(m.result);
    return;
  }
  if (m?.type !== "run" || !m.id) return;
  const id = m.id;
  const call = (method: string, ...args: unknown[]) =>
    new Promise((resolve, reject) => {
      const callId = `c${++counter}`;
      calls.set(callId, { resolve, reject, site: new Error() });
      try {
        // Only JSON-shaped arguments cross, plus file data (Blob, ArrayBuffer, typed arrays) as is.
        parent.postMessage({ type: "api", id, callId, method, args: args.map(cloneArg) }, "*");
      } catch (e) {
        calls.delete(callId);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  const api: Record<string, unknown> = { ...(m.values ?? {}), callTool: (name: string, args: unknown = {}) => call("callTool", name, args) };
  for (const method of m.methods ?? []) setPath(api, method, (...args: unknown[]) => call(method, ...args));
  if (m.methods?.includes("modules.code")) {
    api.module = async (name: string) => loadLib((await call("modules.code", name)) as Lib);
  }
  if (m.methods?.includes("read")) {
    const libs = new Map<string, Promise<unknown>>();
    api.lib = (name: string) => {
      if (!libs.has(name)) libs.set(name, (call("read", name) as Promise<string>).then((code) => compile(["api"], code, name)(api)));
      return libs.get(name);
    };
  }
  try {
    for (const lib of m.libs ?? []) loadLib(lib);
    const fn = compile(["args", "api"], m.code ?? "", m.name);
    const result = await fn(m.args ?? {}, api);
    // Only JSON-shaped values go back (pictures as data: URLs).
    parent.postMessage({ type: "result", id, result: await toResult(result) }, "*");
  } catch (e) {
    parent.postMessage({ type: "result", id, error: describeError(e) }, "*");
  }
});
