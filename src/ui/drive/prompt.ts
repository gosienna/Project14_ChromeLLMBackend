// The Drive choices the Workflows list and the Drive tab show in their status line: what to do
// when a pull or an upload meets changes on both sides. No modal dialogs.

import { h } from "../dom";
import { leftOutText } from "../workflow/portable";
import type { PullResult } from "./library";

export interface Choice {
  label: string;
  run: () => void | Promise<void>;
}

/** A question in the status line, with a button per choice and Cancel. */
export function ask(note: HTMLElement, text: string, choices: Choice[], onCancel: () => void): void {
  note.classList.add("warn-text");
  const buttons = choices.flatMap((c) => [h("button", { type: "button", onclick: () => void c.run() }, c.label), " "]);
  note.replaceChildren(h("span", {}, `${text} `), ...buttons, h("button", { type: "button", onclick: onCancel }, "Cancel"));
}

/** The question for a pull whose local copy was edited here while its Drive file changed. */
export const conflictText = (name: string, modifiedBy?: string) =>
  `You edited "${name}" here, and its Drive file changed too${modifiedBy ? ` (by ${modifiedBy})` : ""}. Replace your edits with the Drive version, or keep both?`;

/** What a finished pull did, for the status line. */
export function pullMessage(r: Exclude<PullResult, { status: "conflict" }>): string {
  const missing = r.status !== "up-to-date" && r.leftOut.length ? ` ${leftOutText(r.leftOut)}` : "";
  const allow = `Its scripts run only after you review them and click Allow scripts.${missing}`;
  switch (r.status) {
    case "up-to-date":
      return `"${r.workflow.name}" is up to date with Drive${r.edited ? " (you have changes here that aren't in Drive)" : ""}.`;
    case "imported":
      return `Imported "${r.workflow.name}". ${allow}`;
    case "replaced":
      return `Updated "${r.workflow.name}" from Drive. ${allow}`;
    case "kept-both":
      return `Kept your edits as "${r.mine.name}" and pulled the Drive version as "${r.workflow.name}". ${allow}`;
  }
}
