// Workflows → Drive (a tab of the Workflows view, in the side panel or a tab of its own): the
// Google Drive workflow library, for importing and uploading workflows.
// Host repos are Drive folders of workflows that someone shared with this user (added by link,
// read with drive.readonly) or that the user made here to share (drive.file). "My Drive" is the
// user's private folder: upload workflows to it and pull them back on another computer.
// Everything pulled comes in untrusted, like any import.

import { fileUrl, folderUrl, type DriveFile, type DriveHost, type DriveState, type RepoEntry } from "../shared/drive";
import { fmtTime, h } from "./dom";
import { inPanel, panelHref } from "./embed";
import { modeTabs, workflowsTabs } from "./modes";
import { driveAccountChip } from "./drive/account-chip";
import * as lib from "./drive/library";
import { ask, conflictText, pullMessage } from "./drive/prompt";
import { listWorkflows, onWorkflowChange } from "./workflow/store";
import { askIncludeFiles } from "./workflow/export-dialog";
import { allFiles, type Workflow } from "./workflow/model";

const app = document.getElementById("app")!;
const note = h("p", { class: "small", role: "status" });
const account = h("div", { class: "row drive-account" });
const hostsEl = h("div", { class: "wf-list" });
const noHosts = h("p", { class: "small muted" }, "No host repos yet.");
const privateEl = h("div", { class: "wf-list" });

/** Listings by folder id, so a re-render doesn't fetch again. */
const listings = new Map<string, Promise<{ entries: RepoEntry[]; truncated: boolean }>>();
let state: DriveState = { hosts: [] };
let workflows: Workflow[] = [];

function flash(text: string, error = false) {
  note.replaceChildren(text);
  note.classList.toggle("warn-text", error);
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Run a click's action with the button disabled; errors go to the status line. */
function act(fn: (btn: HTMLButtonElement) => Promise<void>) {
  return async (e: Event) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    try {
      await fn(btn);
    } catch (err) {
      flash(message(err), true);
    } finally {
      btn.disabled = false;
    }
  };
}

async function openWorkflow(id: string) {
  const href = `workflow.html?id=${encodeURIComponent(id)}`;
  if (inPanel()) location.href = panelHref(href);
  else await chrome.tabs.create({ url: chrome.runtime.getURL(`ui/${href}`) });
}

const openLink = (url: string) => void chrome.tabs.create({ url });

const when = (f: DriveFile) => (f.modifiedTime ? fmtTime(Date.parse(f.modifiedTime)) : "");

/** What each picker had selected, so a re-render keeps the user's choice. */
const picked = new Map<string, string>();

/** A <select> of the local workflows, for Upload and Publish. */
function workflowPicker(label: string): HTMLSelectElement {
  const sel = h("select", { "aria-label": label, onchange: () => picked.set(label, sel.value) },
    ...(workflows.length ? workflows.map((w) => h("option", { value: w.id }, w.name)) : [h("option", { value: "" }, "No apps yet")])) as HTMLSelectElement;
  const before = picked.get(label);
  if (before && workflows.some((w) => w.id === before)) sel.value = before;
  return sel;
}

// Kept across renders, so what the user typed survives a state change.
const hostLink = h("input", { type: "url", placeholder: "https://drive.google.com/drive/folders/…", "aria-label": "Host repo folder link", class: "drive-link" }) as HTMLInputElement;
const hostName = h("input", { type: "text", placeholder: "Shared apps", "aria-label": "New host repo name" }) as HTMLInputElement;

