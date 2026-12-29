// A chat with a local agent (Antigravity, Codex, Claude Code, Grok CLI), shared by the Agent sides of Chat and
// of an app's chat in Build. The agent runs its own loop; the page that owns the chat says which tools it has and
// runs them. When the tools, the prompt or the model change, or the agent ended, the next message
// opens a new session that starts with a transcript.

import { AGENT_STATUS_KEY, CHAT_AGENTS, getAgentFacts, type AgentModel } from "../../shared/agents";
import type { AgentTool } from "../../shared/agent-protocol";
import { chatAgentStatus, statusText, type BackendFacts } from "../../shared/backend-status";
import { getSettings } from "../../shared/settings";
import { setupControls } from "../backend-setup";
import { Attachments, attachmentStrip, attachmentUrls } from "../chat/attachments";
import { Composer } from "../chat/composer";
import { ChatLog } from "../chat/log";
import { showAnswer, type ToolOutcome } from "../chat/reply";
import { toolCard, type ToolCard } from "../chat/tool-card";
import { h } from "../dom";
import { AgentChatLink } from "./client";
import { agentPrompt } from "./prompt";
import { transcriptText, type Turn } from "./transcript";

export interface AgentChatHost {
  /** For remembering the agent and model picked. */
  key: string;
  placeholder: string;
  /** Shown while the chat is empty. */
  empty: string;
  tools(): Promise<AgentTool[]>;
  /** What the chat is for (prompt.ts), and the user's own instructions. */
  guide(): Promise<{ guide: string; extra?: string }>;
  /** What the user is looking at, told with each message. */
  about?(): string;
  runTool(name: string, args: Record<string, unknown>, card: ToolCard): Promise<ToolOutcome>;
  turnStarts?(text: string): void;
  /** Also after a failed or stopped turn. */
  turnEnds?(): void | Promise<void>;
  /** More buttons beside New chat. */
  buttons?: Node[];
}

const stored = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
};

export class AgentChat {
  readonly log: ChatLog;
  readonly composer: Composer;
  /** Agent and model pickers, with the setup when the agent can't run yet. */
  readonly head: HTMLElement;
  /** What the agent is told: its prompt and tools. */
  readonly context = h("details", { class: "ag-context" }, h("summary", { class: "small muted" }, "What the agent is told"));

  private agentSel = h("select", { "aria-label": "Agent", onchange: () => this.pick() });
  private modelSel = h("select", { "aria-label": "Agent model", onchange: () => store(`${this.host.key}.model.${this.agent}`, this.modelSel.value) });
  private status = h("span", { class: "small muted" });
  private setup = h("div", { class: "pg-setup warn", hidden: true });
  private note = h("span", { class: "small pg-note", role: "status" });
  private attachments = new Attachments((m) => this.flash(m));

  private link: AgentChatLink | null = null;
  /** What the open session was started with. */
  private opened = "";
  private turns: Turn[] = [];
  private urls: string[] = [];
  private stopTurn: (() => void) | null = null;
  private blocked: string | null = null;
  /** Questions waiting for the user in this turn: they are declined when it ends. */
  private asks = new Set<() => void>();

