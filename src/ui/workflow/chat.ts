// The canvas side panel's chat: one conversation per scope (the whole workflow, or one block),
// on that scope's backend, with the enabled tools including the workflow tools. Not saved.

import { type ChatMessage, type Modality, type SessionInfo, type ToolDecl } from "../../shared/protocol";
import type { ModuleToolDecl } from "../../shared/modules";
import { Attachments, attachmentStrip, attachmentUrls } from "../chat/attachments";
import { Composer } from "../chat/composer";
import { ChatLog } from "../chat/log";
import { streamReply, type ToolCallEvent } from "../chat/reply";
import type { ToolCard } from "../chat/tool-card";
import { showUsage } from "../chat/usage";
import { h } from "../dom";
import { backendLabel, collectDiagnostics, type LlmClient } from "../llm-client";
import type { TraceEntry } from "../playground/raw";
import { declarations, listTools, type SkillOffer } from "../tools/registry";
import { runToolWithValue, type RunOptions } from "../tools/run";
import { ChatContext, type SentContext } from "./context";
import { CHAT_ROLE, findBlock, GLOBAL, setLlmRoles, type Scope } from "./model";
import { backendSelect, inheritedLlm, type RolePickerDeps } from "./llm-roles";

interface ChatState {
  log: ChatLog;
  session: SessionInfo | null;
  backend: string;
  transcript: ChatMessage[];
  /** Tokens the conversation has used, as of the last reply. */
  used?: number;
  /** What the open session was created with (the Context panel). */
  sent: SentContext | null;
  lastTrace: TraceEntry | null;
  /** Object URLs of images shown in this conversation; revoked when it is reset. */
  urls: string[];
  /** The start-of-chat auto-run question, until answered or the first message. */
  ask: HTMLElement | null;
}

export interface ChatDeps {
  watchPageUpdates(): () => Promise<void>;
  client: LlmClient;
  scope(): Scope;
  label(scope: Scope): string;
  backend(scope: Scope): string;
  /** For the heading's backend · model picker, which sets the scope's chat role. */
  roles: RolePickerDeps;
  systemPrompt(scope: Scope): string;
  toolOptions(confirm: RunOptions["confirm"], scope: Scope): RunOptions;
  /** Which skill tools the scope's chat is offered (it has skills; some have scripts). */
  skillOffer(scope: Scope): SkillOffer;
  /** Tools of the workflow's active modules. */
  moduleTools(): Promise<ModuleToolDecl[]>;
  /** Run one; undefined when `name` isn't a tool of an active module. */
  runModuleTool(name: string, args: Record<string, unknown>): Promise<{ value: unknown } | undefined>;
  /** The workflow's auto-run setting; null while its scripts aren't allowed (imported, untrusted). */
  autoRun(): boolean | null;
  setAutoRun(on: boolean): void;
}

const RESULT_LIMIT = 8000;
const LOCAL_RESULT_LIMIT = 3000;

export class WorkflowChat {
  readonly element: HTMLElement;
  private chats = new Map<Scope, ChatState>();
  private logBox = h("div", { class: "wf-chat-logs" });
  private heading = h("span", { class: "row small muted wf-chat-heading" });
  private usage = h("span", { class: "small muted" });
  private composer: Composer;
  private generating: string | null = null;
  private toolsStale = false;
  private context: ChatContext;
  private note = h("span", { class: "small pg-note", role: "status" });
  private attachments = new Attachments((message) => this.flash(message));
  /** What each backend reads besides text, from its `info`. */
  private inputSupport = new Map<string, Promise<Modality[]>>();

  constructor(private deps: ChatDeps) {
    this.context = new ChatContext(() => {
      const scope = this.deps.scope();
      const s = this.state(scope);
      return {
        label: this.deps.label(scope),
        backend: this.deps.backend(scope),
        sent: s.session ? s.sent : null,
        lastTrace: s.lastTrace,
        current: async () => ({ system: this.deps.systemPrompt(scope), tools: await this.tools(scope) }),
        renew: () => this.drop(s),
      };
    });
    this.composer = new Composer({
      placeholder: "Ask the model to build or change this scope…",
      onSubmit: () => void this.submit(),
      above: [this.context.panel, this.attachments.tray],
      left: [this.heading, this.usage, this.note],
      right: [h("button", { type: "button", onclick: () => this.reset() }, "New chat")],
      more: [
        ...this.attachments.controls,
        this.context.toggle,
        h("button", { type: "button", title: "Copy what happened to recent requests (ids and timings, no message text), to report a reply that hangs", onclick: (e: Event) => void this.copyDiagnostics(e.currentTarget as HTMLButtonElement) }, "Diagnostics"),
      ],
    });
    // For the browser console and the live e2e test.
    (globalThis as Record<string, unknown>).__llmDiagnostics = () => collectDiagnostics(this.deps.client);
    // The page calls show() once the workflow is loaded.
    this.element = h("div", { class: "wf-chat" }, this.logBox, this.composer.element);
    this.attachments.bind(this.composer.input, this.element);
  }

