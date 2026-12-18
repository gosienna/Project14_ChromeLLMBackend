// First-run setup, opened by the worker when the extension is installed (and from Settings →
// Setup guide). Three steps for people who just want to use it: pick a model, open the side
// panel, add a workflow. Nothing here changes a trust rule: an imported workflow comes in
// `untrusted` like any other import and is reviewed on its canvas.

import { CATALOG, findModel, type DeviceCaps } from "../shared/catalog";
import type { HostStatus } from "../shared/host-protocol";
import { fmtDownload, recommendModel, type Recommendation } from "../shared/onboarding";
import { effectiveMaxContext, getSettings, saveSettings } from "../shared/settings";
import { h, send } from "./dom";
import { readWorkflowFile } from "./workflow/files";
import { saveWorkflow } from "./workflow/store";

const app = document.getElementById("app")!;
const NO_CAPS: DeviceCaps = { webgpu: false, maxBufferMB: 0, jspi: false, mem64: false };

const step = (n: number, title: string, ...body: Array<Node | string | null>) =>
  h("section", { class: "card welcome-step" }, h("h2", {}, h("span", { class: "welcome-num", "aria-hidden": "true" }, String(n)), title), ...body);

const open = (page: string) => void chrome.tabs.create({ url: chrome.runtime.getURL(`ui/${page}`) });

// ---- 1. Model ------------------------------------------------------------------

async function modelStep(): Promise<HTMLElement> {
  const status = await send<HostStatus>({ type: "admin", admin: { op: "status" } }).catch(() => null);
  const caps = status?.caps ?? NO_CAPS;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  let rec: Recommendation | null = null;
  try {
    rec = recommendModel(caps, memory);
  } catch {
    // No local model runs here: the cloud option below is the way in.
  }
  const settings = await getSettings();
  const downloaded = new Set((status?.downloaded ?? []).map((k) => k.split(":")[1]));
  const current = findModel(settings.local.modelId);
  const ready = current && downloaded.has(current.id) ? current : null;

  const msg = h("p", { class: "small", role: "status" });
  const bar = h("progress", { max: 1, value: 0, hidden: true });

  const useModel = async (id: string, btn: HTMLButtonElement, download: boolean) => {
    const model = findModel(id)!;
    const s = await getSettings();
    s.local.modelId = id;
    await saveSettings(s);
    if (!download) {
      msg.textContent = `${model.name} is set as your local model.`;
      return;
    }
    btn.disabled = true;
    bar.hidden = false;
    msg.textContent = `Downloading ${model.name} (${fmtDownload(model.sizeMB)}). You can keep using Chrome; this page shows when it's ready.`;
    const listener = (m: { type?: string; loaded?: number }) => {
      if (m.type === "download-progress" && typeof m.loaded === "number") bar.value = m.loaded;
    };
    chrome.runtime.onMessage.addListener(listener);
    try {
      await send({ type: "admin", admin: { op: "download", model, engine: s.local.enginePin[id] ?? "auto", maxContext: effectiveMaxContext(s.limits) } });
      msg.textContent = `${model.name} is ready. It runs on this computer; your prompts don't leave it.`;
      btn.textContent = "Ready ✓";
    } catch (e) {
      msg.textContent = `The download didn't finish: ${(e as Error).message}. You can try again, or pick another model in Settings.`;
      btn.disabled = false;
    } finally {
      chrome.runtime.onMessage.removeListener(listener);
      bar.hidden = true;
    }
  };

  const recBox = rec
    ? h("div", { class: "welcome-choice" },
        h("div", {},
          h("strong", {}, rec.model.name), " ",
          h("span", { class: "muted small" }, `· ${fmtDownload(rec.model.sizeMB)} download · runs on this computer`),
          h("p", { class: "small muted" }, rec.why)),
        h("button", { type: "button", class: "primary", onclick: (e: Event) => void useModel(rec!.model.id, e.currentTarget as HTMLButtonElement, true) },
          downloaded.has(rec.model.id) ? "Use this model" : "Download"))
    : h("p", { class: "small" }, "No local model can run on this device. Use a cloud provider with your own API key instead.");

  // Chrome's built-in model needs no download where Chrome offers it.
  const nano = status?.nano ? CATALOG.find((m) => m.nano) : undefined;
  const nanoBox = nano
    ? h("div", { class: "welcome-choice" },
        h("div", {}, h("strong", {}, nano.name), " ", h("span", { class: "muted small" }, "· built into Chrome · no download")),
        h("button", { type: "button", onclick: (e: Event) => void useModel(nano.id, e.currentTarget as HTMLButtonElement, false) }, "Use Chrome's model"))
    : null;

  return step(1, "Pick a model",
    h("p", { class: "muted" }, "The extension answers with a model on your computer, or with a cloud model using your own API key."),
    ready ? h("p", { class: "small" }, `Already set up: ${ready.name} is downloaded and selected.`) : null,
    recBox,
    nanoBox,
    h("div", { class: "row" },
      h("button", { type: "button", onclick: () => open("options.html#backends") }, "Use an API key instead…"),
      h("button", { type: "button", onclick: () => open("options.html#backends") }, "See all models…")),
    bar, msg);
}

