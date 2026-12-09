// A workflow app in its own tab (ui/app.html?id=<workflow>&scope=<global | step id>): the same app
// the canvas's App tab previews (that scope's index.html with its components, active modules
// preloaded), full-window in the same sandbox page. This page serves the app's workflowApi itself
// (LLM, datasets, variables, files, read, log) through a Runtime, saves what the app changes, and
// follows edits made on the canvas. Reload re-renders after the app's components changed.
// With `run=<token>` the tab shows an app step's app while the step runs on the canvas: the canvas
// owns the run, so the app's workflowApi calls and its done / fail / resize go there over the
// workflow's run channel (workflow/step-channel.ts), and the canvas closes this tab when it ends.

import { h } from "./dom";
import { backendOptions, LlmClient } from "./llm-client";
import { composeApp, locateAppError, type AppErrorReport, type AppStepInfo } from "./workflow/app";
import type { SourceInfo } from "../shared/stack";
import { runChannelName, type ChannelMessage } from "./workflow/step-channel";
import { GLOBAL, scopeLabel, type Scope, type Workflow } from "./workflow/model";
import { activeModulesWithCode, missingModules } from "./workflow/modules";
import { Runtime } from "./workflow/runtime";
import { getWorkflow, onWorkflowChange, saveWorkflow, TAB_ID } from "./workflow/store";

const params = new URLSearchParams(location.search);
const id = params.get("id") ?? "";
const scope: Scope = params.get("scope") || GLOBAL;
const app = document.getElementById("app")!;
const client = new LlmClient();
const status = h("span", { class: "small muted", role: "status" });
const title = h("strong", {});
const frame = h("iframe", { class: "app-tab-frame", title: "Workflow app", src: chrome.runtime.getURL("ui/app-sandbox.html") });
let wf: Workflow;
let backends: Array<[string, string]> = [];
let ready = false;
let pendingHtml: string | null = null;
/** Run mode: the token of the canvas's step run, and the step once the canvas sent it. */
const runToken = params.get("run") ?? "";
let runStep: AppStepInfo | null = null;
let channel: BroadcastChannel | null = null;
type Untokened<T> = T extends unknown ? Omit<T, "token"> : never;
const toCanvas = (m: Untokened<ChannelMessage>) => channel?.postMessage({ ...m, token: runToken });

// ---- Saving what the app changes (datasets, variables, files) -----------------------

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function commit() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveWorkflow(wf).catch((e: Error) => setStatus(`Not saved: ${e.message}`, true));
  }, 200);
}

function fallbackBackend(): string {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("playground.backend");
  } catch {
    /* storage unavailable */
  }
  return backends.some(([b]) => b === saved) ? saved! : (backends[0]?.[0] ?? "local");
}

const runtime = new Runtime({
  get: () => wf,
  commit,
  client,
  fallbackBackend,
  // Apps have no tool access (workflowApi has no tool method).
  confirmTool: async () => false,
});

/** The shown app's scripts, to say where its errors happened. */
let sources: ReadonlyMap<string, SourceInfo> = new Map();

function setStatus(text: string, error = false) {
  status.textContent = text;
  status.classList.toggle("warn-text", error);
}

// ---- Rendering ------------------------------------------------------------------

async function render() {
  if (wf.untrusted) {
    frame.hidden = true;
    setStatus("This workflow was imported and its scripts aren't allowed yet. Open it, review it and click Allow scripts.", true);
    return;
  }
  const [modules, absent] = await Promise.all([activeModulesWithCode(wf).catch(() => []), missingModules(wf).catch(() => [])]);
  if (runToken && !runStep) {
    frame.hidden = true;
    setStatus("Waiting for the workflow canvas to start this step…");
    return;
  }
  const composed = composeApp(wf, scope, modules, runStep);
  sources = composed?.sources ?? new Map();
  if (!composed) {
    frame.hidden = true;
    setStatus(`No app in ${scopeLabel(wf, scope)}: add an html component named index.html.`, true);
    return;
  }
  frame.hidden = false;
  document.title = `${wf.name} · ${scope === GLOBAL ? "app" : scopeLabel(wf, scope)}`;
  title.textContent = `${wf.name} · ${scopeLabel(wf, scope)}`;
  const problems = [
    composed.missing.length ? `Not found as components: ${composed.missing.join(", ")}` : "",
    absent.length ? `Active modules missing from the module bank: ${absent.map((m) => m.name).join(", ")}` : "",
  ].filter(Boolean);
  setStatus(problems.join(" · ") || (runStep ? `Step "${runStep.title}" is waiting for you` : "Loading…"), problems.length > 0);
  if (ready) frame.contentWindow?.postMessage({ type: "render", html: composed.html }, "*");
  else pendingHtml = composed.html;
}

