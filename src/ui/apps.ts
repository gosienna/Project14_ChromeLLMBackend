// My apps: the side panel's home for people who use workflows rather than build them. One tile
// per workflow: Run opens its main block full size (block-view.ts with `app=1`); a workflow that
// came from a file or link and isn't allowed yet shows Review (the install review) instead.
// Edit opens the canvas. Adding goes through the Add-a-workflow box and its review.

import { galleryConfig, underGallery } from "../shared/gallery";
import { h } from "./dom";
import { inPanel, panelHref } from "./embed";
import { addWorkflowBox } from "./workflow/add-box";
import { appEntryBlock, appIcon } from "./workflow/app-meta";
import type { Workflow } from "./workflow/model";
import { reviewWorkflow } from "./workflow/review";
import { deleteWorkflow, listWorkflows, onWorkflowChange } from "./workflow/store";

const app = document.getElementById("app")!;
const grid = h("div", { class: "apps-grid" });

/** Go to an extension page: in this frame (the side panel) or this tab. */
const go = (href: string) => { location.href = panelHref(href); };

/** The app view: the workflow's main block, run full size. */
function runApp(wf: Workflow) {
  const block = appEntryBlock(wf);
  if (block) go(`workflow.html?id=${encodeURIComponent(wf.id)}&block=${encodeURIComponent(block.id)}&app=1`);
}

const editHref = (wf: Workflow) => `workflow.html?id=${encodeURIComponent(wf.id)}`;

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
        else if (choice === "inspect") go(editHref(wf));
      } }, "Review")
    : h("button", { type: "button", class: "primary", disabled: !entry, title: entry ? `Opens "${entry.title}"` : "It has no block to run", onclick: () => runApp(wf) }, "Run");
  return h("article", { class: "card apps-tile", "data-id": wf.id },
    h("div", { class: "apps-icon", "aria-hidden": "true" }, appIcon(wf)),
    h("div", { class: "apps-body" },
      h("h2", {}, wf.name || "Untitled workflow"),
      wf.description ? h("p", { class: "small muted apps-desc" }, wf.description) : null,
      wf.untrusted ? h("p", { class: "small warn-text" }, "Not installed yet: review what it uses first.") : !entry ? h("p", { class: "small muted" }, "Nothing to run: it has only page blocks or no code yet.") : null,
      h("div", { class: "row" },
        main,
        h("a", { href: panelHref(editHref(wf)), class: "small" }, "Edit"),
        h("span", { class: "pg-spacer" }),
        remove)));
}

async function render() {
  const all = await listWorkflows();
  grid.replaceChildren(...(all.length
    ? all.map(tile)
    : [h("p", { class: "muted" }, "No apps yet. Add a workflow someone shared with you below, or ", h("a", { href: "welcome.html", target: "_blank" }, "open the setup guide"), ".")]));
}

const addBox = addWorkflowBox({
  layout: "row",
  openWorkflow: (id) => go(editHref({ id } as Workflow)),
  openInstalled: async (id) => {
    const wf = (await listWorkflows()).find((w) => w.id === id);
    if (wf && appEntryBlock(wf)) runApp(wf);
    else go(editHref({ id } as Workflow));
  },
  openPage: (page) => go(page),
  changed: () => void render(),
});

app.append(
  h("header", {},
    h("h1", {}, "My apps"),
    h("p", { class: "small muted" }, "Workflows you added, ready to run. They run on this computer with the model you picked in Settings.")),
  grid,
  h("section", { class: "card apps-add" },
    h("h2", {}, "Add an app"),
    addBox),
  h("p", { class: "small muted" }, h("a", { href: panelHref("workflows.html") }, "Build or edit workflows"), inPanel() ? "" : " · ", inPanel() ? "" : h("a", { href: "options.html" }, "Settings")),
);

onWorkflowChange(() => void render());
render().catch((e) => app.append(h("p", { class: "warn" }, String(e))));

// The gallery handoff: the worker opened this tab with `add=<a gallery workflow file>`. Checked
// again here; the download and the install review are the same as for a pasted link.
const handed = new URLSearchParams(location.search).get("add");
if (handed) {
  const url = new URL(location.href);
  url.searchParams.delete("add");
  history.replaceState(null, "", url);
  if (underGallery(handed, galleryConfig())) void addBox.addUrl(handed, "the workflow gallery");
}
