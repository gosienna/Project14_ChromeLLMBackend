// Workflows home: every saved workflow, with New, Open (each in its own tab), Duplicate,
// Export, Delete and Import.

import { fmtTime, h } from "./dom";
import { modeTabs } from "./modes";
import { inPanel, panelHref } from "./embed";
import { emptyWorkflow, type Workflow } from "./workflow/model";
import { downloadWorkflow, readWorkflowFile } from "./workflow/files";
import { deleteWorkflow, duplicateWorkflow, listWorkflows, onWorkflowChange, saveWorkflow } from "./workflow/store";

const app = document.getElementById("app")!;
const list = h("div", { class: "wf-list" });
const note = h("p", { class: "small", role: "status" });

const flash = (text: string, error = false) => {
  note.textContent = text;
  note.classList.toggle("warn-text", error);
};

export async function openWorkflow(id: string) {
  // In the Chrome side panel the workflow opens in the same frame; its Open in window button moves it out.
  if (inPanel()) {
    location.href = panelHref(`workflow.html?id=${encodeURIComponent(id)}`);
    return;
  }
  await chrome.tabs.create({ url: chrome.runtime.getURL(`ui/workflow.html?id=${encodeURIComponent(id)}`) });
}

async function create() {
  const wf = await saveWorkflow(emptyWorkflow());
  await render();
  await openWorkflow(wf.id);
}

const fileInput = h("input", { type: "file", accept: ".json,application/json", hidden: true, onchange: async () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (!file) return;
  try {
    const wf = await readWorkflowFile(file);
    await saveWorkflow(wf);
    flash(`Imported "${wf.name}". Its scripts run only after you review them and click Allow scripts.`);
    await render();
    // On its canvas the backend check asks to turn on the LLM backends it needs (or use defaults).
    await openWorkflow(wf.id);
  } catch (e) {
    flash(`Import failed: ${(e as Error).message}`, true);
  }
} });

function card(wf: Workflow) {
  const components = wf.globals.length + wf.blocks.reduce((n, s) => n + s.components.length, 0);
  return h("article", { class: "card wf-card" },
    h("div", { class: "row" },
      h("h2", {}, h("a", { href: `workflow.html?id=${encodeURIComponent(wf.id)}`, onclick: (e: Event) => {
        e.preventDefault();
        void openWorkflow(wf.id);
      } }, wf.name)),
      wf.untrusted ? h("span", { class: "small warn-text" }, "imported · scripts not allowed yet") : ""),
    wf.description ? h("p", { class: "small" }, wf.description) : "",
    h("p", { class: "small muted" }, `${wf.blocks.length} block${wf.blocks.length === 1 ? "" : "s"} · ${components} component${components === 1 ? "" : "s"} · updated ${fmtTime(wf.updatedAt)}`),
    h("div", { class: "row" },
      h("button", { type: "button", class: "primary", onclick: () => void openWorkflow(wf.id) }, "Open"),
      h("button", { type: "button", onclick: async () => {
        await duplicateWorkflow(wf.id);
        await render();
      } }, "Duplicate"),
      h("button", { type: "button", onclick: () => downloadWorkflow(wf) }, "Export"),
      h("button", { type: "button", class: "danger", onclick: async (e: Event) => {
        const btn = e.currentTarget as HTMLButtonElement;
        // Two clicks, no modal dialog.
        if (btn.dataset.armed !== "1") {
          btn.dataset.armed = "1";
          btn.textContent = "Click again to delete";
          setTimeout(() => {
            btn.dataset.armed = "";
            btn.textContent = "Delete";
          }, 4000);
          return;
        }
        await deleteWorkflow(wf.id);
        flash(`Deleted "${wf.name}".`);
        await render();
      } }, "Delete")));
}

async function render() {
  const all = await listWorkflows();
  list.replaceChildren(...(all.length ? all.map(card) : [h("p", { class: "muted" }, "No workflows yet. Create one, or import a .workflow.json file someone shared.")]));
}

app.append(
  h("header", { class: "stack" },
    h("div", { class: "row" }, modeTabs("workflows"), h("span", { class: "pg-spacer" }), h("a", { href: "options.html", class: "small panel-hide" }, "Settings")),
    h("h1", {}, "Workflows"),
    h("p", { class: "muted small" },
      "A workflow is a canvas of blocks. Each block has its own scripts, datasets, HTML and CSS, and can open tabs, use the browser tools and call the LLM; global components are shared by every block. Build them by chatting with the model, run them, and export them as one file to share."),
    h("div", { class: "row" },
      h("button", { type: "button", class: "primary", onclick: () => void create() }, "New workflow"),
      h("button", { type: "button", onclick: () => fileInput.click() }, "Import…"),
      fileInput),
    note),
  list,
);

onWorkflowChange(() => void render());
render().catch((e) => flash(String(e), true));
