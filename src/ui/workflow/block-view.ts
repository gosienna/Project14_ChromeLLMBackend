// A block in a browser tab of its own (ui/workflow.html?id=<workflow>&block=<block>[&req=<run>]):
// the block's UI (its frame, or its I/O card) full size, with Run / Stop, its logs, and moves back
// to the workflow tab's canvas or side panel. The tab runs the block itself (its own Runtime and
// BlockRunner), so it keeps running when the workflow tab closes; closing this tab stops it.
// Opened by the workflow tab for a run (`req`), it says it is ready and runs what it is asked
// (presence.ts). Its saves merge with the workflow tab's (sync.ts).

import { h } from "../dom";
import { editWorkflow, panelHref } from "../embed";
import { appIcon } from "./app-meta";
import { backendOptions, LlmClient, type BackendOption } from "../llm-client";
import { seedBuiltins } from "../tools/registry";
import { FrameLayer } from "./blocks";
import { IoCard } from "./io-card";
import { autoRuns, blockEntry, blockMode, blockUi, LOCATION_LABEL, type Block, type BlockLocation, type Workflow } from "./model";
import { activeModulesWithCode } from "./modules";
import { cardHost, confirmModal, fallbackBackend } from "./page-common";
import { rolesButton } from "./llm-roles";
import { gatherFacts, missingBackends } from "./backend-check";
import { statusText } from "../../shared/backend-status";
import { setupControls } from "../backend-setup";
import { claimBlock, Presence, workflowTabUrl } from "./presence";
import { Runtime, type BlockState } from "./runtime";
import { getWorkflow, onWorkflowChange, TAB_ID } from "./store";
import { WorkflowSync } from "./sync";
import { onFolderChange, startFolderSync } from "./folder-sync";

const app = document.getElementById("app")!;
const params = new URLSearchParams(location.search);
const wfId = params.get("id") ?? "";
const blockId = params.get("block") ?? "";
const req = params.get("req");
const pageTab = params.get("pageTab") === "1";
/**
 * Opened from My apps (`app=1`): the app's face. A slim header (back to My apps, the app's name,
 * Run / Stop, Edit), no moves or logs, and it starts by itself: the tile's Run was the click.
 */
const appMode = params.get("app") === "1";

let wf: Workflow;
let backends: BackendOption[] = [];
let state: BlockState = "idle";
let logs: string[] = [];
const client = new LlmClient();
const layer = new FrameLayer();

const saveState = h("span", { class: "small muted", role: "status" });
const note = h("p", { class: "small wf-block-note", role: "status" });
const titleEl = h("strong", { class: "wf-block-view-title" });
const stateEl = h("span", { class: "wf-badge" });
const actions = h("div", { class: "row" });
const banner = h("div", { class: "warn", hidden: true });
/** Backends this block names that can't run here (fixed in the workflow tab's backend check). */
const backendNote = h("div", { class: "small warn-text wf-block-note wf-backend-note", hidden: true });

/** Backends this block names that can't run here, each with its setup (Turn on, an API key field). */
async function updateBackendNote() {
  const b = block();
  const facts = await gatherFacts(backends);
  const missing = b ? missingBackends(wf, facts, new Set([b.id])) : [];
  backendNote.hidden = !missing.length;
  const note = h("span", { class: "small pg-note", role: "status" });
  backendNote.replaceChildren(
    h("p", {}, missing.length === 1 ? "This app needs a model that isn't ready here, so its LLM calls will fail until you set it up:" : "This app needs models that aren't ready here, so its LLM calls will fail until you set them up:"),
    ...missing.map((m) => h("div", { class: "row", "data-backend": m.id },
      h("code", {}, m.id),
      h("span", {}, statusText(m.id, m.status, facts)),
      ...setupControls(m.id, m.status, facts.settings, note, refreshBackends))),
    note,
    h("p", { class: "muted" }, "Or ", h("a", { href: workflowTabUrl(wfId) }, "use your default model instead"), " (in the editor)."));
}

async function refreshBackends() {
  backends = await backendOptions(client, { all: true });
  await updateBackendNote();
}
const slot = h("div", { class: "wf-block-view-slot" });
const cardBox = h("div", { class: "wf-block-view-card" });
const statusEl = h("p", { class: "small muted" });
const errorsEl = h("pre", { class: "small warn-text wf-run-error", hidden: true });
const logsList = h("pre", { class: "small wf-block-logs" });
const logsBox = h("details", { class: "wf-block-logs-box" }, h("summary", { class: "small muted" }, "Logs"), logsList);
let card: IoCard | null = null;
let sync: WorkflowSync;
let presence: Presence;
let runtime: Runtime;

const block = (): Block | undefined => wf?.blocks.find((b) => b.id === blockId);

function flash(text: string, error = false) {
  note.textContent = text;
  note.classList.toggle("warn-text", error);
  if (text) setTimeout(() => note.textContent === text && (note.textContent = ""), 6000);
}

