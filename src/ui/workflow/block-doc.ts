// The document a block runs as, in its own app-sandbox frame (ui/app-sandbox.html):
// - a UI block: its private index.html, with the CSS and scripts it references by component name
//   inlined (private first, then global) and unreferenced global CSS added;
// - a headless block: an empty page running its private main.js as the body of an async function.
// Both get the workflow's active module-bank libraries (three.js, PDF.js…) preloaded as globals and
// the same `api` (the shim below), which reaches the canvas page through the app sandbox.

import type { BankModule } from "../../shared/modules";
import { describeStack, frameAt, sourceUrl, type SourceInfo } from "../../shared/stack";
import { blockEntry, blockMode, GLOBAL, isTestName, resolveComponent, SCRIPT_ENTRY, visibleComponents, type Block, type BlockMode, type Component, type Workflow } from "./model";
import { TEST_AGENT_SCRIPT } from "./test-agent";

export interface ComposedBlock {
  html: string;
  /** The component it starts from (index.html or main.js). */
  entry: string;
  kind: "html" | "script";
  /** Referenced names that aren't components (left as they were). */
  missing: string[];
  /** The block's scripts by sourceURL, to map errors to a component line (locateAppError). */
  sources: Map<string, SourceInfo>;
}

/** What the block document reports about an uncaught error (the shim's "app-error", or a failed main.js). */
export interface AppErrorReport {
  message: string;
  stack?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
}

/**
 * An error as "TypeError: msg" plus where it happened in the block's own components
 * ("  at app.js line 12:5: <source line>"), from the stack or else the error's file and line.
 */
export function locateAppError(err: AppErrorReport, sources: ReadonlyMap<string, SourceInfo>): string {
  const head = String(err.message ?? "Error").replace(/^Uncaught /, "");
  const described = describeStack(head, err.stack, sources);
  if (described !== head || !err.filename || !err.lineno) return described;
  const frame = frameAt(sources, err.filename, err.lineno, err.colno ?? 0);
  return frame ? `${head}\n${frame}` : head;
}

/** api.page operations (a page block on its page: runtime.handler → the page overlay). */
export const PAGE_METHODS = [
  "page.url", "page.frames", "page.query", "page.text", "page.html", "page.table", "page.selection",
  "page.fill", "page.fillForm", "page.click", "page.insert", "page.update", "page.remove", "page.css", "page.highlight",
  "page.on", "page.off", "page.surface.move", "page.drag", "page.openTab", "page.close",
] as const;

/** Methods the block's api calls on the canvas page (runtime.handler). */
export const BLOCK_METHODS = [
  "llm", "llm.roles", "read", "log",
  "data.get", "data.set",
  "vars.get", "vars.set", "vars.list", "vars.define", "vars.delete",
  "files.list", "files.get", "files.dataUrl", "files.save", "files.delete",
  "tool", "tabs.open", "tabs.list", "tabs.close", "tabs.use", "tabs.current",
  ...PAGE_METHODS,
] as const;

/** How the block runs, as its api sees it. */
export interface BlockRunInfo {
  id: string;
  title: string;
  mode: BlockMode;
  /** api.input: its predecessors' outputs (one value, or a list for several). */
  input: unknown;
  /** false in a preview: api.done, api.tool, api.tabs… refuse. */
  running: boolean;
}

