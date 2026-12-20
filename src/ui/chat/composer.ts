// The message box under a chat: Enter sends (Shift+Enter for a new line), and while a reply
// streams the Send button becomes Stop. Enter never stops a reply; only the button does.

import { h } from "../dom";

export interface ComposerOptions {
  placeholder: string;
  onSubmit(): void;
  /** Above the message box (attachment tray, raw request editor). */
  above?: Node[];
  /** Left of the button row. */
  left?: Node[];
  /** Right of the button row, before Send. */
  right?: Node[];
  /** Secondary controls, folded behind a More button (before `right`) in a row under the buttons. */
  more?: Node[];
}

export class Composer {
  readonly element: HTMLFormElement;
  readonly input = h("textarea", { rows: 3, "aria-label": "Message" });
  private sendBtn = h("button", { type: "submit", class: "primary" }, "Send");
  private busy = false;

  constructor(o: ComposerOptions) {
    this.input.placeholder = o.placeholder;
    const moreRow = h("div", { class: "row pg-more", hidden: true }, ...(o.more ?? []));
    const moreBtn = o.more?.length
      ? h("button", { type: "button", "aria-expanded": "false", title: "More options", onclick: () => {
        moreRow.hidden = !moreRow.hidden;
        moreBtn!.setAttribute("aria-expanded", String(!moreRow.hidden));
        moreBtn!.textContent = moreRow.hidden ? "More" : "Less";
      } }, "More")
      : null;
    this.element = h("form", { class: "pg-composer", onsubmit: (e: Event) => {
      e.preventDefault();
      o.onSubmit();
    } },
      ...(o.above ?? []),
      this.input,
      h("div", { class: "row" }, ...(o.left ?? []), h("span", { class: "pg-spacer" }), ...(moreBtn ? [moreBtn] : []), ...(o.right ?? []), this.sendBtn),
      ...(moreBtn ? [moreRow] : []));
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!this.busy) this.element.requestSubmit();
      }
    });
  }

  get isBusy() {
    return this.busy;
  }

  setBusy(on: boolean) {
    this.busy = on;
    this.sendBtn.textContent = on ? "Stop" : "Send";
    this.sendBtn.classList.toggle("primary", !on);
    this.applyBlocked();
  }

  /** Why Send can't be used now (the backend isn't set up), or null. Stop stays usable. */
  private blocked: string | null = null;

  setBlocked(reason: string | null) {
    this.blocked = reason;
    this.applyBlocked();
  }

  private applyBlocked() {
    this.sendBtn.disabled = !this.busy && !!this.blocked;
    this.sendBtn.title = !this.busy && this.blocked ? this.blocked : "";
  }
}
