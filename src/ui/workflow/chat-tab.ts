// The canvas's Chat tab: two ways to work on the app, with a switch. Model is the chat of chat.ts (the
// extension runs the loop and the workflow tools act on the canvas). Agent is a local agent CLI that
// runs its own loop (ui/agent/): it reads and edits the app's files, as in a workspace folder but in
// IndexedDB, and tries the app out in the sandbox, shown in the preview. Every agent turn can be
// undone. Each side keeps its own conversation; an app has one agent chat at a time.

import { AgentChat } from "../agent/agent-chat";
import { AppFs } from "../agent/app-fs";
import { AppSession } from "../agent/app-session";
import { APP_TOOLS } from "../agent/app-tools";
import { Preview } from "../agent/preview";
import { appGuide } from "../agent/prompt";
import { rememberTurn, TurnRecord, undoCount, undoLast } from "../agent/undo";
import type { BankModule } from "../../shared/modules";
import { h } from "../dom";
import type { LlmClient } from "../llm-client";
import { agentAppGuide } from "./block-api";
import { FrameLayer } from "./blocks";
import type { WorkflowChat } from "./chat";
import { GLOBAL, type Scope, type Workflow } from "./model";
import { Runtime } from "./runtime";
import { folders, getWorkflow, saveMerged } from "./store";
import type { RunBar } from "./run-bar";
import type { WorkflowSync } from "./sync";

export interface AgentSideDeps {
  watchPageUpdates(): () => Promise<void>;
  wf(): Workflow;
  scope(): Scope;
  sync(): WorkflowSync;
  commit(): void;
  client: LlmClient;
  fallbackBackend(): string;
  modules(): Promise<BankModule[]>;
  /** Titles of blocks running now: they keep their old code until they start again. */
  running(): string[];
  /** The agent asks something in the chat: say so when another tab is shown. */
  asking(): void;
}

type Mode = "model" | "agent";
const MODE_KEY = "workflow.chatMode";

/** This page's claim to be the app's only agent chat: a function that gives it back, or null when another page has it. */
function claim(id: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    void navigator.locks.request(`agent-chat:${id}`, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(null);
      return new Promise<void>((release) => resolve(release));
    });
  });
}

class AgentSide {
  readonly element = h("div", { class: "wf-agent" });
  private work: { chat: AgentChat; session: AppSession; preview: Preview; runtime: Runtime; release: () => void } | null = null;
  private opening = false;
  private closed = false;

  constructor(private deps: AgentSideDeps) {}

  /** The message box; none until the agent chat is open. */
  get input() {
    return this.work?.chat.composer.input;
  }

  /** Shown, or the app changed. */
  async open() {
    if (this.work) return this.work.preview.update();
    if (this.opening || this.closed) return;
    if (this.deps.wf().untrusted) return this.message("This app was imported, and its scripts aren't allowed yet. Review its code, then click Allow scripts above; then an agent can work on it.");
    this.opening = true;
    try {
      const release = await claim(this.deps.wf().id);
      if (!release) return this.message("Another page already has an agent chat for this app. Close it there first.", h("button", { type: "button", onclick: () => void this.open() }, "Try again"));
      if (this.closed) return release();
      try {
        await this.start(release);
      } catch (e) {
        release();
        throw e;
      }
    } catch (e) {
      this.message((e as Error).message, h("button", { type: "button", onclick: () => void this.open() }, "Try again"));
    } finally {
      this.opening = false;
    }
  }

  /** The page goes away, or the app was deleted. */
  close() {
    this.closed = true;
    const w = this.work;
    this.work = null;
    if (!w) return;
    w.chat.newChat();
    w.session.close();
    w.runtime.stop();
    w.release();
  }

  private message(text: string, ...more: Node[]) {
    this.element.replaceChildren(h("div", { class: "ag-idle" }, h("p", {}, text), ...more));
  }

