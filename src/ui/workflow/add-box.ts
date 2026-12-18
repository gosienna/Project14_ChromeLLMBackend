// The Add-a-workflow box: a .workflow.json from a file (drop or pick) or from a link (https, a
// GitHub / gist / Dropbox share page, a Google Drive file or folder). Used by the welcome page and
// the Workflows list. Everything comes in `untrusted` and goes through the install review.
//
// Links are fetched here, in the extension page, without cookies. When a site doesn't allow
// cross-site downloads, the user can grant the extension access to that one site from a second
// click (chrome.permissions needs the click), and the download is tried again.

import { classifyWorkflowLink, originPermission } from "../../shared/workflow-link";
import { MAX_DOWNLOAD } from "../../shared/drive";
import { h } from "../dom";
import * as drive from "../drive/library";
import { pullMessage } from "../drive/prompt";
import { importWorkflow } from "./portable";
import { reviewWorkflow, type ReviewChoice } from "./review";
import type { Workflow } from "./model";
import { saveWorkflow } from "./store";

export interface AddBoxOptions {
  /** "drop": a big drop zone (welcome page); "row": a compact Import… button and link field (Workflows list). */
  layout: "drop" | "row";
  /** Open a workflow's page (after Look at the code first, and Install & open unless `openInstalled`). */
  openWorkflow(id: string): void | Promise<void>;
  /** What Install & open opens (My apps: the app itself). Default: `openWorkflow`. */
  openInstalled?(id: string): void | Promise<void>;
  /** Open another extension page (the Drive library after a folder link). */
  openPage(page: string): void;
  /** Called after anything was added, removed or changed (to refresh a list). */
  changed?(): void;
}

class AccessNeeded extends Error {
  constructor(readonly url: string, readonly host: string) {
    super(`${host} doesn't allow downloads from other sites.`);
  }
}

/** Download a workflow file from an https link, without cookies. */
async function download(url: string, host: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: "omit", cache: "no-store", redirect: "follow" });
  } catch {
    // A network error here is almost always CORS: the site doesn't let other sites read the file.
    throw new AccessNeeded(url, host);
  }
  if (!res.ok) throw new Error(`${host} answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}. Check that the link opens the file itself.`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_DOWNLOAD) throw new Error("That file is too large to be a workflow.");
  const text = await res.text();
  if (text.length > MAX_DOWNLOAD) throw new Error("That file is too large to be a workflow.");
  if (/^\s*</.test(text)) throw new Error("That link opens a web page, not a workflow file. Use the link to the .workflow.json file itself (on GitHub, the Raw button).");
  return text;
}

/** The box, plus `addUrl`: add from an https address now (the gallery handoff in My apps). */
export type AddBox = HTMLElement & { addUrl(url: string, from: string): Promise<void> };