window.addEventListener("message", (ev: MessageEvent) => {
  if (ev.source !== frame.contentWindow) return;
  const m = ev.data as { type?: string; callId?: string; method?: string; args?: unknown[]; message?: string };
  if (m?.type === "app-sandbox-ready") {
    ready = true;
    if (pendingHtml !== null) frame.contentWindow?.postMessage({ type: "render", html: pendingHtml }, "*");
    pendingHtml = null;
  } else if (m?.type === "step-done" || m?.type === "step-fail" || m?.type === "step-resize") {
    const d = ev.data as { output?: unknown; message?: string; size?: string };
    if (!runStep) return;
    if (m.type === "step-done") toCanvas({ type: "done", output: d.output ?? null });
    else if (m.type === "step-fail") toCanvas({ type: "fail", message: String(d.message ?? "") });
    else toCanvas({ type: "resize", size: d.size === "full" || d.size === "tab" ? d.size : "panel" });
  } else if (m?.type === "app-api" && m.callId && runStep) {
    // The step runs on the canvas: it serves the call (with the step methods) and answers here.
    toCanvas({ type: "api", callId: m.callId, method: String(m.method), args: Array.isArray(m.args) ? m.args : [] });
  } else if (m?.type === "app-loaded") {
    if (status.textContent === "Loading…") setStatus("");
  } else if (m?.type === "app-error") {
    setStatus(`App error: ${locateAppError(ev.data as AppErrorReport, sources)}`, true);
  } else if (m?.type === "app-api" && m.callId) {
    const handle = runtime.handler(scope, (line) => setStatus(`log: ${line}`), { app: true });
    handle(String(m.method), Array.isArray(m.args) ? m.args : []).then(
      (result) => frame.contentWindow?.postMessage({ type: "app-api-result", callId: m.callId, result: result ?? null }, "*"),
      (e: Error) => frame.contentWindow?.postMessage({ type: "app-api-result", callId: m.callId, error: e.message }, "*"),
    );
  }
});

/** Run mode: join the canvas's run channel and ask for the step. */
function joinRun() {
  channel = new BroadcastChannel(runChannelName(id));
  channel.onmessage = (ev: MessageEvent<ChannelMessage>) => {
    const m = ev.data;
    if (!m || m.token !== runToken) return;
    if (m.type === "run") {
      if (m.step) {
        runStep = m.step;
        void render();
      } else if (runStep) {
        runStep = null;
        frame.contentWindow?.postMessage({ type: "step-run", step: null }, "*");
        setStatus("The step ended. You can close this tab.");
      }
    } else if (m.type === "api-result") {
      frame.contentWindow?.postMessage({ type: "app-api-result", callId: m.callId, ...(m.error !== undefined ? { error: m.error } : { result: m.result ?? null }) }, "*");
    }
  };
  toCanvas({ type: "hello" });
  setTimeout(() => {
    if (!runStep) setStatus("This step isn't running any more. Run it again from the workflow canvas.", true);
  }, 5000);
}

async function main() {
  if (!id) throw new Error("No workflow id in the address");
  const loaded = await getWorkflow(id);
  if (!loaded) throw new Error("This workflow doesn't exist (it may have been deleted)");
  wf = loaded;
  backends = await backendOptions(client).catch(() => []);
  // The canvas (or another tab) changed the workflow: keep its data current for the app's calls.
  // The app itself re-renders only on Reload, so it doesn't restart under the user.
  onWorkflowChange(async (c) => {
    if (c.id !== wf.id || c.source === TAB_ID) return;
    if (c.deleted) {
      app.replaceChildren(h("p", { class: "warn" }, "This workflow was deleted."));
      return;
    }
    const fresh = await getWorkflow(wf.id);
    if (fresh) wf = fresh;
  });
  app.append(
    h("header", { class: "row app-tab-head" },
      title,
      status,
      h("span", { class: "pg-spacer" }),
      runToken
        ? h("span", { class: "row" },
          h("button", { type: "button", title: "Move this step's app back to the workflow's side panel", onclick: () => toCanvas({ type: "resize", size: "panel" }) }, "Back to the panel"),
          h("button", { type: "button", class: "danger", title: "Stop this step without a result", onclick: () => toCanvas({ type: "cancel" }) }, "Cancel step"))
        : h("button", { type: "button", onclick: () => void render() }, "Reload"),
      h("a", { href: `workflow.html?id=${encodeURIComponent(id)}`, class: "small" }, "Open workflow")),
    frame,
  );
  // The sandbox page announces itself; a frame that loaded before we listened still counts.
  frame.addEventListener("load", () => {
    ready = true;
    if (pendingHtml !== null) frame.contentWindow?.postMessage({ type: "render", html: pendingHtml }, "*");
    pendingHtml = null;
  });
  if (runToken) joinRun();
  await render();
}

main().catch((e) => app.replaceChildren(h("div", { class: "options" }, h("p", { class: "warn" }, String((e as Error).message ?? e)), h("a", { href: "workflows.html" }, "← All workflows"))));