  private async start(release: () => void) {
    const { deps } = this;
    const id = deps.wf().id;
    // Its own runtime: the agent's runs never touch the blocks on the canvas.
    const layer = new FrameLayer();
    const runtime: Runtime = new Runtime({
      get: () => deps.wf(),
      commit: () => deps.commit(),
      client: deps.client,
      fallbackBackend: () => deps.fallbackBackend(),
      modules: () => deps.modules(),
      // Always asked here, also for an app whose auto-run is on: that switch is not for agents.
      confirmTool: (rec, args) => ask(`The app wants to run the tool ${rec.name}.`, "Run", JSON.stringify(args, null, 2)),
    }, layer.element);
    const ask = (text: string, yes: string, detail?: string) => {
      deps.asking();
      return chat.ask(text, yes, detail);
    };

    const preview = new Preview(() => deps.wf());

    let promptForUpdates: (() => Promise<void>) | undefined;
    let turn: TurnRecord | null = null;
    const undoBtn = h("button", { type: "button", disabled: true, title: "Take back what the agent changed in its last turn. Your own edits stay.", onclick: () => void undo() }, "Undo last turn");
    const updateUndo = async () => (undoBtn.disabled = chat.busy || !(await undoCount(id)));
    async function undo() {
      if (chat.busy) return;
      undoBtn.disabled = true;
      try {
        await deps.sync().flush();
        const label = await undoLast(id);
        await deps.sync().pull();
        if (label !== null) {
          chat.notice(`Undid the agent's changes from: “${label.slice(0, 80)}”`);
          chat.tell(`The user undid the changes you made for their message ${JSON.stringify(label.slice(0, 200))}. Read files again before you change them.`);
        }
      } catch (e) {
        chat.notice(`Not undone: ${(e as Error).message}`);
      }
      await updateUndo();
    }

    const slugs = (await folders.get(id))?.slugs ?? {};
    const fs = new AppFs(id, { get: getWorkflow, saveMerged }, slugs, (before, after, applied) => {
      turn?.wrote(before, after);
      if (applied.switchedOff.length) chat.notice(`Switched off on websites, because the agent changed the code: ${applied.switchedOff.join(", ")}. Turn it on again in My apps when you have checked it.`);
    });
    const session = new AppSession({
      fs,
      runtime,
      get: () => deps.wf(),
      modules: () => deps.modules(),
      sync: async () => {
        await deps.sync().flush();
        await deps.sync().pull();
      },
      mount: preview.agentMount,
      viewMount: preview.viewMount,
      viewChanged: () => preview.update(),
      ask: (text, yes) => ask(text, yes),
      showing: (title) => preview.agentRuns(title),
    });
    preview.session = session;
    preview.update();
    // The app's name and description as the chat starts: the agent may change them without a new session.
    let guide: string | null = null;
    const chat: AgentChat = new AgentChat({
      key: "workflow.agent",
      placeholder: "What should the agent build or change?",
      empty: "Describe what to build or change. The agent works on the whole app: it edits the files directly and tries the app in the preview; Undo last turn takes a turn back. AI model calls the app makes while it is tried out are real.",
      tools: async () => APP_TOOLS,
      guide: async () => ({ guide: (guide ??= appGuide({ name: deps.wf().name, description: deps.wf().description }, agentAppGuide())) }),
      about: () => {
        const block = deps.scope() === GLOBAL ? undefined : deps.wf().blocks.find((b) => b.id === deps.scope());
        return block ? `[On the canvas the user has the block ${JSON.stringify(block.title)} selected; "this block" means that one.]` : "";
      },
      turnStarts: (text) => {
        promptForUpdates = deps.watchPageUpdates();
        turn = new TurnRecord(text);
        session.newTurn();
        undoBtn.disabled = true;
      },
      turnEnds: async () => {
        const t = turn?.result;
        turn = null;
        session.endTurn();
        if (t) {
          await rememberTurn(id, t).catch((e: Error) => chat.notice(`This turn can't be undone: ${e.message}`));
          const running = deps.running();
          if (running.length) chat.notice(`Still running with the code from before: ${running.join(", ")}. Stop and run again to use the new code.`);
        }
        await updateUndo();
        if (t) await promptForUpdates?.();
        promptForUpdates = undefined;
      },
      runTool: async (name, args, card) => {
        // A block imported during the chat locks the app again.
        if (deps.wf().untrusted) return { text: "The app has imported code the user hasn't allowed yet: they have to click Allow scripts at the top of this chat first.", isError: true };
        let shown = "";
        const out = await session.tool(name, args, (text) => (shown = text));
        if (shown) card.start(name, {}), card.el.querySelector(".pg-tool-args")!.replaceWith(h("pre", { class: "pg-tool-args ag-diff" }, shown));
        return out;
      },
      buttons: [undoBtn],
    });
    await chat.start();
    await updateUndo();
    if (this.closed) {
      session.close();
      return release();
    }
    this.work = { chat, session, preview, runtime, release };
    this.element.replaceChildren(chat.head, chat.context, chat.log.element, preview.element, chat.composer.element, layer.element);
  }
}

