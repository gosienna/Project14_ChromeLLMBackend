// The install review: shown after a workflow file is added from the Add-a-workflow box or the
// Workflows list, before its canvas. It says what the workflow contains and would use, in plain
// words, and offers Install & open (the user's Allow scripts click), Look at the code first (opens
// it still untrusted, as before), Remove, or Not now. Nothing here runs workflow code; page blocks
// stay off until the user switches each one on, and missing backends are set up on the canvas's
// backend check.

import { backendStatus, statusText, type BackendFacts } from "../../shared/backend-status";
import type { HostStatus } from "../../shared/host-protocol";
import { h, send } from "../dom";
import { gatherFacts } from "./backend-check";
import { installSummary } from "./install-summary";
import type { Workflow } from "./model";
import { deleteWorkflow, getWorkflow, saveWorkflow } from "./store";

export type ReviewChoice = "installed" | "inspect" | "removed" | "later";

/** What the review reads about backends: settings, keys, permissions, and the downloaded local models. */
async function backendFacts(): Promise<BackendFacts | null> {
  try {
    const status = await send<HostStatus>({ type: "admin", admin: { op: "status" } }).catch(() => null);
    const local = (status?.downloaded ?? []).map((k): [string, string] => [`local:${k.split(":")[1]}`, ""]);
    return await gatherFacts(local);
  } catch {
    return null;
  }
}

const item = (label: string, ...body: Array<Node | string | null>) => h("li", {}, h("strong", {}, label), " ", ...body);

/** Show the review for a workflow that was just saved `untrusted`. Resolves with what the user chose. */
export async function reviewWorkflow(wf: Workflow): Promise<ReviewChoice> {
  const s = installSummary(wf);
  const facts = s.backends.length ? await backendFacts() : null;
  const missing = facts ? s.backends.filter((id) => backendStatus(id, facts) !== "ok") : [];

  const needs = h("ul", { class: "wf-review-list" },
    s.usesLlm || s.backends.length
      ? item("Models:",
          s.backends.length
            ? h("span", {}, ...s.backends.map((id, i) => {
                const status = facts ? backendStatus(id, facts) : "ok";
                return h("span", {}, i ? ", " : "", h("code", {}, id), status === "ok" ? " ✓" : ` (${statusText(id, status, facts!)})`);
              }))
            : "your default model")
      : null,
    s.tools.length ? item("Extension tools:", s.tools.join(", "), h("span", { class: "muted" }, " (each one asks before it acts, unless you turn on auto-run)")) : null,
    ...s.pageBlocks.map((p) => item("On web pages:", `"${p.title}" would run on `, p.everySite ? h("strong", {}, "every website") : p.sites.join(", "), h("span", { class: "muted" }, ". Off until you switch it on in its settings."))),
    s.modules.length ? item("Libraries:", s.modules.join(", "), h("span", { class: "muted" }, " (from your module bank; add them there if they're missing)")) : null,
  );

  return new Promise<ReviewChoice>((resolve) => {
    const done = async (choice: ReviewChoice) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      if (choice === "installed") {
        const cur = await getWorkflow(wf.id);
        if (cur) {
          delete cur.untrusted;
          await saveWorkflow(cur);
        }
      } else if (choice === "removed") {
        await deleteWorkflow(wf.id);
      }
      resolve(choice);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") void done("later"); };
    document.addEventListener("keydown", onKey);
    const install = h("button", { type: "button", class: "primary", onclick: () => void done("installed") }, "Install & open");
    const overlay = h("div", { class: "wf-modal", role: "dialog", "aria-modal": "true", "aria-label": "Review workflow" },
      h("div", { class: "card stack wf-modal-box wf-review" },
        h("strong", { class: "wf-review-title" }, wf.name || "Untitled workflow"),
        wf.description ? h("p", { class: "small" }, wf.description) : null,
        h("p", { class: "small muted" }, `${s.blocks} block${s.blocks === 1 ? "" : "s"} · ${s.scripts} script${s.scripts === 1 ? "" : "s"} written by the file's author`),
        needs.childElementCount ? h("div", {}, h("p", { class: "small" }, "It uses:"), needs) : h("p", { class: "small" }, "It uses no models, tools or websites."),
        missing.length ? h("p", { class: "small warn-text" }, `${missing.length === 1 ? "One model isn't" : `${missing.length} models aren't`} ready here. When it opens you can turn ${missing.length === 1 ? "it" : "them"} on or use your own default instead.`) : null,
        h("p", { class: "small" },
          s.scripts
            ? "Install only workflows from people you trust. Its scripts run in a sandbox with no access to your keys or other extensions' data, but they can use the models and tools above."
            : "It has no scripts."),
        h("div", { class: "row" },
          install,
          h("button", { type: "button", onclick: () => void done("inspect") }, "Look at the code first"),
          h("span", { class: "pg-spacer" }),
          h("button", { type: "button", class: "danger", onclick: () => void done("removed") }, "Remove"),
          h("button", { type: "button", onclick: () => void done("later") }, "Not now"))));
    document.body.append(overlay);
    install.focus();
  });
}
