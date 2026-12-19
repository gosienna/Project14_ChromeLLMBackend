// My apps: the side panel's home for people who use workflows rather than build them. One tile
// per workflow: Run opens its main block full size (block-view.ts with `app=1`); a workflow that
// came from a file or link and isn't allowed yet shows Review (the install review) instead.
// Edit opens the canvas. Adding goes through the Add-a-workflow box and its review.

import { galleryConfig, underGallery } from "../shared/gallery";
import { describeMatches, effectiveMatches, permissionOrigins } from "../shared/page-blocks";
import { sharedAppsSection } from "./apps-shared";
import { h } from "./dom";
import { editWorkflow, inPanel, panelHref, showPanelView } from "./embed";
import { getSettings } from "../shared/settings";
import { addWorkflowBox } from "./workflow/add-box";
import { appEntryBlock, appIcon } from "./workflow/app-meta";
import { blockEntry, blockLocation, type Block, type Workflow } from "./workflow/model";
import { reviewWorkflow } from "./workflow/review";
import { onAnyFolderChange, startFolderSync } from "./workflow/folder-sync";
import { deleteWorkflow, getWorkflow, listWorkflows, onWorkflowChange, saveMerged } from "./workflow/store";

const app = document.getElementById("app")!;
const grid = h("div", { class: "apps-grid" });
/** Where the Shared apps section goes, once it knows whether this build has built-in repos. */
const sharedSlot = h("div", { hidden: true });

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

/** The Workflows list: the side panel's Workflows view in developer mode, else a tab. */
function openWorkflows() {
  if (!inPanel()) return void (location.href = "workflows.html");
  void getSettings().then((s) => (s.developerMode ? showPanelView("workflows") : leave("workflows.html")));
}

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

function tile(wf: Workflow): HTMLElement {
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
      wf.untrusted ? h("p", { class: "small warn-text" }, "Not installed yet: review what it uses first.") : !entry && !pageBlocksOf(wf).length ? h("p", { class: "small muted" }, "Nothing to run: it has no code yet.") : null,
      pageRows(wf),
      h("div", { class: "row" },
        main,
        h("a", { href: editHref(wf), class: "small", title: inPanel() ? "Opens it in the Build view (a browser tab without developer mode)" : "", onclick: (e: Event) => { e.preventDefault(); void editWorkflow(wf.id); } }, "Edit"),
        h("span", { class: "pg-spacer" }),
        remove)));
}

/** The workflows as last listed, for the Shared apps section's Added / Update. */
let workflows: Workflow[] = [];

async function render() {
  const all = (workflows = await listWorkflows());
  grid.replaceChildren(...(all.length
    ? all.map(tile)
    : [h("p", { class: "muted" }, "No apps yet. Add an app someone shared with you below, or ", h("a", { href: "welcome.html", target: "_blank" }, "open the setup guide"), ".")]));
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

app.append(
  h("header", {},
    h("h1", {}, "My apps"),
    h("p", { class: "small muted" }, "Apps you added, ready to run. They run on this computer with the model you picked in Settings.")),
  grid,
  sharedSlot,
  h("section", { class: "card apps-add" },
    h("h2", {}, "Add an app"),
    addBox),
  h("p", { class: "small muted" }, h("a", { href: "workflows.html", onclick: (e: Event) => { e.preventDefault(); openWorkflows(); } }, "Build or edit apps"), inPanel() ? "" : " · ", inPanel() ? "" : h("a", { href: "options.html" }, "Settings")),
);

let shared: Awaited<ReturnType<typeof sharedAppsSection>> = null;
const renderAll = async () => {
  await render();
  await shared?.render();
};

onWorkflowChange(() => void renderAll());
// Linked workspace folders stay in step while My apps is open too (the side panel's first view).
onAnyFolderChange(() => void renderAll());
startFolderSync();
render()
  .then(() => sharedAppsSection({ workflows: () => workflows, run: runApp, edit: (id) => void editWorkflow(id), changed: render }))
  .then((s) => {
    shared = s;
    if (s) sharedSlot.replaceWith(s.el);
  })
  .catch((e) => app.append(h("p", { class: "warn" }, String(e))));

// The gallery handoff: the worker opened this tab with `add=<a gallery workflow file>`. Checked
// again here; the download and the install review are the same as for a pasted link.
const handed = new URLSearchParams(location.search).get("add");
if (handed) {
  const url = new URL(location.href);
  url.searchParams.delete("add");
  history.replaceState(null, "", url);
  if (underGallery(handed, galleryConfig())) void addBox.addUrl(handed, "the app gallery");
}