export class ChatTab {
  readonly element: HTMLElement;
  private agent: AgentSide;
  private top = h("div", { class: "row wf-chat-top" });
  private mode: Mode = "model";
  private buttons = (["model", "agent"] as const).map((m) =>
    h("button", { type: "button", class: "pg-raw-tab", "data-mode": m, title: m === "model" ? "A model answers; the extension runs its tool calls on the canvas" : "An agent program on this computer works on the app's files by itself", onclick: () => this.setMode(m) }, m === "model" ? "Model" : "Agent"));

  constructor(private model: WorkflowChat, deps: AgentSideDeps) {
    this.agent = new AgentSide(deps);
    this.element = h("div", { class: "wf-chat-tab" },
      this.top,
      model.element, this.agent.element);
    this.top.append(h("div", { class: "pg-raw-tabs", role: "group", "aria-label": "Chat with" }, ...this.buttons));
    addEventListener("pagehide", () => this.agent.close());
    this.mark();
  }

  /** The run buttons, errors and logs, for both sides. */
  attachRun(run: RunBar) {
    this.top.append(h("span", { class: "pg-spacer" }), run.buttons);
    this.top.after(run.element);
  }

  /** Add to the message being written on the side shown. */
  insert(text: string) {
    const box = this.mode === "agent" ? this.agent.input : this.model.input;
    if (!box) return;
    box.value = [box.value.trimEnd(), text].filter(Boolean).join("\n\n");
    box.focus();
    box.scrollTop = box.scrollHeight;
  }

  /** The app is loaded: the side used last. */
  start() {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(MODE_KEY);
    } catch {
      /* storage unavailable */
    }
    this.setMode(saved === "agent" ? "agent" : "model");
  }

  /** The app or the selection changed. */
  show() {
    this.model.show();
    if (this.mode === "agent") void this.agent.open();
  }

  /** Let go of the app's agent chat, so another page can have it. */
  close() {
    this.agent.close();
  }

  private setMode(mode: Mode) {
    this.mode = mode;
    try {
      localStorage.setItem(MODE_KEY, mode);
    } catch {
      /* storage unavailable */
    }
    this.mark();
    if (mode === "agent") void this.agent.open();
  }

  /** The other side stays laid out, unseen: an agent may be trying the app in its preview. */
  private mark() {
    this.model.element.classList.toggle("wf-offstage", this.mode !== "model");
    this.agent.element.classList.toggle("wf-offstage", this.mode !== "agent");
    for (const b of this.buttons) {
      b.classList.toggle("active", b.dataset.mode === this.mode);
      b.setAttribute("aria-pressed", String(b.dataset.mode === this.mode));
    }
  }
}
