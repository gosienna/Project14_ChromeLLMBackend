// The canvas chat's Context panel: what the model of the selected scope sees. The system prompt
// and tools the session was created with (or would be, before the first message), whether the
// workflow has moved on since, and the exact request of the last generation round, including the
// prompt a local engine rendered with its tool instructions. Read-only.

import type { ToolDecl } from "../../shared/protocol";
import { h } from "../dom";
import { mountJsonTree } from "../json-tree";
import type { TraceEntry } from "../playground/raw";

/** What a session was created with. */
export interface SentContext {
  system: string;
  tools: ToolDecl[];
  backend: string;
  /** Earlier turns replayed into the session. */
  history: number;
  at: number;
}

export interface ContextSource {
  label: string;
  /** The backend the next message uses. */
  backend: string;
  /** Set while a session is open. */
  sent: SentContext | null;
  lastTrace: TraceEntry | null;
  /** The system prompt and tools a session created now would get. */
  current(): Promise<{ system: string; tools: ToolDecl[] }>;
  /** Close the session so the next message starts one with the current context. */
  renew(): void;
}

const tokens = (text: string) => `${text.length.toLocaleString()} chars, ~${Math.ceil(text.length / 4).toLocaleString()} tokens`;
const sameTools = (a: ToolDecl[], b: ToolDecl[]) => JSON.stringify(a) === JSON.stringify(b);

export class ChatContext {
  readonly toggle: HTMLButtonElement;
  readonly panel: HTMLElement;
  private status = h("div", { class: "small wf-ctx-status", role: "status" });
  private systemSummary = h("summary", { class: "small" });
  private systemBody = h("div", { class: "wf-ctx-body" });
  private toolsSummary = h("summary", { class: "small" });
  private toolsBody = h("div", { class: "wf-ctx-body" });
  private traceSummary = h("summary", { class: "small" });
  private traceBody = h("div", { class: "wf-ctx-body" });
  private timer: ReturnType<typeof setTimeout> | undefined;
  private rendering = 0;

  constructor(private source: () => ContextSource) {
    this.panel = h("div", { class: "pg-raw wf-ctx", hidden: true },
      this.status,
      h("details", { class: "wf-ctx-section" }, this.systemSummary, this.systemBody),
      h("details", { class: "wf-ctx-section" }, this.toolsSummary, this.toolsBody),
      h("details", { class: "wf-ctx-section" }, this.traceSummary, this.traceBody));
    this.toggle = h("button", { type: "button", class: "small", "aria-expanded": "false", title: "The system prompt, tools and last request the model sees", onclick: () => {
      this.panel.hidden = !this.panel.hidden;
      this.toggle.setAttribute("aria-expanded", String(!this.panel.hidden));
      this.toggle.textContent = this.panel.hidden ? "Context" : "Hide context";
      void this.render();
    } }, "Context");
  }

  /** Re-render soon, if open (the workflow changes often while the chat edits it). */
  refresh() {
    if (this.panel.hidden) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.render(), 200);
  }

  private async render() {
    if (this.panel.hidden) return;
    const run = ++this.rendering;
    const src = this.source();
    const current = await src.current();
    if (run !== this.rendering) return;
    const sent = src.sent;
    const shown = sent ?? { ...current, backend: src.backend };
    const promptStale = !!sent && sent.system !== current.system;
    const toolsStale = !!sent && !sameTools(sent.tools, current.tools);
    const backendStale = !!sent && sent.backend !== src.backend;

    // Status: whether the model sees what the workflow is now.
    const head = `${src.label} · ${shown.backend}`;
    if (!sent) {
      this.status.replaceChildren(h("strong", {}, head), " — no session yet; showing what the next message sends.");
    } else {
      const lines: Array<Node | string> = [h("strong", {}, head), ` — session started ${new Date(sent.at).toLocaleTimeString()}${sent.history ? `, with ${sent.history} earlier messages replayed` : ""}.`];
      if (backendStale || toolsStale) {
        lines.push(h("div", { class: "muted" }, `${backendStale ? `The backend is now ${src.backend}` : "The enabled tools changed"}; the next message starts a new session with the current context.`));
      } else if (promptStale) {
        lines.push(h("div", { class: "warn-text" }, "The workflow changed since this session started; the model still sees the older summary below. ",
          h("button", { type: "button", class: "small", onclick: () => {
            src.renew();
            void this.render();
          } }, "Refresh context")));
      }
      this.status.replaceChildren(...lines);
    }

    // System prompt as sent, and the current one when it differs.
    this.systemSummary.textContent = `System prompt (${tokens(shown.system)})${promptStale ? " · outdated" : ""}`;
    this.systemBody.replaceChildren(
      h("pre", { class: "pg-prompt" }, shown.system),
      ...(promptStale ? [h("details", {}, h("summary", { class: "small muted" }, `Current prompt, for the next session (${tokens(current.system)})`), h("pre", { class: "pg-prompt" }, current.system))] : []),
    );

    // Tool declarations as sent.
    this.toolsSummary.textContent = `Tools (${shown.tools.length})${toolsStale ? " · changed" : ""}`;
    this.toolsBody.replaceChildren(
      shown.tools.length
        ? h("ul", { class: "wf-ctx-tools" }, ...shown.tools.map((t) => {
          const schema = h("div", { class: "pg-tree" });
          const desc = h("div", { class: "small muted wf-ctx-desc" }, t.description);
          return h("li", {},
            h("details", { ontoggle: (e: Event) => {
              if ((e.currentTarget as HTMLDetailsElement).open && !schema.childElementCount) mountJsonTree(schema, t.inputSchema, { expandDepth: 1 });
            } }, h("summary", { class: "small", title: t.description }, h("code", {}, t.name), " ", h("span", { class: "muted wf-ctx-line" }, t.description)), desc, schema));
        }))
        : h("p", { class: "small muted" }, "No tools enabled."),
      h("p", { class: "small muted" }, "Cloud providers get these as tool definitions; local models get them written into the prompt (see the last request)."),
    );

    // The exact request of the last round.
    const t = src.lastTrace;
    this.traceSummary.textContent = t ? `Last request (${t.trace.engine}${t.round ? `, round ${t.round + 1}` : ""})` : "Last request";
    if (!t) {
      this.traceBody.replaceChildren(h("p", { class: "small muted" }, "Appears after the first reply. Each reply's Raw button shows every round."));
    } else {
      const request = h("div", { class: "pg-tree" });
      mountJsonTree(request, t.trace.request, { expandDepth: 2 });
      this.traceBody.replaceChildren(
        ...(t.trace.prompt ? [h("h4", { class: "small muted" }, "Rendered prompt"), h("pre", { class: "pg-prompt" }, t.trace.prompt)] : []),
        h("h4", { class: "small muted" }, "Request"),
        request,
      );
    }
  }
}