  /** The message box. */
  get input() {
    return this.composer.input;
  }

  private flash(text: string) {
    this.note.textContent = text;
    setTimeout(() => this.note.textContent === text && (this.note.textContent = ""), 5000);
  }

  /** Tell the tray what the selected scope's backend reads (images, audio, PDFs). */
  private async checkInputs(backend: string) {
    let known = this.inputSupport.get(backend);
    if (!known) {
      known = this.deps.client.request<{ images: boolean; inputs?: Modality[] }>({ kind: "info" }, {}, backend).promise
        .then((i): Modality[] => i.inputs ?? (i.images ? ["text", "image"] : ["text"]), (): Modality[] => ["text"]);
      this.inputSupport.set(backend, known);
    }
    const inputs = await known;
    if (this.deps.backend(this.deps.scope()) === backend) this.attachments.setAccepts(inputs);
  }

  private async copyDiagnostics(button: HTMLButtonElement) {
    const { text } = await collectDiagnostics(this.deps.client);
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      console.log(text);
      button.textContent = "Logged to console";
    }
    setTimeout(() => (button.textContent = "Diagnostics"), 2000);
  }

  /** The tool registry changed: sessions get the new tools on their next message. */
  markToolsStale() {
    this.toolsStale = true;
    this.context.refresh();
  }

  private state(scope = this.deps.scope()): ChatState {
    let s = this.chats.get(scope);
    if (!s) {
      const log = new ChatLog(scope === GLOBAL
        ? "Chat about the whole app: plan blocks, write global styles, datasets and helper scripts."
        : "Chat about this block: write its script, datasets and app. It can open tabs and use the browser tools.", "wf-log");
      s = { log, session: null, backend: "", transcript: [], sent: null, lastTrace: null, urls: [], ask: null };
      this.chats.set(scope, s);
      this.askAutoRun(s);
    }
    return s;
  }

  /** At the start of each chat: should scripts the chat runs go ahead without asking? */
  private askAutoRun(s: ChatState) {
    const on = this.deps.autoRun();
    if (on === null) return;
    const answer = (yes: boolean) => {
      this.deps.setAutoRun(yes);
      s.ask?.remove();
      s.ask = null;
      s.log.notice(yes
        ? "Auto-run is on: blocks, scripts and every tool, deletes and module adds included, go ahead without asking."
        : "Auto-run is off: you'll be asked before blocks run and before “Ask first” tools.");
    };
    s.ask = h("div", { class: "pg-ask small" },
      h("p", {}, "Run scripts without asking in this app? Blocks, scripts and every tool the chat or a block calls would go ahead without a prompt, including deleting parts of the app and adding modules."),
      h("div", { class: "row" },
        h("button", { type: "button", class: on ? "primary" : "", onclick: () => answer(true) }, "Run without asking"),
        h("button", { type: "button", class: on ? "" : "primary", onclick: () => answer(false) }, "Ask each time"),
        h("span", { class: "muted" }, `Now: ${on ? "auto-run on" : "ask each time"}`)));
    s.log.card(s.ask);
  }

  /** Show the selected scope's conversation. */
  show() {
    const scope = this.deps.scope();
    const s = this.state(scope);
    this.logBox.replaceChildren(s.log.element);
    this.heading.replaceChildren(h("span", {}, this.deps.label(scope)), this.backendPicker(scope));
    showUsage(this.usage, s.session, s.used);
    this.context.refresh();
    void this.checkInputs(this.deps.backend(scope));
  }

  /** The backend · model this scope's chat runs on: its own chat role, or "Same as …" (inherited). */
  private backendPicker(scope: Scope): HTMLSelectElement {
    const r = this.deps.roles;
    const wf = r.wf();
    const own = (scope === GLOBAL ? wf.llms : findBlock(wf, scope)?.llms)?.[CHAT_ROLE];
    const inherited = inheritedLlm(wf, scope, CHAT_ROLE, r.fallback()) ?? r.fallback();
    const label = backendLabel(r.options(), inherited);
    return backendSelect(r.options(), own, scope === GLOBAL ? `App default (${label})` : `Same as block (${label})`, (v) => {
      try {
        setLlmRoles(r.wf(), scope, { [CHAT_ROLE]: v ?? "" });
        r.commit();
      } catch (e) {
        this.flash((e as Error).message);
      }
      // The next message opens a session on it (ensureSession compares backends).
      this.show();
    }, "Chat backend and model");
  }

  /** Settings changed: backends may read images differently now (show() checks again). */
  forgetBackendInfo() {
    this.inputSupport.clear();
  }

  /** Start the selected scope's conversation over. */
  reset() {
    const scope = this.deps.scope();
    if (this.generating) this.deps.client.abort(this.generating);
    const s = this.state(scope);
    this.drop(s);
    for (const u of s.urls) URL.revokeObjectURL(u);
    this.chats.delete(scope);
    this.show();
  }

  /** Sessions are gone (extension restarted). */
  forgetSessions() {
    for (const s of this.chats.values()) {
      s.session = null;
      s.sent = null;
    }
  }

  private drop(s: ChatState) {
    if (s.session) this.deps.client.send({ kind: "destroy", sessionId: s.session.sessionId }, s.backend);
    s.session = null;
    s.sent = null;
  }

  private async ensureSession(s: ChatState, scope: Scope, onProgress: (f: number) => void): Promise<SessionInfo> {
    const backend = this.deps.backend(scope);
    if (s.session && (s.backend !== backend || this.toolsStale)) this.drop(s);
    if (s.session) return s.session;
    this.toolsStale = false;
    s.backend = backend;
    const tools = await this.tools(scope);
    const system = this.deps.systemPrompt(scope);
    s.session = await this.deps.client.request<SessionInfo>(
      {
        kind: "create",
        options: { initialPrompts: [{ role: "system", content: system }, ...s.transcript], ...(tools.length ? { tools } : {}) },
        monitor: true,
      },
      { onProgress },
      backend,
    ).promise;
    s.sent = { system, tools, backend, history: s.transcript.length, at: Date.now() };
    s.used = s.session.inputUsage;
    this.context.refresh();
    if (this.chats.get(this.deps.scope()) === s) showUsage(this.usage, s.session, s.used);
    return s.session;
  }

  private async submit() {
    if (this.generating) {
      this.deps.client.abort(this.generating);
      return;
    }
    if (this.composer.isBusy) return;
    const text = this.composer.input.value.trim();
    if (!text && !this.attachments.count) return;
    const scope = this.deps.scope();
    // PDFs go natively or as text depending on the backend: know which before composing.
    if (this.attachments.count) {
      this.composer.setBusy(true);
      await this.checkInputs(this.deps.backend(scope));
    }
    const { items, input } = this.attachments.take(text);
    this.composer.input.value = "";
    const s = this.state(scope);
    s.ask?.remove();
    s.ask = null;
    s.urls.push(...attachmentUrls(items));
    s.log.bubble("user",
      ...(items.length ? [attachmentStrip(items)] : []),
      ...(text ? [h("div", { class: "pg-text" }, text)] : []));
    this.composer.setBusy(true);
    const backend = this.deps.backend(scope);
    const promptForUpdates = this.deps.watchPageUpdates();
    const result = await streamReply({
      client: this.deps.client,
      backend,
      log: s.log,
      session: (onProgress) => this.ensureSession(s, scope, onProgress),
      resetSession: () => {
        s.session = null;
        s.sent = null;
      },
      input,
      runTool: (call, card) => this.runTool(call, card, backend, scope),
      onStart: (id) => (this.generating = id),
      onTrace: (t) => {
        s.lastTrace = t;
        this.context.refresh();
      },
      onUsage: (n) => {
        s.used = n;
        if (this.chats.get(this.deps.scope()) === s) showUsage(this.usage, s.session, n);
      },
    });
    if (!result.error) {
      // Later sessions get the words and inlined files; images, audio and native PDFs aren't carried over.
      s.transcript.push({ role: "user", content: input.content }, { role: "assistant", content: result.answer });
      if (result.inputUsage !== undefined) s.used = result.inputUsage;
      if (this.chats.get(this.deps.scope()) === s) showUsage(this.usage, s.session, s.used);
    }
    this.generating = null;
    this.composer.setBusy(false);
    if (!result.error) await promptForUpdates();
  }

  /** Every enabled tool: the workflow tools first, then active modules' tools, then the others. */
  private async tools(scope: Scope): Promise<ToolDecl[]> {
    const all = await listTools();
    const reg = declarations(all, { workflow: true, skills: this.deps.skillOffer(scope) });
    const mods = (await this.deps.moduleTools().catch(() => [])).map(({ module: _m, ...d }) => d);
    const modNames = new Set(mods.map((t) => t.name));
    const wfNames = new Set(all.filter((t) => t.group === "workflow").map((t) => t.name));
    const rest = reg.filter((t) => !modNames.has(t.name));
    return [...rest.filter((t) => wfNames.has(t.name)), ...mods, ...rest.filter((t) => !wfNames.has(t.name))];
  }

  private async runTool(call: ToolCallEvent, card: ToolCard, backend: string, scope: Scope) {
    const mod = await this.deps.runModuleTool(call.name, call.arguments);
    const out = mod
      ? { value: mod.value, text: typeof mod.value === "string" ? mod.value : (JSON.stringify(mod.value) ?? "null") }
      : await runToolWithValue(call.name, call.arguments, this.deps.toolOptions((rec) => card.ask(rec), scope));
    const limit = backend === "local" || backend.startsWith("local:") ? LOCAL_RESULT_LIMIT : RESULT_LIMIT;
    const text = out.text.length > limit ? `${out.text.slice(0, limit)}\n...[truncated, ${out.text.length} chars total]` : out.text;
    return { text, isError: false, value: out.value };
  }
}
