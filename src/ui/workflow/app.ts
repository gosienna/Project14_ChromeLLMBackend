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

/** The step an app runs as (app steps), as the app sees it in workflowApi.step.current(). */
export interface AppStepInfo {
  id: string;
  title: string;
  input: unknown;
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
 * Runs inside the app document: postMessage bridge to the app sandbox page. `step` is set when the
 * app runs as its step: workflowApi.step works and the step-only methods (tool, tabs…) are served.
 */
const shim = (step: AppStepInfo | null) => `(() => {
  const calls = new Map();
  let n = 0;
  let stepRun = ${scriptJson(step)};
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
  const call = (method, ...args) => new Promise((resolve, reject) => {
    const callId = "a" + (++n);
    calls.set(callId, { resolve, reject });
    parent.postMessage({ type: "app-api", callId, method, args: args.map(clone) }, "*");
  });
  const notRunning = (what) => new Error(what + " works only while the app runs as its step (Run the step)");
  const stepOnly = (method) => (...a) => (stepRun ? call(method, ...a) : Promise.reject(notRunning("workflowApi." + method)));
  const end = (type, extra) => {
    if (!stepRun) throw notRunning("workflowApi.step." + (type === "step-done" ? "done" : "fail"));
    const stepId = stepRun.id;
    stepRun = null;
    parent.postMessage({ type, stepId, ...extra }, "*");
  };
  addEventListener("message", (ev) => {
    const m = ev.data;
    if (ev.source !== parent || !m) return;
    if (m.type === "step-run") {
      // The run ended (Stop, Cancel, or done from another surface).
      if (!m.step) stepRun = null;
      return;
    }
    if (m.type !== "app-api-result") return;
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
      define: stepOnly("vars.define"),
      delete: stepOnly("vars.delete"),
    },
    files: {
      list: () => call("files.list"),
      get: (name) => call("files.get", name),
      dataUrl: (name) => call("files.dataUrl", name),
      save: (name, data, mime) => call("files.save", name, data, mime),
      delete: stepOnly("files.delete"),
    },
    log: (...a) => call("log", ...a),
    tool: stepOnly("tool"),
    tabs: {
      open: stepOnly("tabs.open"),
      list: stepOnly("tabs.list"),
      close: stepOnly("tabs.close"),
      use: stepOnly("tabs.use"),
      current: stepOnly("tabs.current"),
    },
    step: {
      current: () => (stepRun ? { id: stepRun.id, title: stepRun.title, input: stepRun.input } : null),
      done: (output) => end("step-done", { output: clone(output) }),
      fail: (message) => end("step-fail", { message: String((message && message.message) || message || "The app failed") }),
      resize: (size) => {
        if (!stepRun) throw notRunning("workflowApi.step.resize");
        parent.postMessage({ type: "step-resize", size: String(size) }, "*");
      },
    },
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

/**
 * `modules`: the active modules with their code, inlined in <head> before any app script.
 * `step`: the app runs as that step (app steps), so workflowApi.step.current() is set from the start.
 */
export function composeApp(wf: Workflow, scope: Scope, modules: BankModule[] = [], step: AppStepInfo | null = null): ComposedApp | null {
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
  const head = `<script>${shim(step)}</script>${libs}${globalCss.map((c) => `<style data-component="${c.name}">\n${escapeStyle(c.content)}\n</style>`).join("")}`;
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
