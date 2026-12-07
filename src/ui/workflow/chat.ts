// The canvas side panel's chat: one conversation per scope (the whole workflow, or one step),
// on that scope's backend, with the enabled tools including the workflow tools. Not saved.

import type { ChatMessage, SessionInfo } from "../../shared/protocol";
import { Composer } from "../chat/composer";
import { ChatLog } from "../chat/log";
import { streamReply, type ToolCallEvent } from "../chat/reply";
import type { ToolCard } from "../chat/tool-card";
import { showUsage } from "../chat/usage";
import { h } from "../dom";
import type { LlmClient } from "../llm-client";
import type { TraceEntry } from "../playground/raw";
import { declarations, listTools } from "../tools/registry";
import { runToolWithValue, type RunOptions } from "../tools/run";
import { ChatContext, type SentContext } from "./context";
import { GLOBAL, type Scope } from "./model";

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
}

export interface ChatDeps {
  client: LlmClient;
  scope(): Scope;
  label(scope: Scope): string;
  backend(scope: Scope): string;
  systemPrompt(scope: Scope): string;
  toolOptions(confirm: RunOptions["confirm"]): RunOptions;
}

const RESULT_LIMIT = 8000;
const LOCAL_RESULT_LIMIT = 3000;

export class WorkflowChat {
  readonly element: HTMLElement;
  private chats = new Map<Scope, ChatState>();
  private logBox = h("div", { class: "wf-chat-logs" });
  private heading = h("span", { class: "small muted" });
  private usage = h("span", { class: "small muted" });
  private composer: Composer;
  private generating: string | null = null;
  private toolsStale = false;
  private context: ChatContext;

  constructor(private deps: ChatDeps) {
    this.context = new ChatContext(() => {
      const scope = this.deps.scope();
      const s = this.state(scope);
      return {
        label: this.deps.label(scope),
        backend: this.deps.backend(scope),
        sent: s.session ? s.sent : null,
        lastTrace: s.lastTrace,
        current: async () => ({ system: this.deps.systemPrompt(scope), tools: declarations(await listTools(), { workflow: true }) }),
        renew: () => this.drop(s),
      };
    });
    this.composer = new Composer({
      placeholder: "Ask the model to build or change this scope…",
      onSubmit: () => void this.submit(),
      above: [this.context.panel],
      left: [this.heading, this.context.toggle],
      right: [this.usage, h("button", { type: "button", onclick: () => this.reset() }, "New chat")],
    });
    // The page calls show() once the workflow is loaded.
    this.element = h("div", { class: "wf-chat" }, this.logBox, this.composer.element);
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
        ? "Chat about the whole workflow: plan steps, write global styles, datasets and helper scripts."
        : "Chat about this step: write its script, datasets and app. It can open tabs and use the browser tools.", "wf-log");
      s = { log, session: null, backend: "", transcript: [], sent: null, lastTrace: null };
      this.chats.set(scope, s);
    }
    return s;
  }

  /** Show the selected scope's conversation. */
  show() {
    const scope = this.deps.scope();
    const s = this.state(scope);
    this.logBox.replaceChildren(s.log.element);
    this.heading.textContent = `${this.deps.label(scope)} · ${this.deps.backend(scope)}`;
    showUsage(this.usage, s.session, s.used);
    this.context.refresh();
  }

  /** Start the selected scope's conversation over. */
  reset() {
    const scope = this.deps.scope();
    if (this.generating) this.deps.client.abort(this.generating);
    this.drop(this.state(scope));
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
    const tools = declarations(await listTools(), { workflow: true });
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
    if (!text) return;
    this.composer.input.value = "";
    const scope = this.deps.scope();
    const s = this.state(scope);
    s.log.bubble("user", h("div", { class: "pg-text" }, text));
    this.composer.setBusy(true);
    const backend = this.deps.backend(scope);
    const result = await streamReply({
      client: this.deps.client,
      backend,
      log: s.log,
      session: (onProgress) => this.ensureSession(s, scope, onProgress),
      input: { role: "user", content: text },
      runTool: (call, card) => this.runTool(call, card, backend),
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
      s.transcript.push({ role: "user", content: text }, { role: "assistant", content: result.answer });
      if (result.inputUsage !== undefined) s.used = result.inputUsage;
      if (this.chats.get(this.deps.scope()) === s) showUsage(this.usage, s.session, s.used);
    }
    this.generating = null;
    this.composer.setBusy(false);
  }

  private async runTool(call: ToolCallEvent, card: ToolCard, backend: string) {
    const out = await runToolWithValue(call.name, call.arguments, this.deps.toolOptions((rec) => card.ask(rec)));
    const limit = backend === "local" || backend.startsWith("local:") ? LOCAL_RESULT_LIMIT : RESULT_LIMIT;
    const text = out.text.length > limit ? `${out.text.slice(0, limit)}\n...[truncated, ${out.text.length} chars total]` : out.text;
    return { text, isError: false, value: out.value };
  }
}
