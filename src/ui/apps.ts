// My apps: the side panel's home, in every build. One tile per workflow on this computer (Run
// opens its main block full size: block-view.ts with `app=1`; one that isn't allowed yet shows
// Review, the install review), then one per app in the built-in Google Drive repos not added yet
// (Get: pull, review, run). The account chip says whether Drive is signed in. Edit opens the
// canvas in Build. A file or link goes through the Add-a-workflow box and its review.

import { galleryConfig, underGallery } from "../shared/gallery";
import { describeMatches, effectiveMatches, permissionOrigins } from "../shared/page-blocks";
import { appName, driveApps, forgetListings, getDriveApp, type DriveApp, type DriveApps } from "./apps-shared";
import { h } from "./dom";
import { driveAccountChip } from "./drive/account-chip";
import * as lib from "./drive/library";
import { fileUrl } from "../shared/drive";
import { editWorkflow, inPanel, panelHref } from "./embed";
import { addWorkflowBox } from "./workflow/add-box";
import { appEntryBlock, appIcon } from "./workflow/app-meta";
import { blockEntry, blockLocation, type Block, type Workflow } from "./workflow/model";
import { reviewWorkflow } from "./workflow/review";
import { onAnyFolderChange, startFolderSync } from "./workflow/folder-sync";
import { deleteWorkflow, getWorkflow, listWorkflows, onWorkflowChange, saveMerged } from "./workflow/store";

const app = document.getElementById("app")!;
const grid = h("div", { class: "apps-grid" });
/** Drive progress, errors and questions (a conflict's Replace / Keep both). */
const driveNote = h("p", { class: "small apps-drive-note", role: "status" });
/** Why no Drive apps are listed (not signed in, no client in this build), or a listing error. */
const driveHint = h("p", { class: "small muted apps-drive-hint", hidden: true });

/** Go to an extension page: in this frame (the side panel) or this tab. Only for My apps' own pages (the app view). */
const go = (href: string) => { location.href = panelHref(href); };

/**
 * Open another extension page (the Drive library): in the side panel, a browser tab, so the My apps
 * view only ever shows My apps and its app view; in a tab, this tab. Canvases go through `editWorkflow`.
 */
const leave = (href: string) => {
  if (inPanel()) void chrome.tabs.create({ url: chrome.runtime.getURL(`ui/${href}`) });
  else location.href = href;
};

/** The app view: the workflow's main block, run full size. */
function runApp(wf: Workflow) {
  const block = appEntryBlock(wf);
  if (block) go(`workflow.html?id=${encodeURIComponent(wf.id)}&block=${encodeURIComponent(block.id)}&app=1`);
}

const editHref = (wf: Workflow) => `workflow.html?id=${encodeURIComponent(wf.id)}`;

/** The workflow's page blocks that have code: they run on web pages, not in the app view. */
const pageBlocksOf = (wf: Workflow) => wf.blocks.filter((b) => blockLocation(wf, b) === "page" && blockEntry(b));

/**
 * Switch a page block on or off for every page. On asks for access to its sites from this click
 * (the request must be the click's first call) and switches on only the patterns shown on the tile.
 * Off: its frames on open pages see the change and stop.
 */
async function setPageBlock(wf: Workflow, block: Block, on: boolean, say: (text: string) => void) {
  const matches = [...(block.page?.matches ?? [])];
  if (on) {
    const ok = await chrome.permissions.request({ origins: permissionOrigins(effectiveMatches(matches)) }).catch(() => false);
    if (!ok) return say("Access to those sites wasn't allowed, so it stays off.");
  }
  const stored = await getWorkflow(wf.id);
  const now = stored?.blocks.find((b) => b.id === block.id);
  if (!stored || !now?.page) return say("That block is gone.");
  if (on && now.page.matches.join("\n") !== matches.join("\n")) return say("Its sites changed meanwhile. Check them and try again.");
  const next = structuredClone(stored);
  const page = next.blocks.find((b) => b.id === block.id)!.page!;
  if (on) page.enabled = true;
  else delete page.enabled;
  await saveMerged(stored, next);
  await render();
}

