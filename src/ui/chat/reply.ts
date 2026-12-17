// One assistant turn, streamed into a bubble in the order the model produces it: reasoning (open
// while it streams), answer text, tool calls while the model writes them (`tool-input` events) and
// their results. A status row under the reply says what is happening until it finishes, with the
// tool-round countdown; at the tool-round limit a card asks whether to continue.

import type { ChatMessage, ImageInput, PageResponse, SessionInfo } from "../../shared/protocol";
import { MAX_TOOL_ROUNDS } from "../../shared/protocol";
import { h } from "../dom";
import type { LlmClient } from "../llm-client";
import { renderMarkdown } from "../markdown";
import { hydrateImages } from "../remote-image";
import { replyRaw, type TraceEntry } from "../playground/raw";
import type { ChatLog } from "./log";
import { toolCard, type ToolCard } from "./tool-card";

export type ToolCallEvent = Extract<PageResponse, { kind: "tool-call" }>;

export interface ToolOutcome {
  text: string;
  isError: boolean;
  value?: unknown;
  /** Images the tool returned (get_page_image); sent to the model with the result. */
  images?: ImageInput[];
}

export interface ReplyOptions {
  client: LlmClient;
  backend: string;
  log: ChatLog;
  /** The session to prompt (creating it if needed); reports model download progress. */
  session(onProgress: (fraction: number) => void): Promise<SessionInfo>;
  /**
   * Forget the session, so session() makes a new one from the conversation so far. Called when
   * the host no longer has it (evicted, or lost with the host); the turn is then sent once more.
   */
  resetSession?(): void;
  /** The user turn to send. */
  input: ChatMessage;
  /** Run a tool the model called; `card.ask` asks the user first where the tool requires it. */
  runTool(call: ToolCallEvent, card: ToolCard): Promise<ToolOutcome>;
  /** Render answers as Markdown (default true). */
  markdown?: () => boolean;
  /** The prompt request was sent: its id, for Stop. */
  onStart?(id: string): void;
  /** Tokens the conversation takes now: after each round and tool result, and while the model writes. */
  onUsage?(used: number): void;
  /** A generation round's raw request and response (also shown in the reply's Raw view). */
  onTrace?(t: TraceEntry): void;
}

export interface ReplyResult {
  /** The answer text, every round's text joined. */
  answer: string;
  /** Set when the reply finished. */
  inputUsage?: number;
  session?: SessionInfo;
  error?: Error;
}

/**
 * The host fails a generation that goes silent (5 min at most), so a reply silent for longer
 * means the port itself died without telling this page: fail the request here instead of waiting.
 */
const SILENT_PORT_MS = 6 * 60_000;
/** After this long with no output, the status row shows how long it has waited. */
const SHOW_WAIT_MS = 10_000;

/** The tool-limit card while it waits; `settle` replaces its buttons with a note. */
interface LimitAsk {
  settle(text: string): void;
}

/** Show reply text: rendered Markdown and math, or plain text. The source stays in data-md. */
export function showAnswer(el: HTMLElement, text: string, markdown = true) {
  el.dataset.md = text;
  el.classList.toggle("pg-md", markdown);
  if (markdown) {
    el.innerHTML = renderMarkdown(text);
    hydrateImages(el);
  } else el.textContent = text;
}

/** The host's answer for a session it doesn't have. */
const lostSession = (e: unknown) => (e as Error)?.name === "InvalidStateError" && /Unknown or destroyed session/.test((e as Error).message);