/** JSON for inlining in a <script>: nothing in it can close the element. */
function scriptJson(v: unknown): string {
  let json: string;
  try {
    json = JSON.stringify(v ?? null) ?? "null";
  } catch {
    json = "null";
  }
  return json.replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/**
 * Runs first in the block document: the `api` global, a postMessage bridge to the app sandbox page.
 * `modules` maps active module names to their globals (api.module).
 */
const shim = (run: BlockRunInfo, modules: Record<string, string | null>) => `(() => {
  const calls = new Map();
  let n = 0;
  const run = ${scriptJson(run)};
  const moduleGlobals = ${scriptJson(modules)};
  let ended = !run.running;
  let lastError = null;
  const watchers = { vars: new Map(), data: new Map(), page: new Map() };
  const stopHandlers = [];
  const bin = (v) => v instanceof Blob || v instanceof ArrayBuffer || ArrayBuffer.isView(v);
  const clone = (v) => {
    if (bin(v)) return v;
    if (typeof HTMLCanvasElement !== "undefined" && v instanceof HTMLCanvasElement) return v.toDataURL("image/png");
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : clone(x)));
    if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      const out = {};
      for (const [k, x] of Object.entries(v)) if (x !== undefined && typeof x !== "function") out[k] = clone(x);
      return out;
    }
    return v === undefined ? null : JSON.parse(JSON.stringify(v));
  };
  const call = (method, ...args) => new Promise((resolve, reject) => {
    const callId = "a" + (++n);
    // Where the block made the call, so a failed call's error points at the block's line.
    calls.set(callId, { resolve, reject, site: new Error(), method });
    parent.postMessage({ type: "app-api", callId, method, args: args.map(clone) }, "*");
  });
  const notRunning = (what) => new Error(what + " works only while the block runs (Run it; a preview only shows it)");
  const running = (method) => (...a) => (run.running ? call(method, ...a) : Promise.reject(notRunning("api." + method)));
  const end = (type, extra) => {
    if (!run.running) throw notRunning(type === "block-done" ? "api.done" : "api.fail");
    if (ended) return;
    ended = true;
    parent.postMessage({ type, blockId: run.id, ...extra }, "*");
  };
  const head = (e) => (e && e.name && e.name !== "Error" ? e.name + ": " : "") + String((e && e.message) || e);
  const report = (type, extra) => { try { parent.postMessage({ type, ...extra }, "*"); } catch {} };
  addEventListener("message", (ev) => {
    const m = ev.data;
    if (ev.source !== parent || !m) return;
    if (m.type === "api-event") {
      const list = (watchers[m.kind] || new Map()).get(m.name);
      if (!list) return;
      const deliver = (value) => list.slice().forEach((cb) => { try { cb(value); } catch (e) { report("app-error", { message: head(e), stack: e && e.stack ? String(e.stack) : undefined }); } });
      // Datasets can be large: they are read when they change, not pushed.
      if (m.kind === "data") call("data.get", m.name).then(deliver, () => {});
      else deliver(m.value);
      return;
    }
    if (m.type === "block-stop") {
      ended = true;
      for (const f of stopHandlers.splice(0)) { try { f(); } catch {} }
      return;
    }
    if (m.type !== "app-api-result") return;
    const c = calls.get(m.callId);
    calls.delete(m.callId);
    if (!c) return;
    if (m.error !== undefined) {
      const err = new Error("api." + c.method + ": " + m.error);
      err.stack = "Error: " + err.message + "\\n" + String(c.site.stack || "").split("\\n").slice(1).join("\\n");
      c.reject(err);
    } else c.resolve(m.result);
  });
  addEventListener("error", (e) => {
    // Resource load failures (img, link) are reported as console warnings, not errors.
    if (!(e instanceof ErrorEvent)) return report("app-console", { level: "warn", text: "Failed to load " + ((e.target && (e.target.src || e.target.href)) || "a resource") });
    const err = e.error;
    lastError = { message: err ? head(err) : String(e.message), stack: err && err.stack ? String(err.stack) : undefined, filename: e.filename, lineno: e.lineno, colno: e.colno };
    report("app-error", lastError);
  }, true);
  addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    report("app-error", { message: "Unhandled rejection: " + head(r), stack: r && r.stack ? String(r.stack) : undefined });
  });
  for (const level of ["error", "warn"]) {
    const orig = console[level].bind(console);
    console[level] = (...a) => {
      orig(...a);
      const text = a.map((x) => (x instanceof Error ? head(x) : typeof x === "string" ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(" ").slice(0, 2000);
      report("app-console", { level, text });
    };
  }
  addEventListener("load", () => parent.postMessage({ type: "app-loaded" }, "*"));
  // On a web page, an element marked data-page-drag drags the block's frame (api.page).
  addEventListener("pointerdown", (e) => {
    const h = e.target && e.target.closest && e.target.closest("[data-page-drag]");
    if (!h || !run.running || e.button !== 0) return;
    e.preventDefault();
    try { h.setPointerCapture(e.pointerId); } catch {}
    const x0 = e.screenX, y0 = e.screenY;
    let pending = null;
    call("page.drag", { phase: "start" }).catch(() => {});
    const move = (ev) => {
      const d = { phase: "move", dx: ev.screenX - x0, dy: ev.screenY - y0 };
      if (!pending) requestAnimationFrame(() => { call("page.drag", pending).catch(() => {}); pending = null; });
      pending = d;
    };
    const up = () => {
      h.removeEventListener("pointermove", move);
      h.removeEventListener("pointerup", up);
      h.removeEventListener("pointercancel", up);
      call("page.drag", { phase: "end" }).catch(() => {});
    };
    h.addEventListener("pointermove", move);
    h.addEventListener("pointerup", up);
    h.addEventListener("pointercancel", up);
  });
  const watch = (kind, getter) => (name, cb, opts) => {
    if (typeof cb !== "function") throw new Error("api." + kind + ".watch(name, callback)");
    const key = String(name);
    const map = watchers[kind];
    const list = map.get(key) || [];
    list.push(cb);
    map.set(key, list);
    // The callback gets the current value now, then every change.
    if (!opts || opts.immediate !== false) getter(key).then((v) => { if (list.includes(cb)) cb(v); }, () => {});
    return () => {
      const i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    };
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const libs = new Map();
  const api = {
    input: run.input,
    block: { id: run.id, title: run.title, mode: run.mode },
    running: run.running,
    current: () => (run.running && !ended ? { id: run.id, title: run.title, input: run.input } : null),
    llm: Object.assign((input) => call("llm", input), { roles: () => call("llm.roles") }),
    read: (name) => call("read", name),
    log: (...a) => call("log", ...a),
    lib: (name) => {
      if (!libs.has(name)) libs.set(name, call("read", name).then((code) => new AsyncFunction("api", '"use strict";\\n' + code + "\\n//# sourceURL=script/" + String(name).replace(/[^\\w.-]/g, "_"))(api)));
      return libs.get(name);
    },
    module: async (name) => {
      if (!(name in moduleGlobals)) throw new Error('Module "' + name + '" is not active in this app (Modules tab, or module_activate)');
      const g = moduleGlobals[name];
      return g ? window[g] : true;
    },
    data: {
      get: (name) => call("data.get", name),
      set: (name, value) => call("data.set", name, value),
      watch: watch("data", (name) => call("data.get", name)),
    },
    vars: {
      get: (name) => call("vars.get", name),
      set: (name, value) => call("vars.set", name, value),
      list: () => call("vars.list"),
      define: running("vars.define"),
      delete: running("vars.delete"),
      watch: watch("vars", (name) => call("vars.get", name)),
    },
    in: (name) => call("vars.get", name),
    out: (name, value) => call("vars.set", name, value),
    files: {
      list: () => call("files.list"),
      get: (name) => call("files.get", name),
      dataUrl: (name) => call("files.dataUrl", name),
      save: (name, data, mime) => call("files.save", name, data, mime),
      delete: running("files.delete"),
    },
    tool: running("tool"),
    page: (() => {
      const op = (name) => (args) => (run.running ? call("page." + name, args || {}) : Promise.reject(notRunning("api.page." + name)));
      const t = (name, extra) => (target, opts) => op(name)({ ...(opts && typeof opts === "object" ? opts : {}), ...(extra ? extra(opts) : {}), target: target == null ? undefined : target });
      return {
        url: () => op("url")(),
        frames: () => op("frames")(),
        query: t("query"),
        text: (target) => op("text")({ target }),
        html: (target) => op("html")({ target }),
        table: (target) => op("table")({ target }),
        selection: () => op("selection")(),
        fill: (target, value) => op("fill")({ target, value }),
        fillForm: (fields) => op("fillForm")({ fields }),
        click: (target) => op("click")({ target }),
        insert: (target, html, opts) => op("insert")({ ...(opts && typeof opts === "object" ? opts : {}), target, html: String(html == null ? "" : html) }),
        update: (ref, html) => op("update")({ target: ref, html: String(html == null ? "" : html) }),
        remove: (target) => op("remove")({ target: target == null ? undefined : target }),
        css: (css, opts) => op("css")({ ...(opts && typeof opts === "object" ? opts : {}), css: String(css == null ? "" : css) }),
        highlight: t("highlight"),
        on: async (event, a, b, c) => {
          const selector = typeof a === "string" ? a : undefined;
          const cb = typeof a === "function" ? a : b;
          const opts = (typeof a === "function" ? b : c) || {};
          if (typeof cb !== "function") throw new Error("api.page.on(event, [selector], callback, [{ preventDefault }])");
          const sub = await op("on")({ event: String(event), selector, preventDefault: !!opts.preventDefault });
          watchers.page.set(sub, [cb]);
          return () => { watchers.page.delete(sub); op("off")({ sub }).catch(() => {}); };
        },
        surface: {
          move: (geometry) => op("surface.move")({ geometry }),
          hide: () => op("surface.move")({ geometry: { hidden: true } }),
          show: () => op("surface.move")({ geometry: { hidden: false } }),
          // Size the frame to the block's content (its body, shrink-wrapped).
          fit: () => {
            const b = document.body;
            const saved = b.getAttribute("style");
            b.style.width = "max-content";
            b.style.display = "inline-block";
            const r = b.getBoundingClientRect();
            const m = getComputedStyle(b);
            if (saved === null) b.removeAttribute("style"); else b.setAttribute("style", saved);
            const w = Math.ceil(r.width + parseFloat(m.marginLeft) + parseFloat(m.marginRight));
            const h = Math.ceil(r.height + parseFloat(m.marginTop) + parseFloat(m.marginBottom));
            return op("surface.move")({ geometry: { place: { width: w + "px", height: h + "px" } } });
          },
        },
        openTab: () => op("openTab")(),
        close: () => op("close")(),
      };
    })(),
    tabs: {
      open: running("tabs.open"),
      list: running("tabs.list"),
      close: running("tabs.close"),
      use: running("tabs.use"),
      current: running("tabs.current"),
    },
    done: (output) => end("block-done", { output: clone(output) }),
    fail: (message) => end("block-fail", { message: String((message && message.message) || message || "The block failed") }),
    onStop: (cb) => { if (typeof cb === "function") stopHandlers.push(cb); },
    ui: {
      resize: (size) => {
        if (!size || typeof size !== "object") return;
        parent.postMessage({ type: "api-ui", size: { width: size.width, height: size.height } }, "*");
      },
    },
    // Used by a headless block's main.js wrapper: its return value ends a once block.
    __finished: (v) => { if (run.running && !ended && run.mode === "once") api.done(v); },
    // main.js didn't start (a syntax error): a once block fails with that error.
    __notRun: () => {
      if (!run.running || ended || run.mode !== "once") return;
      ended = true;
      parent.postMessage({ type: "block-fail", blockId: run.id, ...(lastError ? { ...lastError, message: lastError.message + " (in main.js)" } : { message: "main.js didn't run" }) }, "*");
    },
    __failed: (e) => {
      if (!run.running || ended) return report("app-error", { message: head(e), stack: e && e.stack ? String(e.stack) : undefined });
      ended = true;
      parent.postMessage({ type: "block-fail", blockId: run.id, message: head(e), stack: e && e.stack ? String(e.stack) : undefined }, "*");
    },
  };
  window.api = api;
})();`;

const escapeScript = (code: string) => code.replace(/<\/script/gi, "<\\/script");
const escapeStyle = (css: string) => css.replace(/<\/style/gi, "<\\/style");
const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "i").exec(tag)?.[2];