function commit() {
  sync.schedule();
  runtime.runner.changed();
  render();
}

function render() {
  const b = block();
  if (!b) {
    runtime?.stop();
    app.replaceChildren(h("div", { class: "options" }, h("p", { class: "warn" }, "This block is no longer in the app."), h("a", { href: workflowTabUrl(wfId) }, "Open the app")));
    return;
  }
  document.title = appMode ? wf.name : `${b.title} · ${wf.name}`;
  titleEl.textContent = appMode ? wf.name || "Untitled app" : b.title;
  const live = blockMode(b) === "live";
  const frame = runtime.runner.get(b.id);
  const running = state !== "idle";
  stateEl.textContent = state === "waiting" ? "waiting for you" : state === "live" ? "live" : running ? "running" : b.lastRun ? `last run: ${b.lastRun.status}` : "not run";
  stateEl.className = `wf-badge wf-status-${running ? state : (b.lastRun?.status ?? "none")}`;
  const moveBtn = (loc: BlockLocation) => h("button", { type: "button", title: `Stop it here and run it in the editor tab's ${loc === "canvas" ? "canvas" : "side panel"} (it restarts)`, onclick: () => void moveTo(loc) }, `To ${LOCATION_LABEL[loc].toLowerCase()}`);
  const runStop = running
    ? h("button", { type: "button", class: "danger", onclick: () => runtime.stopBlock(b.id) }, "Stop")
    : h("button", { type: "button", class: "primary", disabled: !blockEntry(b) || !!wf.untrusted, onclick: () => void run() }, live ? "Start" : appMode && b.lastRun ? "Run again" : "Run");
  // In the side panel the canvas opens in the Workflows view: the My apps view shows only My apps and its apps.
  if (appMode) actions.replaceChildren(runStop, h("a", { href: `workflow.html?id=${encodeURIComponent(wfId)}`, class: "small", onclick: (e: Event) => {
    e.preventDefault();
    void editWorkflow(wfId);
  } }, "Edit"));
  else actions.replaceChildren(
    runStop,
    moveBtn("canvas"),
    moveBtn("panel"),
    rolesButton({ wf: () => wf, options: () => backends, fallback: () => fallbackBackend(backends), commit }, b.id, "tab"));
  banner.hidden = !wf.untrusted;
  banner.textContent = !wf.untrusted ? "" : appMode
    ? "This app isn't installed yet: go back to My apps and review it first."
    : "This app was imported: nothing runs until its scripts are allowed in the editor tab (Chat tab → Allow scripts).";
  const showFrame = !!frame && frame.kind === "html" && blockUi(b) === "custom";
  slot.hidden = !showFrame;
  if (!card) card = new IoCard(cardHost(() => wf, commit), b.id);
  // Typing in the card: update values only (rebuilding would drop the focus).
  card.update();
  const showCard = !showFrame && !card.empty;
  if (showCard && card.element.parentElement !== cardBox) cardBox.replaceChildren(card.element);
  cardBox.hidden = !showCard;
  statusEl.textContent = showFrame || showCard ? "" : !blockEntry(b) ? "Nothing to run yet: give the block a main.js or an index.html in the editor tab." : running ? "Running (it has no UI and no inputs or outputs)." : hasOwnUi(b) ? "Run it to show its UI." : "No inputs or outputs: give it variables with io input / output in the editor tab.";
  const errs = frame?.errors ?? [];
  errorsEl.hidden = !errs.length;
  errorsEl.textContent = errs.slice(-3).join("\n");
  logsList.textContent = logs.slice(-200).join("\n");
  layer.place(b.id, showFrame ? slot : null);
}

const hasOwnUi = (b: Block) => blockEntry(b)?.kind === "html" && blockUi(b) === "custom";

async function run(input: { value: unknown } | undefined = pageTab ? { value: { pageTab: true } } : undefined) {
  try {
    const r = await runtime.run(blockId, undefined, input ? { input } : {});
    const b = block();
    if (b && blockMode(b) === "live") flash(r.record.status === "ok" ? "Started: it runs until you stop it or close this tab." : `It didn't start: ${r.record.error ?? ""}`, r.record.status !== "ok");
    else flash(r.record.status === "ok" ? "Finished." : `${r.record.status}: ${r.record.error ?? ""}`, r.record.status === "error");
    return r;
  } catch (e) {
    flash((e as Error).message, true);
    throw e;
  } finally {
    render();
  }
}