export async function streamReply(o: ReplyOptions): Promise<ReplyResult> {
  const markdown = o.markdown ?? (() => true);
  const raw = replyRaw();
  const label = h("span", {});
  const status = h("div", { class: "pg-status small muted", role: "status" }, h("span", { class: "pg-dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")), label);
  const reply = o.log.bubble("assistant", status, h("div", { class: "row pg-reply-meta" }, raw.toggle), raw.panel);
  reply.classList.add("pg-pending");

  let answer = "";
  // The block being written now; a new one starts whenever the kind of output changes.
  let text: { el: HTMLElement; source: string } | null = null;
  let thinking: { box: HTMLDetailsElement; el: HTMLElement } | null = null;
  // Tool calls the model is still writing, by `${round}:${index}`; matched to tool-call events in order.
  const drafts = new Map<string, { card: ToolCard; round: number; name: string; matched: boolean }>();
  let frame = 0;
  let toolsRunning = 0;
  let phase = "Starting";
  let lastEvent = Date.now();
  let silent = false;
  let id: string | null = null;
  /** "tool round 3 of 8", while rounds offer tools. */
  let roundInfo = "";
  /** The limit the prompt started with: the default for Continue. */
  let firstLimit = 0;
  /** The tool-limit card while it waits for the user; it settles to a note when the reply ends. */
  let limitAsk = null as LimitAsk | null;

  const showLabel = (idle = 0) => {
    const waited = idle >= SHOW_WAIT_MS && toolsRunning === 0 && !limitAsk ? ` ${Math.round(idle / 1000)} s` : "";
    label.textContent = `${phase}…${waited}${roundInfo ? ` · ${roundInfo}` : ""}`;
  };
  const setPhase = (p: string) => {
    phase = p;
    lastEvent = Date.now();
    showLabel();
  };
  const add = (el: Element) => status.before(el);
  const paint = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      if (text) showAnswer(text.el, text.source, markdown());
    });
  };
  /** Close the current text and thinking blocks: what comes next goes below them. */
  const endText = () => {
    if (text) {
      cancelAnimationFrame(frame);
      frame = 0;
      showAnswer(text.el, text.source, markdown());
      text.el.classList.remove("pg-live");
      text = null;
    }
  };
  const endThinking = () => {
    if (!thinking) return;
    thinking.box.open = false;
    thinking.box.querySelector("summary")!.textContent = "Thought";
    thinking = null;
  };
  /** Drafts that never became calls (malformed, or a round that ended) disappear. */
  const dropDrafts = (beforeRound = Infinity) => {
    for (const [key, d] of drafts) {
      if (d.matched || d.round >= beforeRound) continue;
      d.card.el.remove();
      drafts.delete(key);
    }
  };

  /** The model used every tool round and wants more: ask how many more, or to answer now. */
  const askLimit = (limit: number, reply: (more: number) => void) => {
    endThinking();
    endText();
    const more = h("input", { type: "number", min: 1, max: MAX_TOOL_ROUNDS, value: firstLimit || limit, "aria-label": "More tool rounds", style: "width:5em" }) as HTMLInputElement;
    const buttons = h("div", { class: "row" });
    const note = h("p", { class: "small muted" }, "The default limit is in Settings → Limits.");
    const card = h("div", { class: "pg-ask pg-tool-limit", role: "group", "aria-label": "Tool round limit" },
      h("p", {}, `The model has used all ${limit} tool rounds for this message and wants to keep going.`),
      buttons, note);
    const settle = (text: string) => {
      limitAsk = null;
      buttons.remove();
      note.textContent = text;
    };
    const answer = (n: number) => {
      settle(n ? `Continued for ${n} more tool round${n === 1 ? "" : "s"}.` : "Asked the model to answer without more tools.");
      reply(n);
      setPhase("Waiting for the model");
    };
    buttons.append(
      h("button", { type: "button", class: "primary", onclick: () => {
        const n = Math.floor(Number(more.value));
        if (!Number.isFinite(n) || n < 1 || n > MAX_TOOL_ROUNDS) {
          more.setCustomValidity(`1 to ${MAX_TOOL_ROUNDS}`);
          more.reportValidity();
          return;
        }
        answer(n);
      } }, "Continue for"),
      more,
      h("span", { class: "small" }, "more rounds"),
      h("button", { type: "button", onclick: () => answer(0) }, "Answer now"));
    more.addEventListener("input", () => more.setCustomValidity(""));
    limitAsk = { settle };
    add(card);
    setPhase("Waiting for you");
  };

  const watchdog = setInterval(() => {
    const idle = Date.now() - lastEvent;
    showLabel(idle);
    if (id && toolsRunning === 0 && !limitAsk && idle > SILENT_PORT_MS) {
      silent = true;
      o.client.reconnect();
    }
  }, 1000);
  setPhase("Starting");

  try {
    // A dead port is replaced first, so the session below is made on the new one.
    await o.client.ensureLive();
    for (let attempt = 0; ; attempt++) {
      const session = await o.session((f) => setPhase(f < 1 ? `Loading model ${Math.round(f * 100)}%` : "Loading model"));
      setPhase("Waiting for the model");
      const req = o.client.request<number | undefined>(
        { kind: "prompt", sessionId: session.sessionId, stream: true, input: [o.input] },
        {
          onReasoning: (t) => {
            if (!thinking) {
              endText();
              const el = h("div", { class: "pg-text small muted" });
              thinking = { box: h("details", { class: "pg-thinking", open: true }, h("summary", { class: "small muted" }, "Thinking…"), el), el };
              add(thinking.box);
            }
            thinking.el.textContent += t;
            thinking.el.scrollTop = thinking.el.scrollHeight;
            setPhase("Thinking");
          },
          onChunk: (t) => {
            endThinking();
            if (!text) {
              text = { el: h("div", { class: "pg-text pg-live" }), source: "" };
              add(text.el);
            }
            answer += t;
            text.source += t;
            paint();
            setPhase("Writing");
          },
          onToolInput: (r) => {
            endThinking();
            endText();
            dropDrafts(r.round);
            const key = `${r.round}:${r.index}`;
            let d = drafts.get(key);
            if (!d) {
              d = { card: toolCard(r.name), round: r.round, name: r.name, matched: false };
              drafts.set(key, d);
              add(d.card.el);
            }
            if (r.name) d.name = r.name;
            d.card.append(r.text, r.name);
            setPhase(d.name ? `Writing a call to ${d.name}` : "Writing a tool call");
          },
          onToolCall: (call) => {
            endThinking();
            endText();
            const d = [...drafts.values()].find((x) => !x.matched && (x.name === call.name || !x.name));
            let card: ToolCard;
            if (d) {
              d.matched = true;
              card = d.card;
              card.start(call.name, call.arguments);
            } else {
              card = toolCard(call.name, call.arguments);
              add(card.el);
            }
            toolsRunning++;
            setPhase(`Running ${call.name}`);
            void o.runTool(call, card)
              .catch((e: Error): ToolOutcome => ({ text: e.message, isError: true }))
              .then((out) => {
                const images = out.isError ? [] : (out.images ?? []);
                card.done(out.text, out.isError, out.value, images);
                if (o.client.isPending(req.id)) {
                  o.client.send({ kind: "tool-result", target: req.id, callId: call.callId, result: out.text, isError: out.isError, ...(images.length ? { images } : {}) }, o.backend);
                }
              })
              .finally(() => {
                toolsRunning--;
                if (!toolsRunning) setPhase("Waiting for the model");
              });
          },
          onTrace: (t) => {
            raw.add(t);
            o.onTrace?.(t);
          },
          onUsage: (n) => o.onUsage?.(n),
          onToolRound: (round, limit) => {
            firstLimit ||= limit;
            roundInfo = `tool round ${round} of ${limit}`;
            showLabel();
          },
          onToolLimit: (limit) =>
            askLimit(limit, (more) => {
              if (o.client.isPending(req.id)) o.client.send({ kind: "tool-limit-reply", target: req.id, more }, o.backend);
              if (!more) roundInfo = "";
            }),
        },
        o.backend,
      );
      id = req.id;
      o.onStart?.(req.id);
      try {
        const inputUsage = await req.promise;
        return { answer, session, ...(typeof inputUsage === "number" ? { inputUsage } : {}) };
      } catch (e) {
        // The host no longer has the session (evicted, or lost with the host) and nothing ran yet:
        // start it again from the conversation so far and send the turn once more.
        if (attempt === 0 && o.resetSession && !answer && toolsRunning === 0 && lostSession(e)) {
          o.resetSession();
          setPhase("Starting again");
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    const err = silent
      ? Object.assign(new Error(`No response for ${SILENT_PORT_MS / 60_000} minutes; the connection to the extension was probably lost. Send again or start a New chat.`), { name: "OperationError" })
      : (e as Error);
    endText();
    add(err.name === "AbortError" ? h("div", { class: "small muted" }, "Stopped") : h("div", { class: "warn small" }, `${err.name}: ${err.message}`));
    return { answer, error: err };
  } finally {
    // Set from callbacks, which the compiler can't follow here.
    (limitAsk as LimitAsk | null)?.settle("Stopped.");
    clearInterval(watchdog);
    endThinking();
    endText();
    dropDrafts();
    status.remove();
    reply.classList.remove("pg-pending");
  }
}
