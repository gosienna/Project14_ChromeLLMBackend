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
  /** Where the user left the view; taking the log out of the page resets its scroll to the top. */
  private top = 0;

  constructor(emptyText: string, extraClass = "") {
    this.empty = h("p", { class: "pg-empty muted small" }, emptyText);
    this.element = h("div", { class: `pg-log${extraClass ? ` ${extraClass}` : ""}`, "aria-live": "polite" }, this.empty);
    const log = this.element;
    log.addEventListener("scroll", () => {
      // Out of the page or hidden: the browser's reset, not the user.
      if (!log.clientHeight) return;
      if (this.measure() !== this.size) return this.scroll();
      this.follow = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      this.top = log.scrollTop;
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
    const log = this.element;
    // Out of the page or hidden: keep the last position for when it is back.
    if (!log.clientHeight) return;
    if (this.follow) log.scrollTop = log.scrollHeight;
    else if (log.scrollTop !== this.top) log.scrollTop = this.top;
    this.size = this.measure();
    this.top = log.scrollTop;
  }

  /** Show the log in `box` (once: moving it again would reset its scroll), where the user left it. */
  mount(box: HTMLElement) {
    if (box.firstChild !== this.element || box.childNodes.length !== 1) box.replaceChildren(this.element);
    this.scroll();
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