/** Script types the browser runs (an inline <script> with another type is data, left alone). */
const JS_TYPE = /^(|text\/javascript|application\/javascript|module)$/i;

/** Lines api.lib()'s compiled function adds before the script's line 1. */
const LIB_HEADER_LINES = 3;

/**
 * The document `block` runs as, or null when it has no index.html or main.js.
 * `modules`: the active modules with their code, inlined in <head> before any block script.
 * `opts.test`: add the test agent that drives the page for workflow tests (testing.ts).
 * `opts.page`: this html component instead of the block's index.html (the agent chat's preview).
 */
export function composeBlock(wf: Workflow, block: Block, modules: BankModule[], run: Omit<BlockRunInfo, "id" | "title" | "mode">, opts: { test?: boolean; page?: Component } = {}): ComposedBlock | null {
  const entry = opts.page ? { kind: "html" as const, name: opts.page.name } : blockEntry(block);
  if (!entry) return null;
  const scope = block.id;
  const missing: string[] = [];
  const used = new Set<string>();
  const sources = new Map<string, SourceInfo>();
  // Scripts api.lib() may load are named like the tool sandbox names them.
  for (const v of visibleComponents(wf, scope)) {
    if (v.component.kind === "script" && !isTestName(v.component.name)) sources.set(sourceUrl("script", v.component.name), { name: v.component.name, lines: v.component.content.split("\n"), offset: LIB_HEADER_LINES });
  }
  const lookup = (name: string | undefined, kind: "css" | "script") => {
    if (!name || /^[a-z]+:|^\/\//i.test(name)) return undefined;
    const clean = name.replace(/^\.\//, "");
    // Test files are never part of the block.
    if (isTestName(clean)) {
      missing.push(clean);
      return undefined;
    }
    const found = resolveComponent(wf, scope, clean);
    if (!found || found.component.kind !== kind) {
      missing.push(clean);
      return undefined;
    }
    used.add(found.component.id);
    return found.component;
  };

  let html: string;
  if (entry.kind === "html") {
    html = (opts.page ?? block.components.find((c) => c.name === entry.name)!).content;
    // Inline scripts written in the html itself: name them by the html component, with lines
    // counted from where each script starts in it.
    let inline = 0;
    html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (tag, attrs: string, body: string, offset: number) => {
      if (/\bsrc\s*=/i.test(attrs) || !body.trim() || !JS_TYPE.test(attr(`<script${attrs}>`, "type") ?? "")) return tag;
      const url = sourceUrl("component", `${entry.name}-inline-${++inline}`);
      // The script's line 1 is the html's line holding <script>.
      const startLine = html.slice(0, offset).split("\n").length;
      sources.set(url, { name: entry.name, lines: html.split("\n"), offset: 1 - startLine });
      return `<script${attrs}>${body}\n//# sourceURL=${url}\n</script>`;
    });
    html = html.replace(/<link\b[^>]*>/gi, (tag) => {
      if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
      const c = lookup(attr(tag, "href"), "css");
      return c ? `<style data-component="${c.name}">\n${escapeStyle(c.content)}\n</style>` : tag;
    });
    html = html.replace(/<script\b([^>]*)\bsrc\s*=\s*(["'])(.*?)\2([^>]*)>\s*<\/script>/gi, (tag, before: string, _q, src: string, after: string) => {
      const c = lookup(src, "script");
      if (!c) return tag;
      const type = /type\s*=\s*["']module["']/i.test(before + after) ? ' type="module"' : "";
      // Line 1 of the inlined script is the empty line after <script>: the component's line 1 is 2.
      const url = sourceUrl("component", c.name);
      sources.set(url, { name: c.name, lines: c.content.split("\n"), offset: 1 });
      return `<script data-component="${c.name}"${type}>\n${escapeScript(c.content)}\n//# sourceURL=${url}\n</script>`;
    });
  } else {
    const main = block.components.find((c) => c.name === SCRIPT_ENTRY)!;
    const url = sourceUrl("component", main.name);
    // "<script>\n(async () => {\n" puts the script's line 1 on line 3.
    sources.set(url, { name: main.name, lines: main.content.split("\n"), offset: 2 });
    html = `<!doctype html><html><head><meta charset="utf-8"></head><body><script data-component="${main.name}">\n(async () => {\n${escapeScript(main.content)}\n})().then((v) => api.__finished(v), (e) => api.__failed(e)); window.__mainRan = true;\n//# sourceURL=${url}\n</script><script>window.__mainRan || api.__notRun();</script></body></html>`;
  }

  // Global styles apply to every UI unless the page already pulled them in.
  const globalCss = entry.kind === "html" ? wf.globals.filter((c) => c.kind === "css" && !used.has(c.id) && resolveComponent(wf, scope, c.name)?.scope === GLOBAL) : [];
  const libs = modules.flatMap((m) => m.files.map((f) => `<script data-module="${m.name}" data-file="${f.name.replace(/[^\w.-]/g, "_")}">\n${escapeScript(f.code)}\n</script>`)).join("");
  const agent = opts.test ? `<script>${TEST_AGENT_SCRIPT}</script>` : "";
  const info: BlockRunInfo = { id: block.id, title: block.title, mode: blockMode(block), ...run };
  const globals = Object.fromEntries(modules.map((m) => [m.name, m.global ?? null]));
  const head = `<script>${shim(info, globals)}</script>${agent}${libs}${globalCss.map((c) => `<style data-component="${c.name}">\n${escapeStyle(c.content)}\n</style>`).join("")}`;
  if (/<head\b[^>]*>/i.test(html)) html = html.replace(/<head\b[^>]*>/i, (m) => m + head);
  else if (/<html\b[^>]*>/i.test(html)) html = html.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${head}</head>`);
  else html = `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${html}</body></html>`;
  return { html, entry: entry.name, kind: entry.kind, missing: [...new Set(missing)], sources };
}
