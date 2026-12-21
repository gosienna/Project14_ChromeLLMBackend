// The install review: shown after a workflow file is added from the Add-a-workflow box or the
// Workflows list, before its canvas. It says what the workflow contains and would use, in plain
// words, and offers Install & open (the user's Allow scripts click), Look at the code first (opens
// it still untrusted, as before), Remove, or Not now. Nothing here runs workflow code; page blocks
// stay off until the user switches each one on. A backend it names that isn't ready gets its setup
// right here (Turn on, an API key field: backend-setup.ts); the canvas's backend check can also
// replace it with a default.

import { backendStatus, statusText, type BackendFacts } from "../../shared/backend-status";
import type { HostStatus } from "../../shared/host-protocol";
import { setupControls } from "../backend-setup";
import { h, send } from "../dom";
import { gatherFacts } from "./backend-check";
import { formatBytes } from "./file-bytes";
import { installSummary } from "./install-summary";
import type { Workflow } from "./model";
import { leftOutText } from "./portable";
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

/**
 * Show the review for a workflow that was just saved `untrusted`; `leftOut` names files its app file
 * says it doesn't carry. Resolves with what the user chose.
 */
export async function reviewWorkflow(wf: Workflow, leftOut: string[] = []): Promise<ReviewChoice> {
  const s = installSummary(wf);
  let facts = s.backends.length ? await backendFacts() : null;
  /** The models line and the setup rows, redrawn when a key, a switch or a permission changes. */
  const modelsLine = h("span", {});
  const setup = h("div", { class: "stack wf-review-setup" });
  /** Ids that needed setup when the review opened: they stay listed (as Ready) once set up. */
  const shown = new Set<string>();
  const paintModels = () => {
    modelsLine.replaceChildren(...s.backends.map((id, i) => {
      const status = facts ? backendStatus(id, facts) : "ok";
      return h("span", {}, i ? ", " : "", h("code", {}, id), status === "ok" ? " ✓" : ` (${statusText(id, status, facts!)})`);
    }));
    if (facts) for (const id of s.backends) if (backendStatus(id, facts) !== "ok") shown.add(id);
    const rows = [...shown].map((id) => {
      const status = facts ? backendStatus(id, facts) : "ok";
      const note = h("span", { class: "small pg-note", role: "status" });
      const controls = status === "ok" ? [] : setupControls(id, status, facts!.settings, note, refreshModels);
      return h("div", { class: `row wf-review-setup-row${status === "ok" ? " ready" : ""}`, "data-backend": id },
        h("code", {}, id),
        h("span", { class: `small ${status === "ok" ? "ok-text" : "warn-text"}` }, status === "ok" ? "✓ Ready" : statusText(id, status, facts!)),
        ...controls,
        note);
    });
    const left = facts ? s.backends.filter((id) => backendStatus(id, facts!) !== "ok").length : 0;
    setup.replaceChildren(...(rows.length
      ? [h("p", { class: `small ${left ? "warn-text" : "ok-text"}` }, left
          ? `${left === 1 ? "One model isn't" : `${left} models aren't`} ready here. Set ${left === 1 ? "it" : "them"} up now, or later in the app (you can also use your own default instead).`
          : "Every model it uses is ready."), ...rows]
      : []));
  };
  async function refreshModels() {
    const next = await backendFacts();
    if (next) facts = next;
    paintModels();
  }
  paintModels();
  const onStorage = (_c: unknown, area: string) => area === "local" && void refreshModels();
  const onPerm = () => void refreshModels();
  if (s.backends.length) {
    chrome.storage.onChanged.addListener(onStorage);
    chrome.permissions.onAdded.addListener(onPerm);
  }

  const needs = h("ul", { class: "wf-review-list" },
    s.usesLlm || s.backends.length
      ? item("Models:", s.backends.length ? modelsLine : "your default model")
      : null,
    s.tools.length ? item("Extension tools:", s.tools.join(", "), h("span", { class: "muted" }, " (each one asks before it acts, unless you turn on auto-run)")) : null,
    ...s.pageBlocks.map((p) => item("On web pages:", `"${p.title}" would run on `, p.everySite ? h("strong", {}, "every website") : p.sites.join(", "), h("span", { class: "muted" }, ". Off until you switch it on in its settings."))),
    s.modules.length ? item("Libraries:", s.modules.join(", "), h("span", { class: "muted" }, " (from your module bank; add them there if they're missing)")) : null,
  );

  return new Promise<ReviewChoice>((resolve) => {
    const done = async (choice: ReviewChoice) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      chrome.storage.onChanged.removeListener(onStorage);
      chrome.permissions.onAdded.removeListener(onPerm);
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
    const overlay = h("div", { class: "wf-modal", role: "dialog", "aria-modal": "true", "aria-label": "Review app" },
      h("div", { class: "card stack wf-modal-box wf-review" },
        h("strong", { class: "wf-review-title" }, wf.name || "Untitled app"),
        wf.description ? h("p", { class: "small" }, wf.description) : null,
        h("p", { class: "small muted" }, `${s.blocks} block${s.blocks === 1 ? "" : "s"} · ${s.scripts} script${s.scripts === 1 ? "" : "s"} written by the file's author${s.files.count ? ` · ${s.files.count} file${s.files.count === 1 ? "" : "s"} (${formatBytes(s.files.bytes)})` : ""}`),
        leftOut.length ? h("p", { class: "small warn-text wf-review-missing" }, leftOutText(leftOut)) : null,
        needs.childElementCount ? h("div", {}, h("p", { class: "small" }, "It uses:"), needs) : h("p", { class: "small" }, "It uses no models, tools or websites."),
        setup,
        h("p", { class: "small" },
          s.scripts
            ? "Install only apps from people you trust. Its scripts run in a sandbox with no access to your keys or other extensions' data, but they can use the models and tools above."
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