/** Upload, asking what to do when the Drive copy changed since this browser last saw it. */
async function uploadWithPrompt(workflowId: string, folderId: string, where: "private" | "host") {
  const wf = workflows.find((w) => w.id === workflowId);
  const include = wf ? await askIncludeFiles(wf.name, allFiles(wf).map((f) => f.file), "Upload") : false;
  if (include === null) return;
  const r = await lib.upload(workflowId, folderId, where, "auto", include);
  if (r.status !== "conflict") {
    flash(r.status === "created" ? `Uploaded "${r.file.name}".` : `Updated "${r.file.name}" in Drive.`);
    listings.delete(folderId);
    await render();
    return;
  }
  const choose = (mode: "overwrite" | "new") =>
    act(async () => {
      const again = await lib.upload(workflowId, folderId, where, mode, include);
      if (again.status === "conflict") throw new Error("It changed again in Drive. Try once more.");
      flash(mode === "new" ? `Uploaded as a new file, "${again.file.name}".` : `Overwrote "${again.file.name}" in Drive.`);
      listings.delete(folderId);
      await render();
    });
  note.classList.add("warn-text");
  note.replaceChildren(
    h("span", {}, `"${r.remote.name}" changed in Drive${r.remote.modifiedBy ? ` (by ${r.remote.modifiedBy})` : ""} since this browser last uploaded or pulled it. `),
    h("button", { type: "button", onclick: choose("overwrite") }, "Overwrite"),
    " ",
    h("button", { type: "button", onclick: choose("new") }, "Keep both"),
    " ",
    h("button", { type: "button", onclick: () => flash("Upload cancelled.") }, "Cancel"),
  );
}

async function importEntry(f: DriveFile, source: lib.PullSource, mode: lib.PullMode = "auto"): Promise<void> {
  const r = await lib.pull(f, source, mode);
  if (r.status === "conflict") {
    ask(note, conflictText(r.workflow.name, r.remote.modifiedBy), [
      { label: "Replace my edits", run: act0(() => importEntry(f, source, "replace")) },
      { label: "Keep both", run: act0(() => importEntry(f, source, "keep-both")) },
    ], () => flash("Nothing changed."));
    return;
  }
  // This page doesn't hear its own store announcements: show the new link now.
  if (r.status !== "up-to-date") await render();
  flash(pullMessage(r));
  await openWorkflow(r.workflow.id);
}

/** act() for a choice button in the status line (no button to disable). */
const act0 = (fn: () => Promise<void>) => async () => {
  try {
    await fn();
  } catch (err) {
    flash(message(err), true);
  }
};

/** Two clicks, no modal dialog. */
function confirmTwice(label: string, armed: string, fn: () => Promise<void>) {
  return act(async (btn) => {
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.textContent = armed;
      setTimeout(() => {
        btn.dataset.armed = "";
        btn.textContent = label;
      }, 4000);
      return;
    }
    await fn();
  });
}

function entryRow(f: RepoEntry, source: lib.PullSource, folderId: string): HTMLElement {
  const where = source.where;
  const linked = workflows.find((w) => w.drive?.fileId === f.id);
  const upToDate = !!linked && lib.isCurrent(linked, f);
  const details = h("div", { class: "small drive-summary", hidden: true });
  return h("li", { class: "drive-entry" },
    h("div", { class: "row" },
      h("strong", {}, f.name.replace(/\.workflow\.json$/i, "")),
      f.path ? h("span", { class: "small muted" }, `in ${f.path}`) : "",
      linked ? h("span", { class: "small muted" }, upToDate ? "· here, up to date" : "· here, older") : ""),
    h("div", { class: "small muted" }, [when(f), f.owner ? `by ${f.owner}` : ""].filter(Boolean).join(" · ")),
    h("div", { class: "row" },
      h("button", { type: "button", class: "primary", onclick: act(() => importEntry(f, source)) }, linked ? (upToDate ? "Open" : "Update local copy") : where === "host" ? "Import" : "Pull"),
      h("button", { type: "button", onclick: act(async () => {
        if (details.hidden && !details.textContent) details.textContent = (await lib.summary(f)) || "No summary.";
        details.hidden = !details.hidden;
      }) }, "Summary"),
      h("button", { type: "button", onclick: () => openLink(fileUrl(f.id)) }, "Drive ↗"),
      where === "private"
        ? h("button", { type: "button", class: "danger", onclick: confirmTwice("Move to trash", "Click again to trash", async () => {
            await lib.trashFile(f.id);
            listings.delete(folderId);
            flash(`Moved "${f.name}" to the Drive trash.`);
            await render();
          }) }, "Move to trash")
        : ""),
    details);
}