/** A row per page block: where it runs, whether it's on, and the switch (trusted workflows only). */
function pageRows(wf: Workflow): HTMLElement | null {
  const blocks = pageBlocksOf(wf);
  if (!blocks.length) return null;
  const status = h("p", { class: "small warn-text", role: "status" });
  const say = (text: string) => (status.textContent = text);
  return h("div", { class: "stack apps-page-blocks" },
    ...blocks.map((b) => {
      const on = !!b.page?.enabled;
      return h("div", { class: "apps-page-block" },
        h("p", { class: "small" },
          h("strong", {}, blocks.length > 1 || appEntryBlock(wf) ? `${b.title}: ` : ""),
          on ? `On: it starts on ${describeMatches(b.page?.matches ?? [])}.` : `Runs on ${describeMatches(b.page?.matches ?? [])}. Off.`),
        wf.untrusted
          ? ""
          : h("button", { type: "button", class: on ? "small-btn" : "small-btn primary", title: on ? "Switch it off for every page" : "Asks for access to those sites, then it starts on them (reload a page that is open)",
              onclick: (e: Event) => {
                (e.currentTarget as HTMLButtonElement).disabled = true;
                void setPageBlock(wf, b, !on, say);
              } }, on ? "Turn off" : "Turn on"));
    }),
    status);
}

function tile(wf: Workflow, fromDrive?: DriveApp): HTMLElement {
  const entry = appEntryBlock(wf);
  let armed = false;
  const remove = h("button", { type: "button", class: "danger small-btn", onclick: async () => {
    if (!armed) {
      armed = true;
      remove.textContent = "Click again to remove";
      setTimeout(() => { armed = false; remove.textContent = "Remove"; }, 4000);
      return;
    }
    await deleteWorkflow(wf.id);
    void render();
  } }, "Remove");
  const main = wf.untrusted
    ? h("button", { type: "button", class: "primary", onclick: async () => {
        const choice = await reviewWorkflow(wf);
        await render();
        if (choice === "installed" && entry) runApp({ ...wf, untrusted: undefined });
        else if (choice === "inspect") void editWorkflow(wf.id);
      } }, "Review")
    : !entry && pageBlocksOf(wf).length
      ? null
      : h("button", { type: "button", class: "primary", disabled: !entry, title: entry ? `Opens "${entry.title}"` : "It has no block to run", onclick: () => runApp(wf) }, "Run");
  return h("article", { class: "card apps-tile", "data-id": wf.id },
    h("div", { class: "apps-icon", "aria-hidden": "true" }, appIcon(wf)),
    h("div", { class: "apps-body" },
      h("h2", {}, wf.name || "Untitled app"),
      wf.description ? h("p", { class: "small muted apps-desc" }, wf.description) : null,
      fromDrive ? h("p", { class: "small muted" }, `From ${fromDrive.host.name}${fromDrive.upToDate ? "" : " · a newer version is in Drive"}`) : null,
      wf.untrusted ? h("p", { class: "small warn-text" }, "Not installed yet: review what it uses first.") : !entry && !pageBlocksOf(wf).length ? h("p", { class: "small muted" }, "Nothing to run: it has no code yet.") : null,
      pageRows(wf),
      h("div", { class: "row" },
        main,
        fromDrive && !fromDrive.upToDate ? h("button", { type: "button", class: "small-btn", title: "Get the newer version from Google Drive (you review it again)", onclick: act(() => get(fromDrive)) }, "Update") : null,
        h("a", { href: editHref(wf), class: "small", title: inPanel() ? "Opens it in the Build view" : "", onclick: (e: Event) => { e.preventDefault(); void editWorkflow(wf.id); } }, "Edit"),
        h("span", { class: "pg-spacer" }),
        remove)));
}

/** A Drive app not added here yet: Get pulls it and opens the install review. */
function driveTile(app: DriveApp): HTMLElement {
  const details = h("div", { class: "small drive-summary", hidden: true });
  return h("article", { class: "card apps-tile apps-drive-tile", "data-file": app.entry.id },
    h("div", { class: "apps-icon", "aria-hidden": "true" }, "☁"),
    h("div", { class: "apps-body" },
      h("h2", {}, appName(app.entry)),
      h("p", { class: "small muted" }, `In ${app.host.name}${app.entry.owner ? ` · by ${app.entry.owner}` : ""}`),
      details,
      h("div", { class: "row" },
        h("button", { type: "button", class: "primary", title: "Get it from Google Drive: you see what it uses before anything runs", onclick: act(() => get(app)) }, "Get"),
        h("button", { type: "button", class: "small-btn", onclick: act(async () => {
          if (details.hidden && !details.textContent) details.textContent = (await lib.summary(app.entry)) || "No summary.";
          details.hidden = !details.hidden;
        }) }, "About"),
        h("span", { class: "pg-spacer" }),
        h("button", { type: "button", class: "small-btn", title: "Open the file in Google Drive", onclick: () => void chrome.tabs.create({ url: fileUrl(app.entry.id) }) }, "Drive ↗"))));
}

