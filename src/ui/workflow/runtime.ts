// Runs workflow steps: open the step's start URL, then execute its entry script in the sandbox
// page with the step API (input, llm, tool, data, vars, files, read, lib, log, tabs). Apps get a subset of the
// same API (app.ts APP_METHODS). Tabs a run opens are tracked in a RunContext that lasts for the
// page, so a tab step 1 logged in to is still the current tab for step 2.

import { IMAGE_MIME_TYPES, MAX_IMAGE_BASE64, MAX_IMAGES_PER_MESSAGE, type ChatMessage, type ImageInput, type SessionInfo } from "../../shared/protocol";
import { send as uiSend } from "../dom";
import type { LlmClient } from "../llm-client";
import type { ToolRecord } from "../tools/registry";
import { runTool, Sandbox } from "../tools/run";
import { activeModuleLib, ModuleToolRunner } from "./modules";
import { blobToDataUrl, bytesToBase64, deleteFile, describeFile, readFile, saveFile, sniffImageMime, toBlob } from "./data-files";
import type { AppStepRun } from "./step-channel";
import { GLOBAL, isAppStep, predecessors, resolveBackend, resetVars, resolveComponent, resolveVar, runOrder, setVar, defineVar, deleteVar, visibleFiles, visibleVars, previewValue, VARIABLE_KINDS, type VariableKind, writeComponent, type RunRecord, type Scope, type Step, type Workflow } from "./model";

type Args = Record<string, unknown>;

export const STEP_TIMEOUT_MS = 10 * 60_000;
const TAB_LOAD_TIMEOUT_MS = 30_000;
const MAX_LOGS = 500;
const MAX_LOG_LINE = 2000;

export const STEP_METHODS = [
  "llm", "tool", "data.get", "data.set", "read", "log",
  "vars.get", "vars.set", "vars.define", "vars.list", "vars.delete",
  "files.list", "files.get", "files.dataUrl", "files.save", "files.delete",
  "tabs.open", "tabs.list", "tabs.close", "tabs.use", "tabs.current",
  "modules.code",
];

export interface RuntimeHost {
  get(): Workflow;
  commit(): void;
  client: LlmClient;
  /** Backend used when neither the step nor the workflow names one. */
  fallbackBackend(): string;
  /** Ask the user before a tool marked "ask first" runs from a step. */
  confirmTool(rec: ToolRecord, args: Args, stepId: string): Promise<boolean>;
  /**
   * Show an app step's app until it ends the step (workflowApi.step.done / fail); resolves with
   * its output. `signal` aborts on Stop. Only the canvas runs app steps.
   */
  runApp?(run: AppStepRun, signal: AbortSignal): Promise<unknown>;
  onLog?(stepId: string, line: string): void;
  onState?(stepId: string, state: StepState): void;
}

/** "waiting": an app step's app is waiting for the user. */
export type StepState = "running" | "waiting" | "idle";

/** Tabs opened by workflow runs on this page; `current` is what browser tools default to. */
export class RunContext {
  tabs = new Set<number>();
  current: number | undefined;
  constructor() {
    chrome.tabs?.onRemoved?.addListener((id) => {
      this.tabs.delete(id);
      if (this.current === id) this.current = undefined;
    });
  }
}

