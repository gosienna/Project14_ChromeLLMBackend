// Compose a workflow app: the index.html visible from a scope, with the CSS and scripts it
// references by component name inlined (private first, then global), unreferenced global CSS
// added, the workflow's active module-bank libraries (three.js, PDF.js…) preloaded as globals,
// and a `workflowApi` shim that reaches the canvas page through the app sandbox.

import type { BankModule } from "../../shared/modules";
import { GLOBAL, resolveComponent, visibleComponents, type Scope, type Workflow } from "./model";

export interface ComposedApp {
  html: string;
  /** The html component used. */
  entry: string;
  /** Referenced names that aren't components (left as they were). */
  missing: string[];
}

/** Methods an app's workflowApi exposes (served by the canvas page). */
export const APP_METHODS = ["llm", "data.get", "data.set", "read", "log", "files.list", "files.get", "files.dataUrl", "files.save", "vars.get", "vars.set", "vars.list"] as const;

/** Runs inside the app document: postMessage bridge to the app sandbox page. */
const SHIM = `(() => {
  const calls = new Map();
  let n = 0;
  const call = (method, ...args) => new Promise((resolve, reject) => {
    const callId = "a" + (++n);
    calls.set(callId, { resolve, reject });
    const bin = (v) => v instanceof Blob || v instanceof ArrayBuffer || ArrayBuffer.isView(v);
    const clone = (v) => {
      if (bin(v)) return v;
      if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : clone(x)));
      if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
        const out = {};
        for (const [k, x] of Object.entries(v)) if (x !== undefined && typeof x !== "function") out[k] = clone(x);
        return out;
      }
      return v === undefined ? null : JSON.parse(JSON.stringify(v));
    };
    parent.postMessage({ type: "app-api", callId, method, args: args.map(clone) }, "*");
  });
  addEventListener("message", (ev) => {
    const m = ev.data;
    if (ev.source !== parent || !m || m.type !== "app-api-result") return;
    const c = calls.get(m.callId);
    calls.delete(m.callId);
    if (!c) return;
    if (m.error !== undefined) c.reject(new Error(m.error)); else c.resolve(m.result);
  });
  addEventListener("error", (e) => parent.postMessage({ type: "app-error", message: String(e.message || e.error || "Error") }, "*"));
  addEventListener("unhandledrejection", (e) => parent.postMessage({ type: "app-error", message: String((e.reason && e.reason.message) || e.reason) }, "*"));
  addEventListener("load", () => parent.postMessage({ type: "app-loaded" }, "*"));
  window.workflowApi = {
    llm: (input) => call("llm", input),
    data: { get: (name) => call("data.get", name), set: (name, value) => call("data.set", name, value) },
    read: (name) => call("read", name),
    vars: {
      get: (name) => call("vars.get", name),
      set: (name, value) => call("vars.set", name, value),
      list: () => call("vars.list"),
    },
    files: {
      list: () => call("files.list"),
      get: (name) => call("files.get", name),
      dataUrl: (name) => call("files.dataUrl", name),
      save: (name, data, mime) => call("files.save", name, data, mime),
    },
    log: (...a) => call("log", ...a),
  };
})();`;

const escapeScript = (code: string) => code.replace(/<\/script/gi, "<\\/script");
const escapeStyle = (css: string) => css.replace(/<\/style/gi, "<\\/style");
const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "i").exec(tag)?.[2];

/** The html component an app starts from: index.html, else the nearest html component. */
export function appEntry(wf: Workflow, scope: Scope): string | undefined {
  if (resolveComponent(wf, scope, "index.html")?.component.kind === "html") return "index.html";
  return visibleComponents(wf, scope).find((v) => v.component.kind === "html")?.component.name;
}

/** `modules`: the active modules with their code, inlined in <head> before any app script. */
export function composeApp(wf: Workflow, scope: Scope, modules: BankModule[] = []): ComposedApp | null {
  const entry = appEntry(wf, scope);
  if (!entry) return null;
  const missing: string[] = [];
  const used = new Set<string>();
  const lookup = (name: string | undefined, kind: "css" | "script") => {
    if (!name || /^[a-z]+:|^\/\//i.test(name)) return undefined;
    const clean = name.replace(/^\.\//, "");
    const found = resolveComponent(wf, scope, clean);
    if (!found || found.component.kind !== kind) {
      missing.push(clean);
      return undefined;
    }
    used.add(found.component.id);
    return found.component;
  };

  let html = resolveComponent(wf, scope, entry)!.component.content;
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
    const c = lookup(attr(tag, "href"), "css");
    return c ? `<style data-component="${c.name}">\n${escapeStyle(c.content)}\n</style>` : tag;
  });
  html = html.replace(/<script\b([^>]*)\bsrc\s*=\s*(["'])(.*?)\2([^>]*)>\s*<\/script>/gi, (tag, before: string, _q, src: string, after: string) => {
    const c = lookup(src, "script");
    if (!c) return tag;
    const type = /type\s*=\s*["']module["']/i.test(before + after) ? ' type="module"' : "";
    return `<script data-component="${c.name}"${type}>\n${escapeScript(c.content)}\n</script>`;
  });

  // Global styles apply to every app unless the page already pulled them in.
  const globalCss = wf.globals.filter((c) => c.kind === "css" && !used.has(c.id) && resolveComponent(wf, scope, c.name)?.scope === GLOBAL);
  const libs = modules.flatMap((m) => m.files.map((f) => `<script data-module="${m.name}" data-file="${f.name.replace(/[^\w.-]/g, "_")}">\n${escapeScript(f.code)}\n</script>`)).join("");
  const head = `<script>${SHIM}</script>${libs}${globalCss.map((c) => `<style data-component="${c.name}">\n${escapeStyle(c.content)}\n</style>`).join("")}`;
  if (/<head\b[^>]*>/i.test(html)) html = html.replace(/<head\b[^>]*>/i, (m) => m + head);
  else if (/<html\b[^>]*>/i.test(html)) html = html.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${head}</head>`);
  else html = `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${html}</body></html>`;
  return { html, entry, missing: [...new Set(missing)] };
}

/** True when any app is visible from `scope`. */
export const hasApp = (wf: Workflow, scope: Scope) => !!appEntry(wf, scope);

/** The URL of `scope`'s app in its own tab (ui/app.html). */
export const appTabUrl = (wfId: string, scope: Scope) =>
  chrome.runtime.getURL(`ui/app.html?id=${encodeURIComponent(wfId)}&scope=${encodeURIComponent(scope)}`);
