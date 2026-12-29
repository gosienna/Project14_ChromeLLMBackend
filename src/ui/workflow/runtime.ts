// Runs workflow blocks. Every block runs in its own app-sandbox frame (blocks.ts) with one api
// (block-doc.ts), served here by handler(): llm, read, log, data, vars, files, tool, tabs. A
// preview gets the reads and harmless writes; a running block also gets tools, tabs and deletes.
// A "once" block ends with an output (api.done, or main.js's return value); a "live" block keeps
// running until it is stopped. Tabs a run opens are tracked in a RunContext that lasts for the
// page, so a tab block 1 logged in to is still the current tab for block 2.
//
// Where a block runs: the workflow tab runs blocks on the canvas or in the side panel itself, and
// hands a block that belongs in its own tab (or already runs in another page) to that page through
// `remote` (presence.ts). A block running for real holds its lock, so it runs in one place only.

import { IMAGE_MIME_TYPES, MAX_IMAGE_BASE64, MAX_IMAGES_PER_MESSAGE, type ChatMessage, type ImageInput, type SessionInfo } from "../../shared/protocol";
import type { BankModule } from "../../shared/modules";
import { send as uiSend } from "../dom";
import type { LlmClient } from "../llm-client";
import type { ToolRecord } from "../tools/registry";
import { runTool } from "../tools/run";
import { BlockRunner, LlmGate, type RunningBlock } from "./blocks";
import { ModuleToolRunner } from "./modules";
import { getSkills } from "../../shared/skill-store";
import { describeMatches, pageMatches } from "../../shared/page-blocks";
import { inlineSkills } from "../../shared/skills";
import { blobToDataUrl, bytesToBase64, deleteFile, describeFile, readFile, saveFile, sniffImageMime, toBlob } from "./data-files";
import { blockEntry, blockLocation, blockMode, blockSkills, GLOBAL, predecessors, resolveLlm, visibleLlmRoles, resetVars, resolveComponent, resolveVar, runOrder, setVar, defineVar, deleteVar, visibleFiles, visibleVars, previewValue, varDefinition, type Block, type BlockLocation, type UiSize, writeComponent, type RunRecord, type Scope, type Workflow } from "./model";

type Args = Record<string, unknown>;

/** How long a headless once block may run; a block with a UI waits for the user as long as it takes. */
export const BLOCK_TIMEOUT_MS = 10 * 60_000;
const TAB_LOAD_TIMEOUT_MS = 30_000;
const MAX_LOGS = 500;
const MAX_LOG_LINE = 2000;

export interface RuntimeHost {
  get(): Workflow;
  commit(): void;
  client: LlmClient;
  /** Backend used when neither the block nor the workflow names one. */
  fallbackBackend(): string;
  /** Ask the user before a tool marked "ask first" runs from a block. */
  confirmTool(rec: ToolRecord, args: Args, blockId: string): Promise<boolean>;
  /** The workflow's active modules with their code (preloaded in every block). */
  modules(): Promise<BankModule[]>;
  onLog?(blockId: string, line: string): void;
  onState?(blockId: string, state: BlockState): void;
  /** The running blocks changed (one started, ended or reported an error). */
  framesChanged?(): void;
  /** A block asked for another UI size on the canvas (api.ui.resize). */
  resizeUi?(blockId: string, size: Partial<UiSize>): void;
  /** A run of the block starts: its log starts over (before its code can log). */
  starting?(blockId: string): void;
  /** Take a block's lock before it runs for real (presence.ts claimBlock); null: another page has it. */
  claim?(blockId: string, waitMs: number): Promise<(() => void) | null>;
  /** Other pages: a block's own tab, or a page that runs a block now. Absent in a block's own tab. */
  remote?: RemoteBlocks;
  /** A block is about to run in this page, shown at `where` (canvas or side panel). */
  place?(blockId: string, where: BlockLocation): void;
  /** Where this page shows a block it runs (canvas or side panel). */
  placement?(blockId: string): BlockLocation | undefined;
  /** api.page: only a page block's frame on its page has one (page-block.ts → the page overlay). */
  page?(blockId: string, op: string, args: Record<string, unknown>): Promise<unknown>;
}