  constructor(private host: AgentChatHost) {
    this.log = new ChatLog(host.empty);
    this.composer = new Composer({
      placeholder: host.placeholder,
      onSubmit: () => void this.submit(),
      above: [this.attachments.tray],
      left: [this.note],
      right: [...(host.buttons ?? []), h("button", { type: "button", onclick: () => this.newChat() }, "New chat")],
      more: this.attachments.controls,
    });
    this.head = h("div", { class: "stack ag-head" }, h("div", { class: "row" }, this.agentSel, this.modelSel, this.status), this.setup);
    this.attachments.setAccepts(["text", "image"]);
    this.attachments.bind(this.composer.input, document, () => this.composer.element.offsetParent !== null && getComputedStyle(this.composer.element).visibility !== "hidden");
    this.agentSel.append(...CHAT_AGENTS.map((a) => h("option", { value: a.id }, a.name)));
    this.context.addEventListener("toggle", () => this.context.open && void this.showContext());
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && (AGENT_STATUS_KEY in changes || "settings" in changes)) void this.refresh();
    });
    addEventListener("pagehide", () => this.link?.close());
  }

  get agent() {
    return this.agentSel.value;
  }

  get busy() {
    return !!this.stopTurn;
  }

  async start() {
    const facts = await getAgentFacts((await getSettings()).agents.enabled);
    const saved = stored(`${this.host.key}.agent`);
    // The one used last, else one that can run now.
    const ready = CHAT_AGENTS.find((a) => facts.status?.agents.some((i) => i.id === a.id && i.state === "ready"));
    this.agentSel.value = CHAT_AGENTS.some((a) => a.id === saved) ? saved! : (ready ?? CHAT_AGENTS[0]).id;
    await this.refresh();
  }

  private flash(text: string) {
    this.note.textContent = text;
    setTimeout(() => this.note.textContent === text && (this.note.textContent = ""), 5000);
  }

  private pick() {
    store(`${this.host.key}.agent`, this.agent);
    void this.refresh();
  }

  /** The agent's models, and whether it can run; if not, how to set it up. */
  async refresh() {
    const { agent } = this;
    const settings = await getSettings();
    const agents = await getAgentFacts(settings.agents.enabled);
    if (agent !== this.agent) return;
    const info = agents.status?.agents.find((a) => a.id === agent);
    this.showModels(info?.models ?? []);
    const st = chatAgentStatus(agent, agents);
    const name = this.agentSel.selectedOptions[0].textContent!;
    this.status.textContent = st === "ok" ? `${info?.version ? `Version ${info.version} · ` : ""}uses only this extension's tools` : "";
    this.blocked = st === "ok" ? null : `${name} isn't set up yet`;
    this.setup.hidden = st === "ok";
    if (st !== "ok") {
      const facts: BackendFacts = { settings, keystore: { locked: false, unlocked: false, providers: [] }, permitted: [], modelLists: {}, localIds: [], agents };
      const note = h("span", { class: "small pg-note", role: "status" });
      const old = agents.on && agents.status?.helper && !info;
      this.setup.replaceChildren(
        h("p", { class: "small" }, h("strong", {}, name), `: ${old ? "the helper on this computer doesn't know it yet: update the helper" : statusText(agent, st, facts).replace(/\.$/, "")}. `),
        h("div", { class: "row" }, ...setupControls(agent, st, settings, note, () => this.refresh()), note));
    }
    this.composer.setBlocked(this.blocked);
  }

  private showModels(models: AgentModel[]) {
    const saved = stored(`${this.host.key}.model.${this.agent}`) ?? "";
    this.modelSel.replaceChildren(
      h("option", { value: "" }, models[0] ? `Default (${models[0].name})` : "Default model"),
      ...models.map((m) => h("option", { value: m.id }, m.name)));
    this.modelSel.value = models.some((m) => m.id === saved) ? saved : "";
  }

  private async told() {
    const [tools, { guide, extra }] = await Promise.all([this.host.tools(), this.host.guide()]);
    return { tools, system: agentPrompt({ agent: this.agent, tools, guide, extra }) };
  }

  private async showContext() {
    const { tools, system } = await this.told();
    this.context.querySelector(".ag-told")?.remove();
    this.context.append(h("div", { class: "ag-told stack" },
      h("p", { class: "small muted" }, `Sent to ${this.agentSel.selectedOptions[0].textContent} with your next message. Its tools (${tools.length}): ${tools.map((t) => t.name).join(", ") || "none"}. Its own file, shell and web tools are off.`),
      h("pre", { class: "pg-prompt" }, system)));
  }

  newChat() {
    this.stopTurn?.();
    this.link?.close();
    this.link = null;
    this.turns = [];
    for (const u of this.urls) URL.revokeObjectURL(u);
    this.urls = [];
    this.log.clear();
  }

  /** A note between messages. */
  notice(text: string) {
    this.log.notice(text);
  }

  /** The user did something the agent should know about; it is told with the next message. */
  tell(text: string) {
    this.turns.push({ role: "note", text });
    this.pendingNotes.push(text);
  }
  private pendingNotes: string[] = [];

  /** A question in the chat. No answer by the end of the turn means no. */
  ask(text: string, yes: string, detail?: string): Promise<boolean> {
    return this.untilTurnEnds((resolve) => {
      const buttons = h("div", { class: "row" },
        h("button", { type: "button", class: "primary", onclick: () => settle(true) }, yes),
        h("button", { type: "button", onclick: () => settle(false) }, "Deny"));
      const card = h("div", { class: "pg-ask", role: "group", "aria-label": "Question" },
        h("p", {}, text), ...(detail ? [h("pre", { class: "pg-tool-args" }, detail)] : []), buttons);
      const settle = (ok: boolean) => {
        buttons.replaceWith(h("p", { class: "small muted" }, ok ? "Allowed." : "Denied."));
        resolve(ok);
      };
      this.log.card(card);
      return () => settle(false);
    });
  }

  private untilTurnEnds(start: (resolve: (ok: boolean) => void) => () => void): Promise<boolean> {
    return new Promise((resolve) => {
      let cancel: () => void = () => {};
      const done = (ok: boolean) => {
        this.asks.delete(cancel);
        resolve(ok);
      };
      cancel = start(done);
      this.asks.add(cancel);
    });
  }

  /** The open session, or a new one when what it was started with has changed. */
  private async session(phase: (p: string) => void): Promise<{ link: AgentChatLink; fresh: boolean }> {
    const { tools, system } = await this.told();
    const model = this.modelSel.value;
    const want = JSON.stringify([this.agent, model, system, tools]);
    if (this.link && this.link.ended === null && this.opened === want) return { link: this.link, fresh: false };
    this.link?.close();
    const link = (this.link = new AgentChatLink());
    this.opened = want;
    phase(`Starting ${this.agentSel.selectedOptions[0].textContent}`);
    const { models } = await link.open({ agent: this.agent, ...(model ? { model } : {}), system, tools });
    if (!this.modelSel.options[1] && models.length) this.showModels(models);
    return { link, fresh: true };
  }

  private async submit() {
    if (this.stopTurn) return this.stopTurn();
    if (this.blocked) return this.flash(`${this.blocked}: set it up above.`);
    const text = this.composer.input.value.trim();
    if (!text && !this.attachments.count) return;
    const { items, input } = this.attachments.take(text);
    this.composer.input.value = "";
    this.urls.push(...attachmentUrls(items));
    this.log.bubble("user", ...(items.length ? [attachmentStrip(items)] : []), ...(text ? [h("div", { class: "pg-text" }, text)] : []));

    let stopped = false;
    let stopRun: (() => void) | null = null;
    this.stopTurn = () => {
      stopped = true;
      // While the agent still starts there is no turn to stop: end the session.
      if (stopRun) stopRun();
      else this.link?.close();
    };
    this.composer.setBusy(true);
    this.agentSel.disabled = this.modelSel.disabled = true;
    this.host.turnStarts?.(text);
    const view = new ReplyView(this.log);
    const said: Turn = { role: "agent", text: "", calls: [] };
    try {
      const { link, fresh } = await this.session((p) => view.phase(p));
      if (stopped) throw Object.assign(new Error("Stopped"), { name: "AbortError" });
      view.phase("Waiting for the agent");
      const before = fresh ? transcriptText(this.turns) : this.pendingNotes.join("\n");
      this.pendingNotes = [];
      const turn = link.prompt([before, this.host.about?.(), input.content].filter(Boolean).join("\n\n"), input.images ?? [], {
        text: (t) => {
          said.text += t;
          view.text(t);
        },
        thought: (t) => view.thought(t),
        tool: async (name, args) => {
          if (stopped) return { text: "The user stopped this turn.", isError: true };
          const card = view.tool(name, args);
          // The card's own question is declined when the turn ends.
          const ask = card.ask;
          card.ask = (rec) => this.untilTurnEnds((resolve) => {
            void ask.call(card, rec).then(resolve);
            return () => (card.done("Stopped before you answered", true), resolve(false));
          });
          const out = await this.host.runTool(name, args, card).catch((e: Error): ToolOutcome => ({ text: e.message, isError: true }));
          card.done(out.text, out.isError, out.value);
          view.toolDone();
          said.calls!.push({ name, args, text: out.text, isError: out.isError });
          return { text: out.text, isError: out.isError };
        },
      });
      stopRun = turn.stop;
      await turn.done;
    } catch (e) {
      const err = e as Error;
      view.error(stopped || err.name === "AbortError" ? null : err.message);
      if (stopped) said.text += "\n[stopped by the user]";
    } finally {
      this.turns.push({ role: "user", text: input.content }, said);
      this.stopTurn = null;
      for (const cancel of [...this.asks]) cancel();
      view.end();
      this.composer.setBusy(false);
      this.agentSel.disabled = this.modelSel.disabled = false;
      await this.host.turnEnds?.();
    }
  }
}