function httpUrl(v: unknown): string {
  let u: URL;
  try {
    u = new URL(String(v));
  } catch {
    throw new Error(`"${String(v)}" is not a URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http(s) URLs can be opened");
  return u.href;
}

function waitForLoad(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id: number, info: { status?: string }) => {
      if (id === tabId && info.status === "complete") done();
    };
    const timer = setTimeout(done, TAB_LOAD_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => t.status === "complete" && done(), done);
  });
}

const fmt = (a: unknown[]) =>
  a
    .map((x) => (typeof x === "string" ? x : JSON.stringify(x)))
    .join(" ")
    .slice(0, MAX_LOG_LINE);

/** Normalize api.llm()'s argument: a prompt string, or { prompt | messages, system?, temperature? }. */
/**
 * api.llm()'s argument as messages. `images` (on the prompt, or on user entries of `messages`)
 * stay unresolved here: `imageRefs` maps a message's index in [...history, last] to its image
 * references (file names, data: URLs, Blobs, bytes), which the runtime turns into base64.
 */
export function llmInput(input: unknown): { history: ChatMessage[]; last: ChatMessage; temperature?: number; imageRefs?: Record<number, unknown[]> } {
  if (typeof input === "string") return { history: [], last: { role: "user", content: input } };
  if (!input || typeof input !== "object") throw new Error("api.llm() takes a prompt string or { prompt | messages, images, system, temperature }");
  const o = input as { prompt?: unknown; messages?: unknown; system?: unknown; temperature?: unknown; images?: unknown };
  const messages: ChatMessage[] = [];
  const refs: Record<number, unknown[]> = {};
  const takeImages = (v: unknown, role: string) => {
    if (v === undefined) return;
    if (!Array.isArray(v)) throw new Error("images is a list (file names, data: URLs, Blobs or bytes)");
    if (role !== "user") throw new Error("Only user messages can have images");
    if (v.length > MAX_IMAGES_PER_MESSAGE) throw new Error(`At most ${MAX_IMAGES_PER_MESSAGE} images per message`);
    if (v.length) refs[messages.length - 1] = v;
  };
  if (typeof o.system === "string" && o.system) messages.push({ role: "system", content: o.system });
  if (Array.isArray(o.messages)) {
    for (const m of o.messages) {
      const role = (m as { role?: unknown })?.role;
      const content = (m as { content?: unknown })?.content;
      if ((role !== "user" && role !== "assistant" && role !== "system") || typeof content !== "string") throw new Error("messages are { role: user|assistant|system, content: string, images? }");
      messages.push({ role, content });
      takeImages((m as { images?: unknown }).images, role);
    }
  }
  if (typeof o.prompt === "string") messages.push({ role: "user", content: o.prompt });
  if (o.images !== undefined) {
    // On the prompt: the last message, which must be the user's.
    if (messages.at(-1)?.role !== "user") throw new Error("api.llm() needs a prompt (the last message must be from the user)");
    takeImages(o.images, "user");
  }
  const last = messages.pop();
  if (!last || last.role !== "user") throw new Error("api.llm() needs a prompt (the last message must be from the user)");
  const temperature = typeof o.temperature === "number" ? Math.min(2, Math.max(0, o.temperature)) : undefined;
  return { history: messages, last, ...(temperature === undefined ? {} : { temperature }), ...(Object.keys(refs).length ? { imageRefs: refs } : {}) };
}

/** One api.llm() image reference as the backend's base64 input. */
export async function imageInput(ref: unknown, readNamed: (name: string) => Promise<Blob>): Promise<ImageInput> {
  let blob: Blob;
  let label: string;
  if (ref && typeof ref === "object" && !(ref instanceof Blob) && !(ref instanceof ArrayBuffer) && !ArrayBuffer.isView(ref)) {
    const o = ref as { mimeType?: unknown; data?: unknown };
    if (typeof o.mimeType !== "string" || typeof o.data !== "string") throw new Error("An image object is { mimeType, data (base64) }");
    blob = toBlob(o.data, o.mimeType);
    label = "an image object";
  } else if (typeof ref === "string" && !ref.startsWith("data:")) {
    blob = await readNamed(ref);
    label = `"${ref}"`;
  } else {
    blob = toBlob(ref);
    label = typeof ref === "string" ? "a data: URL" : "the image data";
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const mime = (IMAGE_MIME_TYPES as readonly string[]).includes(blob.type) ? blob.type : sniffImageMime(bytes);
  if (!mime) throw new Error(`${label} is not a PNG, JPEG, WebP or GIF image${blob.type ? ` (it is ${blob.type})` : ""}`);
  const data = bytesToBase64(bytes);
  if (data.length > MAX_IMAGE_BASE64) throw new Error(`${label} is too large for the model (about ${Math.floor((MAX_IMAGE_BASE64 * 3) / 4 / 1_000_000)} MB at most)`);
  return { mimeType: mime as ImageInput["mimeType"], data };
}

/** A step's input as kept in its run record: as is, or a preview when it is large. */
const RECORD_INPUT_BYTES = 20_000;
function forRecord(input: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(input);
  } catch {
    return "(not JSON)";
  }
  if (text === undefined) return null;
  return text.length > RECORD_INPUT_BYTES ? `${text.slice(0, RECORD_INPUT_BYTES)}… (${text.length} chars)` : input;
}

export class Runtime {
  readonly ctx = new RunContext();
  private sandbox = new Sandbox();
  /** Tools of the workflow's active modules (step scripts' api.tool and the canvas chat). */
  readonly moduleTools = new ModuleToolRunner();
  private requests = new Set<string>();
  /** App steps in progress (Stop aborts them). */
  private appRuns = new Set<AbortController>();
  private running: string | null = null;
  private stopped = false;

  constructor(private host: RuntimeHost) {}

  get busy() {
    return this.running !== null;
  }

  /**
   * One-shot LLM call on `backend`: a fresh session, the reply text, then the session is dropped.
   * Images named by file are looked up from `scope` (private first, then global).
   */
  async llm(backend: string, input: unknown, scope: Scope = GLOBAL): Promise<string> {
    const parsed = llmInput(input);
    const { temperature } = parsed;
    const all = [...parsed.history, parsed.last];
    for (const [i, refs] of Object.entries(parsed.imageRefs ?? {})) {
      const read = async (name: string) => (await readFile(this.host.get(), scope, name)).blob;
      all[Number(i)] = { ...all[Number(i)], images: await Promise.all(refs.map((r) => imageInput(r, read))) };
    }
    const last = all.pop()!;
    const history = all;
    const client = this.host.client;
    const create = client.request<SessionInfo>({ kind: "create", options: { ...(history.length ? { initialPrompts: history } : {}), ...(temperature === undefined ? {} : { temperature }) }, monitor: false }, {}, backend);
    this.requests.add(create.id);
    const session = await create.promise.finally(() => this.requests.delete(create.id));
    try {
      let text = "";
      const p = client.request<unknown>({ kind: "prompt", sessionId: session.sessionId, stream: true, input: [last] }, { onChunk: (t) => (text += t) }, backend);
      this.requests.add(p.id);
      await p.promise.finally(() => this.requests.delete(p.id));
      return text;
    } finally {
      client.send({ kind: "destroy", sessionId: session.sessionId }, backend);
    }
  }

  async openTab(url: unknown, opts: { active?: boolean } = {}): Promise<{ tabId: number; url: string }> {
    const href = httpUrl(url);
    const tab = await chrome.tabs.create({ url: href, active: opts.active ?? false });
    if (tab.id == null) throw new Error("Chrome did not open the tab");
    this.ctx.tabs.add(tab.id);
    this.ctx.current = tab.id;
    await waitForLoad(tab.id);
    return { tabId: tab.id, url: href };
  }

  private async closeTab(id: number) {
    this.ctx.tabs.delete(id);
    if (this.ctx.current === id) this.ctx.current = undefined;
    await chrome.tabs.remove(id).catch(() => {});
  }

  /**
   * Serve one api call from a step script (`stepScope` = its step) or an app (`app` = true: only
   * APP_METHODS, unless `appStep`: the app is running as its step and gets the step methods too,
   * except modules.code). `opened` collects the tabs this step opened.
   */
  handler(scope: Scope, log: (line: string) => void, opts: { app?: boolean; appStep?: boolean; opened?: Set<number>; stepId?: string } = {}) {
    const wf = () => this.host.get();
    return async (method: string, a: unknown[]): Promise<unknown> => {
      switch (method) {
        case "log":
          log(fmt(a));
          return null;
        case "llm":
          return this.llm(resolveBackend(wf(), scope, this.host.fallbackBackend()), a[0], scope);
        case "read": {
          const found = resolveComponent(wf(), scope, String(a[0] ?? ""));
          if (!found) throw new Error(`No component "${a[0]}"`);
          return found.component.content;
        }
        case "data.get": {
          const found = resolveComponent(wf(), scope, String(a[0] ?? ""));
          if (!found) return null;
          if (found.component.kind !== "dataset") return found.component.content;
          return found.component.content.trim() ? JSON.parse(found.component.content) : null;
        }
        case "data.set": {
          const name = String(a[0] ?? "");
          const w = wf();
          // Write where it already lives (a global dataset stays global), else in the caller's scope.
          const found = resolveComponent(w, scope, name);
          const target = found?.component.kind === "dataset" ? found.scope : scope;
          writeComponent(w, target, name, "dataset", JSON.stringify(a[1] ?? null, null, 2));
          this.host.commit();
          return { ok: true, scope: target === GLOBAL ? "global" : "private" };
        }
        case "vars.get":
          return resolveVar(wf(), scope, String(a[0] ?? ""))?.variable.value ?? null;
        case "vars.list":
          return visibleVars(wf(), scope).map(({ variable: v, scope: s }) => ({ name: v.name, kind: v.kind, value: v.value, scope: s === GLOBAL ? "global" : "private", description: v.description }));
        case "vars.set": {
          const name = String(a[0] ?? "");
          const r = setVar(wf(), scope, name, a[1] === undefined ? null : a[1]);
          this.host.commit();
          log(`var ${name} = ${previewValue(r.variable.value)}${r.created ? " (new, dynamic)" : ""}`);
          return r.variable.value;
        }
        case "vars.define": {
          const name = String(a[0] ?? "");
          const o = (a[1] && typeof a[1] === "object" ? a[1] : {}) as { kind?: unknown; initial?: unknown; description?: unknown; global?: unknown };
          if (o.kind !== undefined && !VARIABLE_KINDS.includes(o.kind as VariableKind)) throw new Error(`kind is "persistent" or "dynamic"`);
          const v = defineVar(wf(), o.global === true ? GLOBAL : scope, name, {
            ...(o.kind ? { kind: o.kind as VariableKind } : {}),
            ...(o.initial !== undefined ? { initial: o.initial } : {}),
            ...(typeof o.description === "string" ? { description: o.description } : {}),
          });
          this.host.commit();
          return { name: v.name, kind: v.kind, value: v.value };
        }
        case "files.list":
          return visibleFiles(wf(), scope).map(({ file, scope: s }) => describeFile(file, s));
        case "files.get":
          return (await readFile(wf(), scope, String(a[0] ?? ""))).blob;
        case "files.dataUrl":
          return blobToDataUrl((await readFile(wf(), scope, String(a[0] ?? ""))).blob);
        case "files.save": {
          const name = String(a[0] ?? "");
          const blob = toBlob(a[1], typeof a[2] === "string" && a[2] ? a[2] : undefined);
          const r = await saveFile(wf(), scope, name, blob, () => this.host.commit());
          log(`saved file ${name} (${r.file.mime}, ${r.file.size} bytes)`);
          return { ok: true, ...describeFile(r.file, r.scope) };
        }
      }
      if (opts.app && !opts.appStep) throw new Error(`workflowApi.${method} works only while the app runs as its step`);
      switch (method) {
        case "vars.delete": {
          const found = resolveVar(wf(), scope, String(a[0] ?? ""));
          if (!found) throw new Error(`No variable "${a[0]}" is visible here`);
          deleteVar(wf(), found.scope, found.variable.name);
          this.host.commit();
          return { ok: true };
        }
        case "files.delete":
          await deleteFile(wf(), scope, String(a[0] ?? ""), () => this.host.commit());
          return { ok: true };
        case "modules.code":
          if (opts.app) throw new Error("Apps get their modules preloaded");
          return activeModuleLib(wf(), String(a[0] ?? ""));
        case "tool": {
          const name = String(a[0] ?? "");
          const args = (a[1] && typeof a[1] === "object" ? a[1] : {}) as Args;
          log(`tool ${name}`);
          // Tools of the workflow's active modules run here, in their own sandbox.
          const moduleResult = await this.moduleTools.run(wf(), name, args);
          if (moduleResult) return moduleResult.value;
          return runTool(name, args, {
            confirm: (rec, args) => this.host.confirmTool(rec, args, opts.stepId ?? ""),
            webSearch: (args) => uiSend({ type: "tool:web_search", args }),
            defaultTabId: () => this.ctx.current,
            denyGroups: ["workflow"],
          }).then((text) => {
            try {
              return JSON.parse(text);
            } catch {
              return text;
            }
          });
        }
        case "tabs.open": {
          const o = (a[1] && typeof a[1] === "object" ? a[1] : {}) as { active?: unknown };
          const r = await this.openTab(a[0], { active: o.active === true });
          opts.opened?.add(r.tabId);
          log(`opened tab ${r.tabId}: ${r.url}`);
          return r;
        }
        case "tabs.list":
          return [...this.ctx.tabs];
        case "tabs.current":
          return this.ctx.current ?? null;
        case "tabs.use": {
          const id = Number(a[0]);
          if (!this.ctx.tabs.has(id)) {
            // Any open tab may be used, but only tabs the workflow opened are closed by it.
            await chrome.tabs.get(id).catch(() => {
              throw new Error(`Tab ${id} is not open`);
            });
          }
          this.ctx.current = id;
          return id;
        }
        case "tabs.close": {
          const id = Number(a[0]);
          if (!this.ctx.tabs.has(id)) throw new Error("Only tabs this workflow opened can be closed");
          await this.closeTab(id);
          return null;
        }
      }
      throw new Error(`api.${method} is not available`);
    };
  }

  /** The input a step receives: its predecessors' last outputs (one value, or a list for several). */
  inputFor(step: Step, outputs?: Map<string, unknown>): unknown {
    const preds = predecessors(this.host.get(), step.id);
    const values = preds.map((p) => (outputs?.has(p.id) ? outputs.get(p.id) : (p.lastRun?.output ?? null)));
    return values.length === 0 ? null : values.length === 1 ? values[0] : values;
  }

  async runStep(stepId: string, outputs?: Map<string, unknown>): Promise<RunRecord> {
    const wf = this.host.get();
    const step = wf.steps.find((s) => s.id === stepId);
    if (!step) throw new Error("That step no longer exists");
    if (wf.untrusted) throw new Error("This workflow was imported: review its scripts and click Allow scripts first");
    if (this.running && this.running !== "all") throw new Error("A step is already running");
    const logs: string[] = [];
    const log = (line: string) => {
      if (logs.length < MAX_LOGS) logs.push(line);
      this.host.onLog?.(step.id, line);
    };
    const opened = new Set<number>();
    const startedAt = Date.now();
    const wasAll = this.running === "all";
    if (!wasAll) {
      this.running = step.id;
      this.stopped = false;
    }
    this.host.onState?.(step.id, "running");
    // The step's dynamic variables start over with each run of it.
    if (resetVars(wf, step.id)) this.host.commit();
    const input = this.inputFor(step, outputs);
    const recordedInput = forRecord(input);
    let record: RunRecord;
    try {
      let output: unknown = null;
      if (step.startUrl) {
        const r = await this.openTab(step.startUrl);
        opened.add(r.tabId);
        log(`opened tab ${r.tabId}: ${r.url}`);
        output = r;
      }
      if (step.entry) {
        const found = resolveComponent(wf, step.id, step.entry);
        if (!found || found.component.kind !== "script") throw new Error(`Entry script "${step.entry}" not found`);
        output = await this.sandbox.run(found.component.content, {}, {
          values: { input, step: { id: step.id, title: step.title } },
          methods: STEP_METHODS,
          handle: this.handler(step.id, log, { opened, stepId: step.id }),
          timeoutMs: STEP_TIMEOUT_MS,
          name: found.component.name,
        });
      }
      if (isAppStep(wf, step)) {
        if (!this.host.runApp) throw new Error("App steps run on the workflow canvas");
        const ctrl = new AbortController();
        this.appRuns.add(ctrl);
        log("app started: waiting for the user");
        this.host.onState?.(step.id, "waiting");
        try {
          output = await this.host.runApp(
            {
              // The app works on what the entry script returned, else on the step's input.
              step: { id: step.id, title: step.title, input: step.entry ? output : input },
              size: step.appSize ?? "panel",
              handle: this.handler(step.id, log, { app: true, appStep: true, opened, stepId: step.id }),
            },
            ctrl.signal,
          );
        } finally {
          this.appRuns.delete(ctrl);
        }
        // Never the output itself: an app may return what the user typed (a password, say).
        log("app finished");
      } else if (!step.entry && !step.startUrl) {
        log("Nothing to run: give the step an entry script, a start URL or an app (a private index.html)");
      }
      record = { status: "ok", startedAt, ms: Date.now() - startedAt, input: recordedInput, output, logs };
    } catch (e) {
      const err = e as Error;
      record = { status: this.stopped || err.name === "AbortError" ? "stopped" : "error", startedAt, ms: Date.now() - startedAt, input: recordedInput, error: err.message, logs };
    } finally {
      if (step.closeTabsAfter) for (const id of opened) await this.closeTab(id);
      if (!wasAll) this.running = null;
      this.host.onState?.(step.id, "idle");
    }
    // The step may have been deleted meanwhile.
    const live = this.host.get().steps.find((s) => s.id === stepId);
    if (live) {
      live.lastRun = record;
      this.host.commit();
    }
    return record;
  }

  /** Run every step in order; each step's output feeds the steps after it. Stops at the first error. */
  async runAll(onStep?: (step: Step, r: RunRecord) => void): Promise<void> {
    if (this.running) throw new Error("A run is already in progress");
    const order = runOrder(this.host.get());
    // Global dynamic variables start over with each run of the whole workflow.
    if (resetVars(this.host.get(), GLOBAL)) this.host.commit();
    this.running = "all";
    this.stopped = false;
    const outputs = new Map<string, unknown>();
    try {
      for (const step of order) {
        if (this.stopped) break;
        const r = await this.runStep(step.id, outputs);
        outputs.set(step.id, r.output ?? null);
        onStep?.(step, r);
        if (r.status !== "ok") break;
      }
    } finally {
      this.running = null;
    }
  }

  stop() {
    this.stopped = true;
    for (const id of this.requests) this.host.client.abort(id);
    this.requests.clear();
    for (const c of this.appRuns) c.abort();
    this.appRuns.clear();
    this.sandbox.reset("Stopped");
    this.moduleTools.reset();
  }
}