/** A run as another page reports it: the record (a live block: its start) and a live block's report. */
export interface RunResult {
  record: RunRecord;
  report?: string;
}

/** Running blocks in other pages (presence.ts). */
export interface RemoteBlocks {
  /** The page that runs `blockId` now, if another one does. */
  owner(blockId: string): { page: string; location: BlockLocation } | undefined;
  /** Ask that page to run it. */
  request(page: string, blockId: string, input: unknown): Promise<RunResult>;
  /** Open the block's own tab and run it there. */
  runInNewTab(blockId: string, input: unknown, active: boolean): Promise<RunResult>;
  /** Stop it where it runs and wait until it let go. */
  stopAndWait(blockId: string): Promise<void>;
  /** Stop this workflow's blocks in every other page. */
  stopAll(): void;
}

/** How long a page waits for a block's lock (another page may be letting go of it). */
const CLAIM_WAIT_MS = 3000;

/** "waiting": a once block's UI is waiting for the user; "live": a live block is running. */
export type BlockState = "running" | "waiting" | "live" | "idle";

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

/**
 * api.llm()'s argument as messages. `images` (on the prompt, or on user entries of `messages`)
 * stay unresolved here: `imageRefs` maps a message's index in [...history, last] to its image
 * references (file names, data: URLs, Blobs, bytes), which the runtime turns into base64.
 */