/** One turn of the agent in the log: thinking, text and tool calls in the order they come. */
class ReplyView {
  private label = h("span", {});
  private row = h("div", { class: "pg-status small muted", role: "status" }, h("span", { class: "pg-dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")), this.label);
  private bubble: HTMLElement;
  private block: { el: HTMLElement; source: string } | null = null;
  private thinking: { box: HTMLDetailsElement; el: HTMLElement } | null = null;
  private frame = 0;
  private running = 0;
  private now = "Starting";
  private since = Date.now();
  private timer = setInterval(() => this.show(), 1000);

  constructor(log: ChatLog) {
    this.bubble = log.bubble("assistant", this.row);
    this.bubble.classList.add("pg-pending");
    this.show();
  }

  private show() {
    const s = Math.round((Date.now() - this.since) / 1000);
    this.label.textContent = `${this.now}…${s >= 10 ? ` ${s} s` : ""}`;
  }

  phase(p: string) {
    this.now = p;
    this.since = Date.now();
    this.show();
  }

  private paint = () => {
    this.frame = 0;
    if (this.block) showAnswer(this.block.el, this.block.source);
  };

  private endBlocks() {
    if (this.block) {
      cancelAnimationFrame(this.frame);
      this.paint();
      this.block.el.classList.remove("pg-live");
      this.block = null;
    }
    if (this.thinking) {
      this.thinking.box.open = false;
      this.thinking.box.querySelector("summary")!.textContent = "Thought";
      this.thinking = null;
    }
  }

