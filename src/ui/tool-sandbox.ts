// Sandbox page for custom tools and workflow step scripts (manifest "sandbox"): its CSP allows
// building functions from strings, and its opaque origin has no extension APIs, storage or page
// access. The parent posts { type: "run", id, code, args, methods?, values? }; every api method is
// proxied back to the parent as { type: "api", id, callId, method, args: [...] }.
//
// Custom tools get api.callTool(name, args). Workflow scripts also get the methods the parent lists
// (dotted names build nested objects: "data.get" -> api.data.get) and plain values (api.input,
// api.step), plus api.lib(name), which evaluates a script component once per run.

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
};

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
  if (m.methods?.includes("read")) {
    const libs = new Map<string, Promise<unknown>>();
    api.lib = (name: string) => {
      if (!libs.has(name)) libs.set(name, (call("read", name) as Promise<string>).then((code) => compile(["api"], code, name)(api)));
      return libs.get(name);
    };
  }
  try {
    const fn = compile(["args", "api"], m.code ?? "", m.name);
    const result = await fn(m.args ?? {}, api);
    // Only JSON-shaped values go back.
    parent.postMessage({ type: "result", id, result: result === undefined ? null : JSON.parse(JSON.stringify(result)) }, "*");
  } catch (e) {
    parent.postMessage({ type: "result", id, error: describeError(e) }, "*");
  }
});