export function llmInput(input: unknown): { history: ChatMessage[]; last: ChatMessage; temperature?: number; use?: string; imageRefs?: Record<number, unknown[]> } {
  if (typeof input === "string") return { history: [], last: { role: "user", content: input } };
  if (!input || typeof input !== "object") throw new Error("api.llm() takes a prompt string or { prompt | messages, images, system, temperature, use }");
  const o = input as { prompt?: unknown; messages?: unknown; system?: unknown; temperature?: unknown; images?: unknown; use?: unknown };
  if (o.use !== undefined && (typeof o.use !== "string" || !o.use)) throw new Error("use is the name of one of the block's LLM roles");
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
  return { history: messages, last, ...(temperature === undefined ? {} : { temperature }), ...(typeof o.use === "string" ? { use: o.use } : {}), ...(Object.keys(refs).length ? { imageRefs: refs } : {}) };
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

/** A block's input as kept in its run record: as is, or a preview when it is large. */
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
  readonly runner: BlockRunner;
  /** Tools of the workflow's active modules (blocks' api.tool and the canvas chat). */
  readonly moduleTools = new ModuleToolRunner();
  private requests = new Set<string>();
  /** A once run in progress: one block, or "all" for the whole workflow. */
  private running: string | null = null;
  private stopped = false;
  /** Live blocks' LLM gates, by block id. */
  private gates = new Map<string, LlmGate>();
  /** Locks this page holds, by block id; `run` is the run holding it (a restart takes it over). */
  private claims = new Map<string, { release: () => void; run: symbol }>();

  constructor(
    private host: RuntimeHost,
    /** Where block frames live (FrameLayer.element). */
    layer: HTMLElement,
    opts: { onWebPage?: boolean } = {},
  ) {
    this.runner = new BlockRunner(
      {
        get: () => this.host.get(),
        modules: () => this.host.modules(),
        handler: (block, o) => this.handler(block.id, o.log, { running: o.running, blockId: block.id, ...(blockMode(block) === "live" && o.running ? { gate: this.gate(block.id) } : {}) }),
        log: (id, line) => this.host.onLog?.(id, line),
        changed: () => this.host.framesChanged?.(),
        resize: (id, size) => this.host.resizeUi?.(id, size),
      },
      layer,
      !!opts.onWebPage,
    );
  }

  /** A once run (a block or the whole workflow) is in progress. */
  get busy() {
    return this.running !== null;
  }

  /** Live blocks running now. */
  get live(): RunningBlock[] {
    return this.runner.active.filter((b) => b.mode === "live");
  }

  private gate(id: string): LlmGate {
    let g = this.gates.get(id);
    if (!g) this.gates.set(id, (g = new LlmGate()));
    return g;
  }

  /** Hold the block's lock for run `run` (taking over this page's own hold on it, on a restart). */
  private async claim(blockId: string, run: symbol): Promise<void> {
    this.host.starting?.(blockId);
    const held = this.claims.get(blockId);
    if (held) {
      held.run = run;
      return;
    }
    if (!this.host.claim) return;
    const release = await this.host.claim(blockId, CLAIM_WAIT_MS);
    if (!release) throw new Error("This block is running in another tab: stop it there, or run it there");
    // Another run of it may have claimed it while this one waited.
    const now = this.claims.get(blockId);
    if (now) {
      release();
      now.run = run;
      return;
    }
    this.claims.set(blockId, { release, run });
  }

  /** Let go of the block's lock, if run `run` still holds it. */
  private unclaim(blockId: string, run: symbol) {
    const held = this.claims.get(blockId);
    if (!held || held.run !== run) return;
    this.claims.delete(blockId);
    held.release();
  }

  /** Blocks this page runs for real now. */
  get claimed(): string[] {
    return [...this.claims.keys()];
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
    // The block's skills come first, as instructions (api.llm has no tools, so skill_read isn't there).
    const skillText = scope === GLOBAL ? "" : inlineSkills(await getSkills(blockSkills(this.host.get().blocks.find((b) => b.id === scope))).catch(() => []));
    if (skillText) {
      if (all[0]?.role === "system") all[0] = { ...all[0], content: `${skillText}\n\n${all[0].content}` };
      else all.unshift({ role: "system", content: skillText });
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

  /**
   * What api.llm(input) from `scope` would fail with before reaching the model, without calling it
   * (mocked api.llm in tests): a bad argument, an image that can't be read, or images for a
   * backend that reads text only (the host's own check, asked through `info`).
   */
  async checkLlm(scope: Scope, input: unknown): Promise<void> {
    const parsed = llmInput(input);
    if (!parsed.imageRefs) return;
    const read = async (name: string) => (await readFile(this.host.get(), scope, name)).blob;
    for (const refs of Object.values(parsed.imageRefs)) await Promise.all(refs.map((r) => imageInput(r, read)));
    const backend = resolveLlm(this.host.get(), scope, parsed.use, this.host.fallbackBackend());
    const info = await this.host.client.request<{ name?: string; images?: boolean }>({ kind: "info" }, {}, backend).promise;
    if (!info.images) throw new Error(`${info.name ?? backend} does not accept images`);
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
   * Serve one api call from a block in `scope`. `running`: the block runs for real (a preview gets
   * only reads and harmless writes; tools, tabs and deletes need a run). `gate`: a live block's
   * LLM gate. `opened` collects the tabs this run opened.
   */
  handler(scope: Scope, log: (line: string) => void, opts: { running?: boolean; opened?: Set<number>; blockId?: string; gate?: LlmGate } = {}) {
    const wf = () => this.host.get();
    return async (method: string, a: unknown[]): Promise<unknown> => {
      switch (method) {
        case "log":
          log(fmt(a));
          return null;
        case "llm.roles":
          return Object.fromEntries(visibleLlmRoles(wf(), scope).map((r) => [r.role, r.id]));
        case "llm": {
          // `use` names one of the block's LLM roles; the role is read now, so a change applies to the next call.
          const backend = resolveLlm(wf(), scope, llmInput(a[0]).use, this.host.fallbackBackend());
          const call = () => this.llm(backend, a[0], scope);
          return opts.gate ? opts.gate.run(call) : call();
        }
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
          return visibleVars(wf(), scope).map(({ variable: v, scope: s }) => ({ name: v.name, kind: v.kind, value: v.value, scope: s === GLOBAL ? "global" : "private", description: v.description, ...(v.io ? { io: v.io } : {}), ...(v.type ? { type: v.type } : {}), ...(v.options ? { options: v.options } : {}) }));
        case "vars.set": {
          const name = String(a[0] ?? "");
          const r = setVar(wf(), scope, name, a[1] === undefined ? null : a[1]);
          this.host.commit();
          log(`var ${name} = ${previewValue(r.variable.value)}${r.created ? " (new, dynamic)" : ""}`);
          return r.variable.value;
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
      if (!opts.running) throw new Error(`api.${method} works only while the block runs (Run it; a preview only shows it)`);
      switch (method) {
        case "vars.define": {
          const name = String(a[0] ?? "");
          const v = defineVar(wf(), (a[1] as { global?: unknown } | undefined)?.global === true ? GLOBAL : scope, name, varDefinition(a[1]));
          this.host.commit();
          return { name: v.name, kind: v.kind, value: v.value, ...(v.io ? { io: v.io } : {}), ...(v.type ? { type: v.type } : {}) };
        }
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
        case "tool": {
          const name = String(a[0] ?? "");
          const args = (a[1] && typeof a[1] === "object" ? a[1] : {}) as Args;
          log(`tool ${name}`);
          // Tools of the workflow's active modules run here, in their own sandbox.
          const moduleResult = await this.moduleTools.run(wf(), name, args);
          if (moduleResult) return moduleResult.value;
          return runTool(name, args, {
            confirm: (rec, args) => this.host.confirmTool(rec, args, opts.blockId ?? ""),
            webSearch: (args) => uiSend({ type: "tool:web_search", args }),
            defaultTabId: () => this.ctx.current,
            denyGroups: ["workflow", "skills"],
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
        default:
          if (method.startsWith("page.")) {
            if (!opts.running) throw new Error(`api.${method} works only while the block runs`);
            if (!this.host.page || !opts.blockId) throw new Error(`api.${method} needs the block to run on a web page (location "page"); here it runs in the ${scope === GLOBAL ? "app" : "canvas or side panel"}`);
            const arg = (a[0] && typeof a[0] === "object" ? a[0] : {}) as Record<string, unknown>;
            return this.host.page(opts.blockId, method.slice(5), arg);
          }
          break;
        case "tabs.close": {
          const id = Number(a[0]);
          if (!this.ctx.tabs.has(id)) throw new Error("Only tabs this app opened can be closed");
          await this.closeTab(id);
          return null;
        }
      }
      throw new Error(`api.${method} is not available`);
    };
  }

  /** The input a block receives: its predecessors' last outputs (one value, or a list for several). */
  inputFor(block: Block, outputs?: Map<string, unknown>): unknown {
    const preds = predecessors(this.host.get(), block.id);
    const values = preds.map((p) => (outputs?.has(p.id) ? outputs.get(p.id) : (p.lastRun?.output ?? null)));
    return values.length === 0 ? null : values.length === 1 ? values[0] : values;
  }

  private record(blockId: string, r: RunRecord) {
    // The block may have been deleted meanwhile.
    const live = this.host.get().blocks.find((s) => s.id === blockId);
    if (!live) return;
    live.lastRun = r;
    this.host.commit();
  }

  private logger(blockId: string, logs: string[]) {
    return (line: string) => {
      if (logs.length < MAX_LOGS) logs.push(line.slice(0, MAX_LOG_LINE));
      this.host.onLog?.(blockId, line);
    };
  }

  /**
   * Run a block. A once block runs to its output (the record says how it went); a live block is
   * started and keeps running (the record is its start; Stop or a failure updates it).
   */
  async runBlock(blockId: string, outputs?: Map<string, unknown>, opts: { in?: BlockLocation } = {}): Promise<RunRecord> {
    return (await this.run(blockId, outputs, opts)).record;
  }

  /**
   * Run a block where it belongs. If another page runs it now, that page runs it again, unless
   * `opts.in` names another location: then it moves (stops there, starts at `in`). Otherwise it
   * runs at `in`, else its location: its own tab (opened for the run), or here (canvas or panel).
   * `opts.input` replaces the predecessors' outputs (a run another page asked for).
   */
  async run(blockId: string, outputs?: Map<string, unknown>, opts: { in?: BlockLocation; input?: { value: unknown } } = {}): Promise<RunResult> {
    const wf = this.host.get();
    const block = wf.blocks.find((s) => s.id === blockId);
    if (!block) throw new Error("That block no longer exists");
    if (wf.untrusted) throw new Error("This app was imported: review its code and click Allow scripts first");
    const remote = this.host.remote;
    if (remote) {
      // Running here: between the canvas and the side panel it only moves (it keeps running).
      if (opts.in && opts.in !== "tab" && opts.in !== "page" && this.runner.get(blockId)?.running) {
        this.host.place?.(blockId, opts.in);
        return { record: { status: "ok", startedAt: Date.now(), ms: 0, logs: [`moved to the ${opts.in === "canvas" ? "canvas" : "side panel"}`] }, report: "ok" };
      }
      const input = opts.input ? opts.input.value : this.inputFor(block, outputs);
      const owner = remote.owner(blockId);
      if (owner && (!opts.in || opts.in === owner.location)) return this.remotely(block, () => remote.request(owner.page, blockId, input));
      if (owner) await remote.stopAndWait(blockId);
      // Run again where it runs here now, unless asked for another location.
      const here = this.runner.get(blockId)?.running ? this.host.placement?.(blockId) : undefined;
      const where = opts.in ?? here ?? blockLocation(wf, block);
      if (where === "page") return this.remotely(block, () => startOnPage(wf, block));
      if (where === "tab") {
        if (this.runner.get(blockId)) this.runner.stop(blockId, "Moved to its own tab");
        return this.remotely(block, () => remote.runInNewTab(blockId, input, !!blockEntry(block) && (blockEntry(block)!.kind === "html" || blockMode(block) === "live")));
      }
      this.host.place?.(blockId, where);
      opts = { ...opts, input: { value: input } };
    }
    if (blockMode(block) === "live") return this.startLive(blockId, outputs, opts.input);
    return { record: await this.runOnce(blockId, outputs, opts.input) };
  }

  /** A run in another page, counted as this page's run (Run workflow waits for a once block). */
  private async remotely(block: Block, fn: () => Promise<RunResult>): Promise<RunResult> {
    const once = blockMode(block) === "once";
    const wasAll = this.running === "all";
    if (once && this.running && !wasAll) throw new Error("A block is already running");
    if (once && !wasAll) {
      this.running = block.id;
      this.stopped = false;
    }
    const startedAt = Date.now();
    try {
      return await fn();
    } catch (e) {
      return { record: { status: this.stopped ? "stopped" : "error", startedAt, ms: Date.now() - startedAt, error: (e as Error).message, logs: [] } };
    } finally {
      if (once && !wasAll) this.running = null;
    }
  }

  /** Run a once block here, to its output. */
  private async runOnce(blockId: string, outputs?: Map<string, unknown>, given?: { value: unknown }): Promise<RunRecord> {
    const wf = this.host.get();
    const block = wf.blocks.find((s) => s.id === blockId);
    if (!block) throw new Error("That block no longer exists");
    if (this.running && this.running !== "all") throw new Error("A block is already running");
    const logs: string[] = [];
    const log = this.logger(block.id, logs);
    const opened = new Set<number>();
    const startedAt = Date.now();
    const wasAll = this.running === "all";
    if (!wasAll) {
      this.running = block.id;
      this.stopped = false;
    }
    const run = Symbol(block.id);
    let record: RunRecord;
    const input = given ? given.value : this.inputFor(block, outputs);
    const recordedInput = forRecord(input);
    try {
      await this.claim(block.id, run);
    } catch (e) {
      if (!wasAll) this.running = null;
      record = { status: "error", startedAt, ms: 0, input: recordedInput, error: (e as Error).message, logs };
      this.record(blockId, record);
      return record;
    }
    this.host.onState?.(block.id, "running");
    // The block's dynamic variables start over with each run of it.
    if (resetVars(wf, block.id)) this.host.commit();
    try {
      let output: unknown = null;
      if (block.startUrl) {
        const r = await this.openTab(block.startUrl);
        opened.add(r.tabId);
        log(`opened tab ${r.tabId}: ${r.url}`);
        output = r;
      }
      const entry = blockEntry(block);
      if (entry) {
        // Its own handler, so the tabs it opens close with it (closeTabsAfter).
        const b = await this.runner.start(block, { running: true, input, handle: this.handler(block.id, log, { running: true, opened, blockId: block.id }), log });
        if (b.status === "loading") throw new Error(`The block did not load: ${(await this.runner.report(b, 0)).split("\n").slice(1).join("; ") || "no answer from its frame"}`);
        if (entry.kind === "html") {
          log("UI started: waiting for the user");
          this.host.onState?.(block.id, "waiting");
          output = await b.result;
        } else {
          let timer: ReturnType<typeof setTimeout> | undefined;
          output = await Promise.race([
            b.result,
            new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`The block did not finish within ${BLOCK_TIMEOUT_MS / 60_000} min`)), BLOCK_TIMEOUT_MS))),
          ]).finally(() => clearTimeout(timer));
        }
        // Never the output itself: a UI may return what the user typed (a password, say).
        log("finished");
      } else if (!block.startUrl) {
        log("Nothing to run: give the block a private main.js (code), index.html (a UI) or a start URL");
      }
      record = { status: "ok", startedAt, ms: Date.now() - startedAt, input: recordedInput, output, logs };
    } catch (e) {
      const err = e as Error;
      record = { status: this.stopped || err.name === "AbortError" ? "stopped" : "error", startedAt, ms: Date.now() - startedAt, input: recordedInput, error: err.message, logs };
    } finally {
      if (this.runner.get(block.id)?.running) this.runner.stop(block.id, "Finished");
      if (block.closeTabsAfter) for (const id of opened) await this.closeTab(id);
      if (!wasAll) this.running = null;
      this.unclaim(block.id, run);
      this.host.onState?.(block.id, "idle");
    }
    this.record(blockId, record);
    return record;
  }

  /**
   * Start a live block (restarting it if it runs). Resolves once it loaded, with its start record
   * and "ok" or the errors it reported while starting.
   */
  async startLive(blockId: string, outputs?: Map<string, unknown>, given?: { value: unknown }): Promise<{ record: RunRecord; report: string }> {
    const wf = this.host.get();
    const block = wf.blocks.find((s) => s.id === blockId);
    if (!block) throw new Error("That block no longer exists");
    if (wf.untrusted) throw new Error("This app was imported: review its code and click Allow scripts first");
    if (!blockEntry(block)) throw new Error(`Block "${block.title}" has nothing to run: give it a private main.js (code) or index.html (a UI)`);
    const logs: string[] = [];
    const log = this.logger(blockId, logs);
    const startedAt = Date.now();
    const run = Symbol(blockId);
    await this.claim(blockId, run);
    let b: RunningBlock;
    const input = given ? given.value : this.inputFor(block, outputs);
    try {
      if (resetVars(wf, block.id)) this.host.commit();
      if (block.startUrl) {
        const r = await this.openTab(block.startUrl);
        log(`opened tab ${r.tabId}: ${r.url}`);
      }
      b = await this.runner.start(block, { running: true, input, handle: this.handler(block.id, log, { running: true, blockId, gate: this.gate(blockId) }), log });
    } catch (e) {
      this.unclaim(blockId, run);
      throw e;
    }
    this.host.onState?.(blockId, "live");
    log("live: running until stopped");
    const end = (status: RunRecord["status"], error?: string) => {
      if (this.runner.get(blockId) === b) this.runner.stop(blockId, "Ended");
      this.unclaim(blockId, run);
      // Restarted: the new run is live.
      if (!this.runner.get(blockId)?.running) this.host.onState?.(blockId, "idle");
      this.record(blockId, { status, startedAt, ms: Date.now() - startedAt, input: forRecord(input), ...(error ? { error } : {}), logs });
    };
    b.result.then(
      (output) => {
        this.record(blockId, { status: "ok", startedAt, ms: Date.now() - startedAt, input: forRecord(input), output, logs });
        end("ok");
      },
      (e: Error) => end(e.name === "AbortError" ? "stopped" : "error", e.name === "AbortError" ? undefined : e.message),
    );
    const report = await this.runner.report(b);
    const record: RunRecord = { status: b.status === "failed" ? "error" : "ok", startedAt, ms: Date.now() - startedAt, input: forRecord(input), logs, ...(report !== "ok" ? { error: report } : {}) };
    return { record, report };
  }

  /** Stop one block (a live one, or a once block's UI that the user leaves), here or where it runs. */
  stopBlock(blockId: string) {
    if (!this.runner.get(blockId) && this.host.remote?.owner(blockId)) void this.host.remote.stopAndWait(blockId).catch(() => {});
    this.runner.stop(blockId, "Stopped");
  }

  /**
   * Run the whole workflow: global dynamic variables start over, every live block starts, then the
   * once blocks run in order, each one's output feeding the blocks after it. Stops at the first error.
   */
  async runAll(onBlock?: (block: Block, r: RunRecord) => void): Promise<void> {
    if (this.running) throw new Error("A run is already in progress");
    const order = runOrder(this.host.get());
    if (this.host.get().untrusted) throw new Error("This app was imported: review its code and click Allow scripts first");
    if (resetVars(this.host.get(), GLOBAL)) this.host.commit();
    this.running = "all";
    this.stopped = false;
    const outputs = new Map<string, unknown>();
    try {
      // Page blocks start on their pages, not in a workflow run.
      const runnable = order.filter((b) => blockLocation(this.host.get(), b) !== "page");
      for (const block of runnable) {
        if (blockMode(block) !== "live" || !blockEntry(block)) continue;
        if (this.stopped) break;
        const r = await this.run(block.id);
        onBlock?.(block, r.record);
      }
      for (const block of runnable) {
        if (this.stopped) break;
        if (blockMode(block) === "live") continue;
        const r = await this.runBlock(block.id, outputs);
        outputs.set(block.id, r.output ?? null);
        onBlock?.(block, r);
        if (r.status !== "ok") break;
      }
    } finally {
      this.running = null;
    }
  }

  /** Stop everything: the run, every block (live ones too, and those in other pages) and their LLM calls. */
  stop() {
    this.stopHere();
    this.host.remote?.stopAll();
  }

  /** Stop the run and the blocks of this page, and their LLM calls (another page asked). */
  stopHere() {
    this.stopped = true;
    for (const id of this.requests) this.host.client.abort(id);
    this.requests.clear();
    this.runner.stopAll("Stopped");
    this.moduleTools.reset();
  }
}

/**
 * Run on a page block: start it on the open tab its patterns match that the user used last, and
 * bring that tab forward. The page overlay starts it (the same path as its launcher and the Site
 * page's Start), so it runs on the page, in its own frame, not here.
 */
async function startOnPage(wf: Workflow, block: Block): Promise<RunResult> {
  const startedAt = Date.now();
  if (!block.page) throw new Error("This block has no page settings yet: open its settings (On web pages)");
  const patterns = describeMatches(block.page.matches);
  if (!block.page.enabled) {
    throw new Error(`This block runs on web pages (${patterns}) and isn't switched on yet. Tick "Active on pages" in its settings (it asks for access to those sites), then press Run again with a matching page open, or just open one: it shows there by itself.`);
  }
  // Tab URLs are visible for sites the extension has access to, which an active page block has.
  // The tab in front of the user first (the active tab of the window they used last: the one beside
  // the Chrome side panel), else the matching tab they used last.
  const matching = (t: chrome.tabs.Tab) => t.id !== undefined && !!t.url && pageMatches(block.page, t.url);
  const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tabs = (await chrome.tabs.query({})).filter(matching);
  tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  const tab = front && matching(front) ? front : tabs[0];
  if (!tab) throw new Error(`No open tab matches this block's patterns (${patterns}). Open a matching page: the block shows there by itself (or as a launcher button), or press Run again.`);
  // Right after switching it on, the overlay may still be being added to the page: try a few times.
  let reply: { ok?: boolean } | undefined;
  for (let i = 0; i < 5 && !reply; i++) {
    if (i) await new Promise((r) => setTimeout(r, 500));
    reply = (await chrome.tabs.sendMessage(tab.id!, { type: "page-overlay:start", wf: wf.id, block: block.id }).catch(() => undefined)) as { ok?: boolean } | undefined;
  }
  const where = tab.title || tab.url!;
  if (!reply) throw new Error(`Couldn't reach "${where}": reload that page and press Run again.`);
  if (!reply.ok) throw new Error(`"${where}" doesn't list this block yet (its settings may still be saving, or the site's access was removed). Reload the page or check "Active on pages", then press Run again.`);
  await chrome.tabs.update(tab.id!, { active: true }).catch(() => {});
  if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return { record: { status: "ok", startedAt, ms: Date.now() - startedAt, logs: [`started on the page "${where}"`] }, report: "ok" };
}