  text(t: string) {
    if (!this.block) {
      this.endBlocks();
      this.block = { el: h("div", { class: "pg-text pg-live" }), source: "" };
      this.row.before(this.block.el);
    }
    this.block.source += t;
    this.frame ||= requestAnimationFrame(this.paint);
    if (this.now !== "Writing") this.phase("Writing");
  }

  thought(t: string) {
    if (!this.thinking) {
      this.endBlocks();
      const el = h("div", { class: "pg-text small muted" });
      this.thinking = { box: h("details", { class: "pg-thinking", open: true }, h("summary", { class: "small muted" }, "Thinking…"), el), el };
      this.row.before(this.thinking.box);
    }
    this.thinking.el.textContent += t;
    this.thinking.el.scrollTop = this.thinking.el.scrollHeight;
    if (this.now !== "Thinking") this.phase("Thinking");
  }

  tool(name: string, args: Record<string, unknown>): ToolCard {
    this.endBlocks();
    const card = toolCard(name, args);
    this.row.before(card.el);
    this.running++;
    this.phase(`Running ${name}`);
    return card;
  }

  toolDone() {
    if (!--this.running) this.phase("Waiting for the agent");
  }

  /** null: the user stopped it. */
  error(message: string | null) {
    this.endBlocks();
    this.row.before(message === null ? h("div", { class: "small muted" }, "Stopped") : h("div", { class: "warn small" }, message));
  }

  end() {
    this.endBlocks();
    clearInterval(this.timer);
    this.row.remove();
    this.bubble.classList.remove("pg-pending");
  }
}
