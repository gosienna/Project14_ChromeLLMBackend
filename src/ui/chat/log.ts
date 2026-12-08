// A chat transcript: message bubbles in a scrolling column that stays pinned to its end while the
// user is there, as replies grow. Shared by the playground and the workflow canvas chat.

import { h } from "../dom";

export class ChatLog {
  readonly element: HTMLElement;
  private empty: HTMLElement;
  /** Keep the view at the end while the user is there (replies grow after they arrive). */
  private follow = true;
  /** The log's size when last measured: scroll events that come with a size change are layout, not the user. */
  private size = "";

  constructor(emptyText: string, extraClass = "") {
    this.empty = h("p", { class: "pg-empty muted small" }, emptyText);
    this.element = h("div", { class: `pg-log${extraClass ? ` ${extraClass}` : ""}`, "aria-live": "polite" }, this.empty);
    const log = this.element;
    log.addEventListener("scroll", () => {
      if (this.measure() !== this.size) return this.scroll();
      this.follow = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    });
    // Streaming text, tool cards, raw panels and collapsing details all change the content's height,
    // and opening panels elsewhere changes the log's own height.
    new MutationObserver(() => this.scroll()).observe(log, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["open", "hidden", "class"] });
    new ResizeObserver(() => this.scroll()).observe(log);
  }

  private measure() {
    return `${this.element.clientHeight}:${this.element.scrollHeight}`;
  }

  private scroll() {
    if (this.follow) this.element.scrollTop = this.element.scrollHeight;
    this.size = this.measure();
  }

  /** Add a message; a new message always brings the view to the bottom. */
  bubble(role: "user" | "assistant", ...children: Array<Node | string>): HTMLElement {
    this.empty.remove();
    const el = h("div", { class: `pg-msg pg-${role}` }, ...children);
    this.element.append(el);
    this.follow = true;
    this.scroll();
    return el;
  }

  /** A centered note between messages. */
  notice(text: string) {
    this.empty.remove();
    this.element.append(h("p", { class: "pg-notice small muted" }, text));
  }

  /** A card between messages (e.g. a question for the user); keeps the empty hint. */
  card(el: HTMLElement) {
    this.element.append(el);
    this.scroll();
  }

  /** Back to the empty state. */
  clear() {
    this.element.replaceChildren(this.empty);
    this.follow = true;
  }
}