export function addWorkflowBox(opts: AddBoxOptions): AddBox {
  const status = h("p", { class: "small wf-add-status", role: "status" });
  const extra = h("div", { class: "row" });
  const say = (text: string, error = false, ...actions: HTMLElement[]) => {
    status.textContent = text;
    status.classList.toggle("warn-text", error);
    extra.replaceChildren(...actions);
  };

  /** A workflow was saved untrusted: review it, then do what the user chose. */
  const review = async (wf: Workflow, how: string) => {
    opts.changed?.();
    const choice: ReviewChoice = await reviewWorkflow(wf);
    opts.changed?.();
    if (choice === "installed") {
      say(`Installed "${wf.name}".`);
      await (opts.openInstalled ?? opts.openWorkflow)(wf.id);
    } else if (choice === "inspect") {
      say(`Added "${wf.name}" ${how}. Its scripts run only after you click Allow scripts.`);
      await opts.openWorkflow(wf.id);
    } else if (choice === "removed") {
      say(`Removed "${wf.name}".`);
    } else {
      say(`Added "${wf.name}" ${how}. It's in your workflows, not allowed to run yet.`);
    }
  };

  const addText = async (text: string, how: string) => review(await saveWorkflow(importWorkflow(text)), how);

  const addFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      await addText(await file.text(), "from a file");
    } catch (e) {
      say(`That file couldn't be added: ${(e as Error).message}`, true);
    }
  };

  const fromUrl = async (url: string, host: string, from = host) => {
    say(`Downloading from ${from}…`);
    try {
      await addText(await download(url, host), `from ${from}`);
      link.value = "";
    } catch (e) {
      if (e instanceof AccessNeeded) {
        const allow = h("button", { type: "button", onclick: () => {
          // chrome.permissions.request must be the click's first call.
          chrome.permissions.request({ origins: [originPermission(e.url)] }).then(
            (granted) => (granted ? void fromUrl(e.url, e.host) : say("Access wasn't allowed, so the file can't be downloaded. Download it yourself and add it as a file.", true)),
            (err) => say(String(err?.message ?? err), true),
          );
        } }, `Allow access to ${e.host}`);
        say(`${e.message} Let the extension read files from ${e.host} and try again? You can take the access back in chrome://extensions.`, true, allow);
      } else {
        say(`That link couldn't be added: ${(e as Error).message}`, true);
      }
    }
  };

  const addLink = async () => {
    const target = classifyWorkflowLink(link.value);
    try {
      switch (target.kind) {
        case "invalid":
          say(target.reason, true);
          return;
        case "https":
          await fromUrl(target.url, target.host);
          return;
        case "drive-folder": {
          say("Adding the Drive folder…");
          const host = await drive.addHost(link.value);
          link.value = "";
          say(`Added "${host.name}" to your Drive library. Pick a workflow from it there.`, false,
            h("button", { type: "button", onclick: () => opts.openPage("drive.html") }, "Open Drive library"));
          return;
        }
        case "drive-file": {
          say("Getting the file from Google Drive…");
          const r = await drive.pullFileLink(target.id);
          link.value = "";
          if (r.status === "conflict") {
            say(`You've changed "${r.workflow.name}" since you added it. Update it from the Drive library to choose which version to keep.`, true,
              h("button", { type: "button", onclick: () => opts.openPage("drive.html") }, "Open Drive library"));
          } else if (r.status === "up-to-date") {
            say(pullMessage(r));
            await opts.openWorkflow(r.workflow.id);
          } else {
            await review(r.workflow, "from Google Drive");
          }
          return;
        }
      }
    } catch (e) {
      say(`That link couldn't be added: ${(e as Error).message}`, true);
    }
  };

  const input = h("input", { type: "file", accept: ".json,application/json", hidden: true, "aria-label": "Workflow file", onchange: () => {
    const file = input.files?.[0];
    input.value = "";
    void addFile(file);
  } }) as HTMLInputElement;
  const link = h("input", { type: "url", class: "wf-add-link", placeholder: "https://… link to a .workflow.json, or a Google Drive link", "aria-label": "Workflow link",
    onkeydown: (e: Event) => { if ((e as KeyboardEvent).key === "Enter") void addLink(); } }) as HTMLInputElement;
  const addBtn = h("button", { type: "button", onclick: () => void addLink() }, "Add");

  const withAdd = (el: HTMLElement): AddBox =>
    Object.assign(el, {
      addUrl: async (url: string, from: string) => {
        const target = classifyWorkflowLink(url);
        if (target.kind !== "https") return say(target.kind === "invalid" ? target.reason : "That link can't be added here.", true);
        await fromUrl(target.url, target.host, from);
      },
    });

  if (opts.layout === "row") {
    return withAdd(h("div", { class: "stack wf-add" },
      h("div", { class: "row" }, h("button", { type: "button", onclick: () => input.click() }, "Import file…"), input),
      h("div", { class: "row wf-add-row" }, link, addBtn),
      status, extra));
  }

  const drop = h("div", {
    class: "welcome-drop", tabindex: 0, role: "button", "aria-label": "Add a workflow file",
    onclick: () => input.click(),
    onkeydown: (e: Event) => { if ((e as KeyboardEvent).key === "Enter" || (e as KeyboardEvent).key === " ") { e.preventDefault(); input.click(); } },
    ondragover: (e: Event) => { e.preventDefault(); drop.classList.add("over"); },
    ondragleave: () => drop.classList.remove("over"),
    ondrop: (e: Event) => {
      e.preventDefault();
      drop.classList.remove("over");
      void addFile((e as DragEvent).dataTransfer?.files?.[0]);
    },
  }, h("strong", {}, "Drop a .workflow.json file here"), h("span", { class: "small muted" }, "or click to choose one"));
  return withAdd(h("div", { class: "stack wf-add" }, drop, input, h("div", { class: "row wf-add-row" }, link, addBtn), status, extra));
}