// ---- 2. Side panel ---------------------------------------------------------------

function panelStep(): HTMLElement {
  const msg = h("p", { class: "small muted", role: "status" });
  return step(2, "Open the side panel",
    h("p", { class: "muted" }, "Everything lives in Chrome's side panel. Next time, click the extension's toolbar icon (pin it from the puzzle-piece menu so it stays visible)."),
    h("div", { class: "row" },
      h("button", { type: "button", class: "primary", onclick: async () => {
        try {
          const win = await chrome.windows.getCurrent();
          await chrome.sidePanel.open({ windowId: win.id! });
        } catch (e) {
          msg.textContent = `Chrome didn't open the panel (${(e as Error).message}). Click the toolbar icon instead.`;
        }
      } }, "Open side panel")),
    msg);
}

// ---- 3. Workflow -----------------------------------------------------------------

function workflowStep(): HTMLElement {
  const msg = h("p", { class: "small", role: "status" });
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const wf = await saveWorkflow(await readWorkflowFile(file));
      msg.textContent = `Added "${wf.name}". Its page opens next: review it, then click Allow scripts to run it.`;
      open(`workflow.html?id=${encodeURIComponent(wf.id)}`);
    } catch (e) {
      msg.textContent = `That file couldn't be added: ${(e as Error).message}`;
    }
  };
  const input = h("input", { type: "file", accept: ".json,application/json", hidden: true, onchange: () => {
    const file = input.files?.[0];
    input.value = "";
    void importFile(file);
  } }) as HTMLInputElement;
  const drop = h("div", {
    class: "welcome-drop", tabindex: 0, role: "button", "aria-label": "Add a workflow file",
    onclick: () => input.click(),
    onkeydown: (e: Event) => { if ((e as KeyboardEvent).key === "Enter" || (e as KeyboardEvent).key === " ") { e.preventDefault(); input.click(); } },
    ondragover: (e: Event) => { e.preventDefault(); drop.classList.add("over"); },
    ondragleave: () => drop.classList.remove("over"),
    ondrop: (e: Event) => {
      e.preventDefault();
      drop.classList.remove("over");
      void importFile((e as DragEvent).dataTransfer?.files?.[0]);
    },
  }, h("strong", {}, "Drop a .workflow.json file here"), h("span", { class: "small muted" }, "or click to choose one"));
  return step(3, "Add a workflow",
    h("p", { class: "muted" }, "Workflows are small apps someone shared as a .workflow.json file. Scripts in a file you add don't run until you've looked at it and clicked Allow scripts."),
    drop, input,
    h("div", { class: "row" },
      h("button", { type: "button", onclick: () => open("drive.html") }, "Browse shared workflows (Google Drive)…"),
      h("button", { type: "button", onclick: () => open("workflows.html") }, "Build your own…")),
    msg);
}

// ---- Page ------------------------------------------------------------------------

async function render() {
  app.replaceChildren(
    h("header", {},
      h("h1", {}, "Welcome to Chrome LLM platform"),
      h("p", { class: "muted" }, "Three steps and you're ready. You can come back to this page from Settings → Setup guide.")),
    await modelStep(),
    panelStep(),
    workflowStep(),
    h("p", { class: "small muted" }, "Websites can use the model only after you allow each one, from the side panel's Site view. ", h("a", { href: "privacy.html" }, "Privacy")),
  );
}

render().catch((e) => app.append(h("p", { class: "warn" }, String(e))));