/** A click's action with its button disabled; errors go to the Drive status line. */
const act = (fn: () => Promise<unknown>) => async (e: Event) => {
  const btn = e.currentTarget as HTMLButtonElement;
  btn.disabled = true;
  try {
    await fn();
  } catch (err) {
    say(err instanceof Error ? err.message : String(err), true);
  } finally {
    btn.disabled = false;
  }
};

function say(text: string, error = false) {
  driveNote.replaceChildren(text);
  driveNote.classList.toggle("warn-text", error);
}

const get = (app: DriveApp) => getDriveApp(app, { note: driveNote, say, run: runApp, edit: (id) => void editWorkflow(id), changed: () => render() });

/** The workflows as last listed, and the Drive apps as last listed. */
let workflows: Workflow[] = [];
let drive: DriveApps = { state: "none", apps: [], errors: [], truncated: false };
let generation = 0;

function paint() {
  const byFile = new Map(drive.apps.map((a) => [a.entry.id, a]));
  const local = workflows.map((wf) => tile(wf, wf.drive?.fileId ? byFile.get(wf.drive.fileId) : undefined));
  const remote = drive.apps.filter((a) => !a.linked).map(driveTile);
  grid.replaceChildren(...local, ...remote);
  if (!local.length && !remote.length) grid.append(h("p", { class: "muted" }, drive.state === "out" ? "No apps yet. Sign in to Google Drive to see the shared apps." : "No apps yet."));
  const hint = drive.state === "out"
    ? "Sign in to Google Drive (top right) to see the apps shared with your Google account."
    : drive.state === "unconfigured"
      ? "Shared apps from Google Drive aren't available in this build."
      : [...drive.errors, drive.truncated ? "Only the first shared apps are shown." : ""].filter(Boolean).join(" ");
  driveHint.textContent = hint;
  driveHint.hidden = !hint || (drive.state === "out" && !local.length);
  driveHint.classList.toggle("warn-text", drive.state === "ok" && drive.errors.length > 0);
}

/** The local tiles at once, then the Drive ones when their listing is in. */
async function render() {
  const mine = ++generation;
  workflows = await listWorkflows();
  paint();
  const next = await driveApps(workflows).catch((e): DriveApps => ({ state: "ok", apps: [], errors: [String(e instanceof Error ? e.message : e)], truncated: false }));
  if (mine !== generation) return;
  drive = next;
  paint();
}

const addBox = addWorkflowBox({
  layout: "row",
  openWorkflow: (id) => editWorkflow(id),
  openInstalled: async (id) => {
    const wf = (await listWorkflows()).find((w) => w.id === id);
    if (wf && appEntryBlock(wf)) runApp(wf);
    // Only page blocks: its tile has the switch for them.
    else if (wf && pageBlocksOf(wf).length) void render();
    else await editWorkflow(id);
  },
  openPage: (page) => leave(page),
  changed: () => void render(),
});

const chip = driveAccountChip({ access: "readonly" });
const addDetails = h("details", { class: "card apps-add" }, h("summary", {}, "Add from a file or link"), addBox);

app.append(
  h("header", { class: "apps-head" },
    h("div", {},
      h("h1", {}, "My apps"),
      h("p", { class: "small muted" }, "Your apps and the ones shared with you in Google Drive. They run on this computer with the models you set up.")),
    chip?.el ?? ""),
  driveNote,
  grid,
  driveHint,
  addDetails,
  inPanel() ? "" : h("p", { class: "small muted" }, h("a", { href: "workflows.html" }, "Build"), " · ", h("a", { href: "options.html" }, "Settings")),
);

onWorkflowChange(() => void render());
// A sign-in or sign-out lists the shared apps again.
lib.onStateChange(() => {
  forgetListings();
  void render();
});
// Linked workspace folders stay in step while My apps is open too (the side panel's first view).
onAnyFolderChange(() => void render());
startFolderSync();
render().catch((e) => app.append(h("p", { class: "warn" }, String(e))));

// The gallery handoff: the worker opened this tab with `add=<a gallery workflow file>`. Checked
// again here; the download and the install review are the same as for a pasted link.
const handed = new URLSearchParams(location.search).get("add");
if (handed) {
  const url = new URL(location.href);
  url.searchParams.delete("add");
  history.replaceState(null, "", url);
  if (underGallery(handed, galleryConfig())) {
    addDetails.open = true;
    void addBox.addUrl(handed, "the app gallery");
  }
}