function listing(folderId: string, source: lib.PullSource): HTMLElement {
  const box = h("ul", { class: "drive-entries" }, h("li", { class: "small muted" }, "Loading…"));
  let p = listings.get(folderId);
  if (!p) {
    p = lib.listRepo(folderId);
    listings.set(folderId, p);
    p.catch(() => listings.delete(folderId));
  }
  p.then(
    ({ entries, truncated }) => {
      if (!entries.length) {
        box.replaceChildren(h("li", { class: "small muted" }, "No .workflow.json files here yet."));
        return;
      }
      box.replaceChildren(...entries.map((f) => entryRow(f, source, folderId)), truncated ? h("li", { class: "small muted" }, "Only the first files are shown (too many files or folders too deep).") : "");
    },
    (e) => box.replaceChildren(h("li", { class: "small warn-text" }, message(e))),
  );
  return box;
}

function hostCard(host: DriveHost): HTMLElement {
  const picker = workflowPicker(`App to publish to ${host.name}`);
  // A built-in repo shared from someone else's Drive: reading it takes drive.readonly, asked from a click.
  const locked = !host.own && !state.readonly;
  return h("article", { class: "card wf-card" },
    h("div", { class: "row" },
      h("h2", {}, host.name),
      host.own ? h("span", { class: "small muted" }, "yours: share it in Drive") : "",
      h("span", { class: "pg-spacer" }),
      h("button", { type: "button", onclick: () => {
        listings.delete(host.folderId);
        void render();
      } }, "Refresh"),
      h("button", { type: "button", onclick: () => openLink(folderUrl(host.folderId)) }, host.own ? "Share in Drive ↗" : "Drive ↗"),
      host.builtIn
        ? h("span", { class: "small muted", title: "Listed by this extension for everyone" }, "built in")
        : h("button", { type: "button", class: "danger", onclick: act(async () => {
            await lib.removeHost(host.folderId);
            flash(`Removed "${host.name}" from the list (nothing in Drive changed).`);
          }) }, "Remove")),
    host.own
      ? h("div", { class: "row" }, picker, h("button", { type: "button", disabled: !workflows.length, onclick: act(() => uploadWithPrompt(picker.value, host.folderId, "host")) }, "Publish"))
      : "",
    locked
      ? h("div", { class: "stack" },
          h("p", { class: "small muted" }, "To list this repo, allow the extension to read Drive files shared with you. You see only what its owner shared with your Google account."),
          h("div", { class: "row" }, h("button", { type: "button", class: "primary", onclick: act(async () => {
            await lib.grantReadonly();
            flash(`You can now read "${host.name}".`);
          }) }, "Allow reading")))
      : listing(host.folderId, { where: "host", repo: host.name }));
}

function hostsSection(): HTMLElement {
  const link = hostLink;
  const name = hostName;
  return h("section", { class: "stack" },
    h("h2", {}, "Host repos"),
    h("p", { class: "small muted" }, "Folders of apps shared with your Google account. Paste a folder's link; Google asks once to let the extension read files shared with you. Imports run nothing until you allow their scripts."),
    h("div", { class: "row" }, link, h("button", { type: "button", class: "primary", onclick: act(async () => {
      const host = await lib.addHost(link.value);
      link.value = "";
      flash(`Added "${host.name}".`);
    }) }, "Add host repo")),
    h("details", {},
      h("summary", { class: "small" }, "Host your own repo"),
      h("p", { class: "small muted" }, "Makes a folder in your Drive that you publish apps to from here. Share it in Drive (Viewer) with the people who may import them, and send them its link."),
      h("div", { class: "row" }, name, h("button", { type: "button", onclick: act(async () => {
        const host = await lib.createHost(name.value);
        name.value = "";
        flash(`Created "${host.name}" in your Drive. Share it from Drive to let others import from it.`);
      }) }, "Create host repo"))),
    hostsEl,
    noHosts);
}

