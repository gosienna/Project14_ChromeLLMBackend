// The canvas side panel's chat: one conversation per scope (the whole workflow, or one step),
// on that scope's backend, with the enabled tools including the workflow tools. Not saved.

import type { ChatMessage, PageResponse, SessionInfo } from "../../shared/protocol";
import { h } from "../dom";
import type { LlmClient } from "../llm-client";
import { renderMarkdown } from "../markdown";
import { hydrateImages } from "../remote-image";
import { declarations, listTools, type ToolRecord } from "../tools/registry";
import { runToolWithValue, type RunOptions } from "../tools/run";
import { GLOBAL, type Scope } from "./model";

interface ChatState {
  log: HTMLElement;
  session: SessionInfo | null;
  backend: string;
  transcript: ChatMessage[];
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
/**
 * The host fails a generation that goes silent (5 min at most), so a reply silent for longer
 * means the port itself died without telling this page: fail the request here instead of waiting.
 */
const SILENT_PORT_MS = 6 * 60_000;
/** After this long with no text, the pending reply shows how long it has waited. */
const SHOW_WAIT_MS = 10_000;

export class WorkflowChat {
  readonly element: HTMLElement;
  private chats = new Map<Scope, ChatState>();
  private logBox = h("div", { class: "wf-chat-logs" });
  private input = h("textarea", { rows: 3, placeholder: "Ask the model to build or change this scope…", "aria-label": "Message" });
  private sendBtn = h("button", { type: "submit", class: "primary" }, "Send");
  private heading = h("span", { class: "small muted" });
  private generating: string | null = null;
  private toolsStale = false;
  /** Tool calls running in this page; the model is legitimately silent meanwhile. */
  private toolsRunning = 0;