/** Stop it here and run it in the workflow tab (which opens if it isn't open). */
async function moveTo(loc: BlockLocation) {
  const b = block();
  if (!b) return;
  const target = await presence.findWorkflowPage();
  const input = runtime.inputFor(b);
  runtime.stop();
  // Its frame ends and its lock goes with it.
  await new Promise((r) => setTimeout(r, 100));
  if (target) {
    presence.request(target, b.id, input, loc).catch(() => {});
  } else {
    await chrome.tabs.create({ url: workflowTabUrl(wfId, { block: b.id, location: loc }) });
  }
  await sync.flush();
  // Give the message a moment to leave, then close this tab.
  setTimeout(() => {
    void chrome.tabs.getCurrent().then((t) => {
      if (t?.id !== undefined) void chrome.tabs.remove(t.id);
    });
  }, 200);
}

async function start() {
  if (!wfId || !blockId) throw new Error("No app or block in the address");
  const loaded = await getWorkflow(wfId);
  if (!loaded) throw new Error("This app doesn't exist (it may have been deleted)");
  wf = loaded;
  if (!block()) throw new Error("This block is no longer in the app");
  sync = new WorkflowSync(wf, {
    status: (text, error) => {
      saveState.textContent = text;
      saveState.classList.toggle("warn-text", error);
    },
    adopted: () => {
      runtime.runner.changed();
      render();
      void updateBackendNote();
    },
  });
  await seedBuiltins();
  backends = await backendOptions(client, { all: true });
  runtime = new Runtime(
    {
      get: () => wf,
      commit,
      client,
      fallbackBackend: () => fallbackBackend(backends),
      modules: () => activeModulesWithCode(wf).catch(() => []),
      confirmTool: (rec, args) => (autoRuns(wf) ? Promise.resolve(true) : confirmModal(rec.name, args, block()?.title ?? "a block")),
      onLog: (_id, line) => {
        logs.push(line);
        logs = logs.slice(-500);
        logsList.textContent = logs.slice(-200).join("\n");
      },
      onState: (id, s) => {
        state = s;
        if (s === "running" || s === "live") logs = [];
        presence.announce({ block: id, state: s, location: "tab" });
        render();
      },
      framesChanged: () => render(),
      claim: (id, waitMs) => claimBlock(wf.id, id, waitMs),
    },
    layer.element,
  );
  presence = new Presence(wf.id, {
    view: "block",
    local: () => runtime.claimed.map((id) => ({ block: id, location: "tab" as const, state: state === "idle" ? "running" : state })),
    run: async (id, input) => {
      if (id !== blockId) throw new Error("This tab runs another block");
      return run({ value: input });
    },
    stop: (id) => {
      if (!id || id === blockId) runtime.stop();
    },
    changed: () => {},
  });
  onWorkflowChange((c) => {
    if (c.id !== wf.id || c.source === TAB_ID) return;
    if (c.deleted) {
      runtime.stop();
      app.replaceChildren(h("p", { class: "warn" }, "This app was deleted."));
      return;
    }
    void sync.pull();
  });
  // Workspace folders: sync from here too; when this block's files change on disk, run it again.
  startFolderSync();
  onFolderChange(wf.id, (blocks, o) => {
    void sync.pull().then(() => {
      if (!o.hotReload || wf.untrusted || !blocks.includes(blockId) || !runtime.runner.get(blockId)?.running) return;
      runtime.stopBlock(blockId);
      void run();
    });
  });
  addEventListener("pagehide", () => {
    runtime.stop();
    void sync.flush();
    presence.dispose();
  });
  app.classList.add("wf-block-view");
  if (appMode) {
    app.classList.add("wf-app-view");
    logsBox.hidden = true;
  }
  app.append(
    h("header", { class: "wf-head row" },
      appMode
        ? h("a", { href: panelHref("apps.html"), class: "small", title: "Back to My apps" }, "← My apps")
        : h("a", { href: workflowTabUrl(wfId), class: "small", title: "Open the app" }, `← ${wf.name}`),
      appMode ? h("span", { class: "wf-app-icon", "aria-hidden": "true" }, appIcon(wf)) : null,
      titleEl,
      stateEl,
      saveState,
      h("span", { class: "pg-spacer" }),
      actions),
    banner,
    backendNote,
    note,
    h("div", { class: "wf-block-view-body" }, statusEl, errorsEl, cardBox, slot, logsBox),
    layer.element,
  );
  render();
  void updateBackendNote();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") void refreshBackends();
  });
  chrome.permissions.onAdded.addListener(() => void refreshBackends());
  // My apps: the tile's Run click starts it (only an allowed workflow; a block another page runs
  // is said so by run()).
  const b = block();
  if ((appMode || pageTab) && !req && b && blockEntry(b) && !wf.untrusted) void run().catch(() => {});
  // Opened for a run: say so; the workflow tab sends what to run.
  if (req) {
    presence.ready(blockId, req);
    // A reload shouldn't answer the same request again.
    const url = new URL(location.href);
    url.searchParams.delete("req");
    history.replaceState(null, "", url);
  }
}

start().catch((e) => app.replaceChildren(h("div", { class: "options" }, h("p", { class: "warn" }, String((e as Error).message ?? e)), h("a", { href: workflowTabUrl(wfId) }, "← The app"))));