function privateSection(): HTMLElement {
  const folderId = state.privateFolderId;
  if (!folderId) {
    return h("section", { class: "stack" },
      h("h2", {}, "My Drive"),
      h("p", { class: "small muted" }, `Keep your apps in a private folder of your Drive ("Local LLM Workflows"): upload them here and pull them on another computer. Only you see it unless you share it.`),
      h("div", { class: "row" }, h("button", { type: "button", class: "primary", onclick: act(async () => {
        await lib.linkPrivate();
        flash("Linked your Drive folder.");
      }) }, "Link my Drive folder")));
  }
  const picker = workflowPicker("App to upload");
  privateEl.replaceChildren(listing(folderId, { where: "private" }));
  return h("section", { class: "stack" },
    h("div", { class: "row" },
      h("h2", {}, "My Drive"),
      h("span", { class: "pg-spacer" }),
      h("button", { type: "button", onclick: () => {
        listings.delete(folderId);
        void render();
      } }, "Refresh"),
      h("button", { type: "button", onclick: () => openLink(folderUrl(folderId)) }, "Drive ↗"),
      h("button", { type: "button", onclick: act(() => lib.unlinkPrivate()) }, "Unlink")),
    h("div", { class: "row" }, picker, h("button", { type: "button", class: "primary", disabled: !workflows.length, onclick: act(() => uploadWithPrompt(picker.value, folderId, "private")) }, "Upload")),
    h("p", { class: "small muted" }, "Uploads carry what an export does: no keys, settings or auto-run. An app with files asks whether to include them."),
    privateEl);
}

/** The account chip, shared with My apps and Settings (one sign-in for all three). */
const chip = driveAccountChip({ access: "file", changed: () => listings.clear() });

function renderAccount() {
  if (!chip) {
    account.replaceChildren(h("p", { class: "small warn-text" }, "Google Drive isn't set up in this build of the extension (it has no OAuth client)."));
    return false;
  }
  account.replaceChildren(
    ...(state.connected ? [] : [h("p", { class: "small muted" }, "Sign in with your Google account. The extension sees only the app files it made in your Drive, plus folders you add as host repos.")]),
    chip.el);
  return !!state.connected;
}

const body = h("div", { class: "stack" });
// Built once and left in place: a render between a click's mouse-down and mouse-up would replace
// the button (or move it), and the browser drops such a click.
const hostsPart = hostsSection();
const privatePart = h("div", {});

async function render() {
  state = await lib.loadState();
  workflows = await listWorkflows();
  const connected = renderAccount();
  if (!connected) {
    body.replaceChildren();
    return;
  }
  const hosts = lib.hostsFor(state);
  hostsEl.replaceChildren(...hosts.map(hostCard));
  hostsEl.hidden = !hosts.length;
  noHosts.hidden = !!hosts.length;
  privatePart.replaceChildren(privateSection());
  if (!body.childElementCount) body.append(hostsPart, privatePart);
}

app.append(
  h("header", { class: "stack" },
    h("div", { class: "row" }, modeTabs("workflows"), h("span", { class: "pg-spacer" }), h("a", { href: "options.html", class: "small panel-hide" }, "Settings")),
    h("h1", {}, "Build"),
    workflowsTabs("drive"),
    h("p", { class: "muted small" }, "Apps in Google Drive: import them from host repos shared with you, and upload yours to your own Drive to pull them on another computer."),
    account,
    note),
  body,
);

lib.onStateChange(() => void render());
onWorkflowChange(() => void render());
render().catch((e) => flash(message(e), true));