  constructor(private deps: ChatDeps) {
    const form = h("form", { class: "pg-composer", onsubmit: (e: Event) => {
      e.preventDefault();
      void this.submit();
    } }, this.input, h("div", { class: "row" }, this.heading, h("span", { class: "pg-spacer" }), h("button", { type: "button", onclick: () => this.reset() }, "New chat"), this.sendBtn));
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!this.generating) form.requestSubmit();
      }
    });
    // The page calls show() once the workflow is loaded.
    this.element = h("div", { class: "wf-chat" }, this.logBox, form);
  }

  /** The tool registry changed: sessions get the new tools on their next message. */
  markToolsStale() {
    this.toolsStale = true;
  }

  private state(scope = this.deps.scope()): ChatState {
    let s = this.chats.get(scope);
    if (!s) {
      s = { log: h("div", { class: "pg-log wf-log" }, h("p", { class: "pg-empty muted small" }, scope === GLOBAL
        ? "Chat about the whole workflow: plan steps, write global styles, datasets and helper scripts."
        : "Chat about this step: write its script, datasets and app. It can open tabs and use the browser tools.")), session: null, backend: "", transcript: [] };
      this.chats.set(scope, s);
    }
    return s;
  }

  /** Show the selected scope's conversation. */
  show() {
    const scope = this.deps.scope();
    this.logBox.replaceChildren(this.state(scope).log);
    this.heading.textContent = `${this.deps.label(scope)} · ${this.deps.backend(scope)}`;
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
    for (const s of this.chats.values()) s.session = null;
  }

  private drop(s: ChatState) {
    if (s.session) this.deps.client.send({ kind: "destroy", sessionId: s.session.sessionId }, s.backend);
    s.session = null;
  }

  private async ensureSession(s: ChatState, scope: Scope, onCreate: () => void, onProgress: (f: number) => void): Promise<SessionInfo> {
    const backend = this.deps.backend(scope);
    if (s.session && (s.backend !== backend || this.toolsStale)) this.drop(s);
    if (s.session) return s.session;
    this.toolsStale = false;
    s.backend = backend;
    const tools = declarations(await listTools(), { workflow: true });
    onCreate();
    s.session = await this.deps.client.request<SessionInfo>(
      {
        kind: "create",
        options: { initialPrompts: [{ role: "system", content: this.deps.systemPrompt(scope) }, ...s.transcript], ...(tools.length ? { tools } : {}) },
        monitor: true,
      },
      { onProgress },
      backend,
    ).promise;
    return s.session;
  }

  private bubble(s: ChatState, role: "user" | "assistant", ...children: Array<Node | string>) {
    s.log.querySelector(".pg-empty")?.remove();
    const el = h("div", { class: `pg-msg pg-${role}` }, ...children);
    s.log.append(el);
    s.log.scrollTop = s.log.scrollHeight;
    return el;
  }

  private async submit() {
    if (this.generating) {
      this.deps.client.abort(this.generating);
      return;
    }
    const text = this.input.value.trim();
    if (!text) return;
    this.input.value = "";
    const scope = this.deps.scope();
    const s = this.state(scope);
    this.bubble(s, "user", h("div", { class: "pg-text" }, text));
    const out = h("div", { class: "pg-text" });
    const reply = this.bubble(s, "assistant", out);
    reply.classList.add("pg-pending");
    this.setBusy(true);
    let answer = "";
    let frame = 0;
    let lastEvent = Date.now();
    let silent = false;
    // Which step a stuck reply is on, shown with the wait time.
    let phase = "Reading the tool list";
    const touch = () => (lastEvent = Date.now());
    const wait = h("div", { class: "small muted", hidden: true });
    reply.append(wait);
    const watchdog = setInterval(() => {
      const idle = Date.now() - lastEvent;
      wait.hidden = !!answer || this.toolsRunning > 0 || idle < SHOW_WAIT_MS;
      wait.textContent = `${phase}… ${Math.round(idle / 1000)} s`;
      if (this.generating && this.toolsRunning === 0 && idle > SILENT_PORT_MS) {
        silent = true;
        this.deps.client.reconnect();
      }
    }, 1000);
    const paint = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        this.showAnswer(out, answer);
        s.log.scrollTop = s.log.scrollHeight;
      });
    };
    try {
      const session = await this.ensureSession(s, scope, () => (phase = "Starting a session"), (f) => {
        touch();
        out.textContent = f < 1 ? `Loading model… ${Math.round(f * 100)}%` : "Loading model…";
      });
      out.textContent = "";
      touch();
      phase = "Waiting for the model";
      const { id, promise } = this.deps.client.request<number | undefined>(
        { kind: "prompt", sessionId: session.sessionId, stream: true, input: [{ role: "user", content: text }] },
        {
          onChunk: (t) => {
            touch();
            answer += t;
            paint();
          },
          onReasoning: touch,
          onToolCall: (call) => {
            touch();
            this.toolsRunning++;
            void this.handleToolCall(id, call, out, s.backend).finally(() => {
              this.toolsRunning--;
              touch();
            });
          },
        },
        s.backend,
      );
      this.generating = id;
      await promise;
      s.transcript.push({ role: "user", content: text }, { role: "assistant", content: answer });
    } catch (e) {
      const err = silent
        ? Object.assign(new Error(`No response for ${SILENT_PORT_MS / 60_000} minutes; the connection to the extension was probably lost. Send again or start a New chat.`), { name: "OperationError" })
        : (e as Error);
      reply.append(h("div", { class: err.name === "AbortError" ? "small muted" : "warn small" }, err.name === "AbortError" ? "Stopped" : `${err.name}: ${err.message}`));
      if (!answer) out.remove();
    } finally {
      clearInterval(watchdog);
      wait.remove();
      cancelAnimationFrame(frame);
      if (answer) this.showAnswer(out, answer);
      reply.classList.remove("pg-pending");
      this.generating = null;
      this.setBusy(false);
    }
  }

  private showAnswer(el: HTMLElement, text: string) {
    el.classList.add("pg-md");
    el.innerHTML = renderMarkdown(text);
    hydrateImages(el);
  }

  private setBusy(on: boolean) {
    this.sendBtn.textContent = on ? "Stop" : "Send";
    this.sendBtn.classList.toggle("primary", !on);
  }

  private async handleToolCall(target: string, call: Extract<PageResponse, { kind: "tool-call" }>, before: Element, backend: string) {
    const card = toolCard(call.name, call.arguments);
    before.before(card.el);
    let text: string;
    let isError = false;
    try {
      const out = await runToolWithValue(call.name, call.arguments, this.deps.toolOptions((rec) => card.ask(rec)));
      const limit = backend === "local" || backend.startsWith("local:") ? LOCAL_RESULT_LIMIT : RESULT_LIMIT;
      text = out.text.length > limit ? `${out.text.slice(0, limit)}\n...[truncated, ${out.text.length} chars total]` : out.text;
    } catch (e) {
      isError = true;
      text = (e as Error).message;
    }
    card.done(text, isError);
    if (this.deps.client.isPending(target)) this.deps.client.send({ kind: "tool-result", target, callId: call.callId, result: text, isError }, backend);
  }
}

/** A tool call in a reply: arguments, then the result; asks first when the tool requires it. */
export function toolCard(name: string, args: Record<string, unknown>) {
  const status = h("span", { class: "small muted" }, "running…");
  const result = h("pre", { class: "pg-tool-result", hidden: true });
  const actions = h("div", { class: "row", hidden: true });
  const el = h("details", { class: "pg-toolcall", open: true },
    h("summary", { class: "small" }, "Tool ", h("code", {}, name), " ", status),
    h("pre", { class: "pg-tool-args" }, JSON.stringify(args, null, 2)),
    actions,
    result);
  return {
    el,
    ask(rec: ToolRecord): Promise<boolean> {
      status.textContent = "waiting for you";
      el.open = true;
      return new Promise((resolve) => {
        const answer = (ok: boolean) => {
          actions.hidden = true;
          status.textContent = ok ? "running…" : "declined";
          resolve(ok);
        };
        actions.replaceChildren(
          h("span", { class: "small" }, `Run ${rec.name}?`),
          h("button", { type: "button", class: "primary", onclick: () => answer(true) }, "Run"),
          h("button", { type: "button", onclick: () => answer(false) }, "Deny"));
        actions.hidden = false;
      });
    },
    done(text: string, isError: boolean) {
      status.textContent = isError ? "failed" : "done";
      result.textContent = text;
      result.hidden = false;
      result.classList.toggle("warn-text", isError);
      el.open = false;
    },
  };
}
