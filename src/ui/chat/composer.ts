// The message box under a chat: Enter sends (Shift+Enter for a new line), and while a reply
// streams the Send button becomes Stop. Enter never stops a reply; only the button does.
// The box grows by dragging the grip in its top right corner up: it sits at the window's bottom,
// where the browser's own handle (bottom right) has no room.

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

/** The input box's least height in px (about a line); the most is half the window (also in style.css). */
const MIN_INPUT = 44;

export class Composer {
  readonly element: HTMLFormElement;
  readonly input = h("textarea", { rows: 3, "aria-label": "Message" });
  private grip = h("div", {
    class: "pg-input-grip", role: "separator", tabindex: "0", "aria-orientation": "horizontal",
    "aria-label": "Resize the input box", title: "Drag up for more room; double-click to reset",
  });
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
      h("div", { class: "pg-input" }, this.input, this.grip),
      h("div", { class: "row" }, ...(o.left ?? []), h("span", { class: "pg-spacer" }), ...(moreBtn ? [moreBtn] : []), ...(o.right ?? []), this.sendBtn),
      ...(moreBtn ? [moreRow] : []));
    this.grip.addEventListener("pointerdown", (e) => this.startResize(e));
    this.grip.addEventListener("dblclick", () => { this.input.style.height = ""; });
    this.grip.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      this.setInputHeight(this.input.offsetHeight + (e.key === "ArrowUp" ? 20 : -20));
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!this.busy) this.element.requestSubmit();
      }
    });
  }

  private setInputHeight(px: number) {
    this.input.style.height = `${Math.round(Math.max(MIN_INPUT, Math.min(window.innerHeight / 2, px)))}px`;
  }

  private startResize(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = this.input.offsetHeight;
    this.grip.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => this.setInputHeight(startHeight + startY - ev.clientY);
    const end = () => {
      this.grip.removeEventListener("pointermove", move);
      this.grip.removeEventListener("pointerup", end);
      this.grip.removeEventListener("pointercancel", end);
    };
    this.grip.addEventListener("pointermove", move);
    this.grip.addEventListener("pointerup", end);
    this.grip.addEventListener("pointercancel", end);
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
