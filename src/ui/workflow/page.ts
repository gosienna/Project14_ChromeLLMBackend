// The workflow tab (ui/workflow.html?id=…[&run=<block>&in=<location>]): one workflow's infinite
// canvas of blocks with the side panel (chat, components, data, run, app, tools). Each block runs in
// one location: under its node on the canvas, in the side panel's App tab, or in a browser tab of
// its own (block-view.ts). Frames of blocks running here live in one layer (FrameLayer) and are laid
// over the canvas slot or the App tab, so they move between the two without reloading; a block in
// its own tab runs there, and this page sees it through presence.ts. Talks to the router over the
// same port as the playground; tools and blocks run from this page.

import { h, send as uiSend } from "../dom";
import { backendOptions, LlmClient, type BackendOption } from "../llm-client";
import { AGENT_STATUS_KEY } from "../../shared/agents";
import { PROVIDER_MODELS_KEY } from "../../shared/provider-models";
import { backendCheckModal, checkOpen, gatherFacts, missingBackends } from "./backend-check";
import { modeTabs } from "../modes";
import { inPanel, panelHref, unpanelledUrl } from "../embed";
import { ToolsPanel } from "../playground/tools-panel";
import { registryEvents, seedBuiltins } from "../tools/registry";
import type { RunOptions } from "../tools/run";
import { describeWorkflow, type WorkflowHost } from "../tools/workflow";
import { FrameLayer } from "./blocks";
import { Canvas, type NodeInfo } from "./canvas";
import { WorkflowChat } from "./chat";
import { ChatTab } from "./chat-tab";
import { deleteFile, putBlobs } from "./data-files";
import { downloadBlock, downloadWorkflow, readBlockFile } from "./files";
import { IoCard } from "./io-card";
import {
  addEdge,
  addBlock,
  allFiles,
  autoRuns,
  blockEntry,
  blockLocation,
  blockMode,
  blockUi,
  clampUiSize,
  DEFAULT_UI_SIZE,
  GLOBAL,
  insertImportedBlocks,
  isRunLocation,
  removeEdge,
  removeBlock,
  resolveLlm,
  CHAT_ROLE,
  scopeLabel,
  type BlockLocation,
  type Scope,
  type UiSize,
  type Workflow,
} from "./model";
import { SidePanel } from "./panel";
import { cardHost as makeCardHost, confirmModal, fallbackBackend as pickBackend, pageAccessModal } from "./page-common";
import { effectiveMatches, permissionOrigins } from "../../shared/page-blocks";
import { claimBlock, Presence } from "./presence";
import { Runtime, type BlockState, type RemoteBlocks } from "./runtime";
import { deleteFileBlobs, getFileBlob, getWorkflow, onWorkflowChange, TAB_ID } from "./store";
import { WorkflowSync } from "./sync";
import { listModules, onModulesChange } from "../../shared/module-store";
import { describeModules, type BankModule } from "../../shared/modules";
import { activeModuleTools, activeModulesWithCode } from "./modules";
import { TestRunner, type TestOptions, type TestReport } from "./testing";
import { BLOCK_API } from "./block-api";
import { onFolderChange, onWorkspaceStatus, reportTests, startFolderSync } from "./folder-sync";
import { folderTag, saveToWorkspaceFlow, workspaceNames } from "./folder-ui";
import { activeModules, blockSkills } from "./model";
import { listSkills, onSkillsChange } from "../../shared/skill-store";
import { skillIndex, skillScripts, type Skill } from "../../shared/skills";

const app = document.getElementById("app")!;
const params = new URLSearchParams(location.search);
const id = params.get("id") ?? "";

let wf: Workflow;
let scope: Scope = GLOBAL;
let backends: BackendOption[] = [];
/** The module bank without code, for the system prompt; refreshed when it changes. */
let bank: BankModule[] = [];
/** The skill bank, for block chats' prompts and skill tools; refreshed when it changes. */
let skillBank: Skill[] = [];
const states = new Map<string, BlockState>();
const liveLogs = new Map<string, string[]>();
/** Where this page shows the blocks it runs (or previews): the canvas or the side panel. */
const placements = new Map<string, BlockLocation>();
const client = new LlmClient();

// ---- Saving ---------------------------------------------------------------------

const saveState = h("span", { class: "small muted", role: "status" });
let sync: WorkflowSync;

// Save what's pending when the tab is hidden or closed.
addEventListener("pagehide", () => void sync?.flush());
document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && void sync?.flush());

/** File ids at the last commit: bytes of files that disappear (a block deleted, say) are deleted too. */
let fileIds = new Set<string>();

function dropOrphanBlobs() {
  const now = new Set(allFiles(wf).map(({ file }) => file.id));
  const gone = [...fileIds].filter((id) => !now.has(id));
  fileIds = now;
  if (gone.length) void deleteFileBlobs(wf.id, gone).catch(() => {});
}

// ---- Backend check: backends the workflow names that can't run here ---------------

const backendBanner = h("button", { type: "button", class: "small wf-backend-banner", hidden: true, title: "Turn them on, or use defaults", onclick: () => void openBackendCheck() });
const checkDeps = { wf: () => wf, commit: () => commit(), fallback: () => fallbackBackend(), options: () => backends };
let checkTimer: ReturnType<typeof setTimeout> | undefined;

/** Update the banner soon (edits, settings and permission changes; coalesced). */
function scheduleBackendCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => void updateBackendBanner(), 250);
}

async function updateBackendBanner() {
  if (!wf) return;
  const missing = missingBackends(wf, await gatherFacts(backends));
  backendBanner.hidden = !missing.length || checkOpen();
  backendBanner.textContent = `⚠ ${missing.length} LLM backend${missing.length === 1 ? "" : "s"} this app uses ${missing.length === 1 ? "isn't" : "aren't"} ready · Review`;
}

/** The dialog for the whole workflow, or for the blocks just imported. */
async function openBackendCheck(blocks?: Set<string>) {
  backendBanner.hidden = true;
  await backendCheckModal(checkDeps, blocks);
  scheduleBackendCheck();
}

/** After a workflow loads: the dialog if it was imported and not reviewed yet, else the banner. */
async function checkBackendsOnLoad() {
  const missing = missingBackends(wf, await gatherFacts(backends));
  if (missing.length && !wf.backendsReviewed) await openBackendCheck();
  else scheduleBackendCheck();
}

/** After any edit: save, tell running blocks what changed, redraw. */
function commit() {
  if (!wf.blocks.some((s) => s.id === scope)) scope = GLOBAL;
  document.title = `${wf.name} · App`;
  nameInput.value = wf.name;
  dropOrphanBlobs();
  sync.schedule();
  runtime.runner.changed();
  redraw();
  scheduleBackendCheck();
}

/**
 * Stop a block. A page block running on web pages is also switched off (Active on pages), or the
 * overlay would start it again on the next reload or URL. Run on the canvas or panel, it just stops.
 */
function stopBlock(blockId: string) {
  const block = wf.blocks.find((b) => b.id === blockId);
  const onPages = !!block && blockLocation(wf, block) === "page" && !runtime.runner.get(blockId);
  runtime.stopBlock(blockId);
  if (onPages) turnOffPage(blockId);
}

/** Switch a page block off for every page: its frames stop, and nothing starts it until the user switches it on. */
function turnOffPage(blockId: string) {
  const block = wf.blocks.find((b) => b.id === blockId);
  if (!block?.page?.enabled) return;
  delete block.page.enabled;
  commit();
}

/** Another page's changes came in (a block in its own tab wrote its outputs, say). */
function adopted() {
  if (!wf.blocks.some((s) => s.id === scope)) scope = GLOBAL;
  nameInput.value = wf.name;
  // Their files' bytes are theirs: only remember the ids.
  fileIds = new Set(allFiles(wf).map(({ file }) => file.id));
  runtime.runner.changed();
  redraw();
  scheduleBackendCheck();
}

// ---- Workspace folder ---------------------------------------------------------------

const folderBox = h("span", { class: "wf-folder" });
let workspaceNameMap = new Map<string, string>();

/** The header's folder tag: where the app is kept on disk, or Save to workspace when a workspace is linked. */
function showFolder() {
  const tag = folderTag(wf, workspaceNameMap);
  folderBox.replaceChildren(
    tag ?? (workspaceNameMap.size ? h("button", { type: "button", class: "small", title: "Write this app as a new folder of a linked workspace folder, and keep the two in step", onclick: () => void saveToWorkspaceFlow(wf, flash) }, "Save to workspace") : ""),
  );
  if (wf.folder?.missing && workspaceNameMap.size) folderBox.append(" ", h("button", { type: "button", class: "small", onclick: () => void saveToWorkspaceFlow(wf, flash) }, "Save to workspace"));
}

/** Its files changed on disk: the new code is merged in; running blocks start again; tests run if asked. */
function folderChanged(blocks: string[], o: { hotReload: boolean; runTests: boolean }) {
  void sync.pull().then(() => {
    if (wf.untrusted) return;
    if (o.hotReload) {
      for (const id of blocks) {
        const b = wf.blocks.find((x) => x.id === id);
        if (!b || blockLocation(wf, b) === "page" || !runtime.runner.get(id)?.running) continue;
        runtime.stopBlock(id);
        void runBlock(id);
      }
    }
    if (o.runTests && blocks.length && !testing) void runTests({ scope: GLOBAL }, true).catch(() => {});
  });
}

/** Redraw the canvas and the panel (no save). */
function redraw() {
  if (!wf) return;
  showFolder();
  canvas.render(wf, scope, shownStates(), nodeInfo);
  panel.render();
  chatTab.show();
  runButtons();
  placeFrames();
}

function select(next: Scope) {
  if (next === scope) return;
  scope = next;
  // A preview belongs to the block it was opened on.
  runtime.runner.stopPreviews();
  canvas.setSelected(scope);
  panel.scopeChanged();
  chat.show();
  placeFrames();
}

// ---- Backends -------------------------------------------------------------------

const fallbackBackend = () => pickBackend(backends);
/** What a scope's chat runs on: its chat role, else its backend. */
const backendFor = (s: Scope) => resolveLlm(wf, s, CHAT_ROLE, fallbackBackend());

// ---- Where blocks run ---------------------------------------------------------------

const layer = new FrameLayer();

/** States of blocks running here and in other pages (their tabs). */
function shownStates(): Map<string, BlockState> {
  const out = new Map(states);
  for (const [blockId, o] of presence.registry.entries()) out.set(blockId, o.state);
  return out;
}

/** Where a block runs now, if it runs: a location of this page, or another page. */
function whereRuns(blockId: string): { at: BlockLocation; elsewhere: boolean } | null {
  const owner = presence.owner(blockId);
  if (owner) return { at: owner.location, elsewhere: true };
  if (runtime.runner.get(blockId)) return { at: placements.get(blockId) ?? "panel", elsewhere: false };
  return null;
}

const hasIo = (blockId: string) => !!wf.blocks.find((b) => b.id === blockId)?.vars?.some((v) => v.io);

/** What a canvas node shows: where its block runs, and whether it has a UI area. */
function nodeInfo(blockId: string): NodeInfo {
  const where = whereRuns(blockId);
  if (where?.elsewhere) return { at: where.at, elsewhere: true, uiArea: false };
  const block = wf.blocks.find((b) => b.id === blockId);
  if (!block) return { uiArea: false };
  if (where) return { at: where.at, uiArea: where.at === "canvas" };
  // Not running: a card block that lives on the canvas shows its inputs there.
  return { uiArea: blockLocation(wf, block) === "canvas" && blockUi(block) === "card" && hasIo(blockId) };
}

/** I/O cards under canvas nodes, by block id (kept, so typing in one survives redraws). */
const canvasCards = new Map<string, IoCard>();

/**
 * Lay the frames of blocks running here over where they show (under their node, or the App tab
 * when that block is selected) and the canvas I/O cards over their nodes; the rest stay hidden (and
 * running).
 */
function placeFrames() {
  layer.clear();
  if (!wf) return;
  const full = panel.element.classList.contains("wf-app-full");
  const onCanvas = (slot: HTMLElement | undefined) => (slot && !full ? { slot, scale: canvas.zoom, clip: canvas.element } : null);
  for (const b of runtime.runner.list()) {
    const block = wf.blocks.find((x) => x.id === b.id);
    if (!block) continue;
    const at = placements.get(b.id) ?? "panel";
    const frameShown = b.kind === "html" && (blockUi(block) === "custom" || !b.running);
    if (at === "canvas") layer.place(b.id, frameShown ? onCanvas(canvas.uiSlot(b.id)) : null);
    else if (panel.appBlock === b.id) layer.place(b.id, panel.appSlot);
  }
  // Cards: blocks with a UI area on the canvas that show their card.
  const want = new Set<string>();
  for (const block of wf.blocks) {
    const slot = canvas.uiSlot(block.id);
    if (!slot) continue;
    const f = runtime.runner.get(block.id);
    if (f && f.kind === "html" && (blockUi(block) === "custom" || !f.running)) continue;
    want.add(block.id);
    let card = canvasCards.get(block.id);
    if (!card) canvasCards.set(block.id, (card = new IoCard(cardHost, block.id)));
    else card.update();
    layer.attach(`card:${block.id}`, card.element).classList.add("wf-canvas-card");
    layer.place(`card:${block.id}`, onCanvas(slot));
  }
  for (const [blockId] of canvasCards) {
    if (want.has(blockId)) continue;
    if (!wf.blocks.some((b) => b.id === blockId)) {
      canvasCards.delete(blockId);
      layer.detach(`card:${blockId}`);
    } else layer.place(`card:${blockId}`, null);
  }
}

// ---- Other pages --------------------------------------------------------------------

let presence: Presence;

/** The runtime's view of other pages: a block's own tab, or this workflow open twice. */
const remote: RemoteBlocks = {
  owner: (blockId) => presence.owner(blockId),
  request: (page, blockId, input) => presence.request(page, blockId, input),
  runInNewTab: (blockId, input, active) => presence.runInNewTab(blockId, input, active),
  stopAndWait: (blockId) => presence.stopAndWait(blockId),
  stopAll: () => presence.stopElsewhere(),
};

/** In the Chrome side panel: move this workflow to a screen-sized window (the panel can't be widened by the extension) or a tab. */
async function moveOutOfPanel(to: "window" | "tab") {
  // Stopped here first: the blocks' locks and the agent chat go now, so the new page can have them.
  runtime.stop();
  chatTab.close();
  await sync.flush();
  const url = unpanelledUrl();
  if (to === "tab") {
    await chrome.tabs.create({ url });
  } else {
    const scr = screen as Screen & { availLeft?: number; availTop?: number };
    await chrome.windows.create({ url, type: "normal", left: scr.availLeft ?? 0, top: scr.availTop ?? 0, width: scr.availWidth, height: scr.availHeight, focused: true });
  }
  // Not open in two places: the panel goes back to the list.
  location.href = panelHref("workflows.html");
}
const openInWindow = () => moveOutOfPanel("window");
// The side panel shell's Open in tab.
if (inPanel()) {
  addEventListener("message", (e) => {
    if (e.source === window.parent && e.origin === location.origin && (e.data as { type?: string })?.type === "panel:open-in-tab") void moveOutOfPanel("tab");
  });
}

async function focusTab(blockId: string) {
  if (!(await presence.focus(blockId))) flash("The block's tab isn't open any more.", true);
}

// ---- Tool prompts -----------------------------------------------------------------

function confirmTool(name: string, args: Record<string, unknown>, who: string): Promise<boolean> {
  // The panel shows the prompt; in full-size App view it is hidden, so the prompt goes over the page.
  return panel.element.classList.contains("wf-app-full") ? confirmModal(name, args, who) : panel.confirmTool(name, args, who);
}

// ---- Runtime --------------------------------------------------------------------

function resizeUi(blockId: string, size: Partial<UiSize>) {
  const block = wf.blocks.find((b) => b.id === blockId);
  if (!block) return;
  const next = clampUiSize(size, block.uiSize ?? DEFAULT_UI_SIZE);
  if (JSON.stringify(block.uiSize) === JSON.stringify(next)) return;
  block.uiSize = next;
  commit();
}

const runtime = new Runtime(
  {
    get: () => wf,
    commit,
    client,
    fallbackBackend,
    modules: () => activeModulesWithCode(wf).catch(() => []),
    confirmTool: (rec, args, blockId) => (autoRuns(wf) ? Promise.resolve(true) : confirmTool(rec.name, args, wf.blocks.find((s) => s.id === blockId)?.title ?? "a block")),
    onLog: (blockId, line) => {
      const logs = liveLogs.get(blockId) ?? [];
      logs.push(line);
      liveLogs.set(blockId, logs.slice(-500));
      panel.run.logged();
    },
    onState: (blockId, state) => {
      if (state === "idle") states.delete(blockId);
      else states.set(blockId, state);
      presence.announce({ block: blockId, state, location: placements.get(blockId) ?? "panel" });
      if (state === "idle" && !runtime.runner.get(blockId)) placements.delete(blockId);
      // A UI in the side panel waiting for the user: show it.
      if (state === "waiting" && (placements.get(blockId) ?? "panel") === "panel") revealApp(blockId);
      redraw();
    },
    framesChanged: () => redraw(),
    resizeUi,
    claim: (blockId, waitMs) => claimBlock(wf.id, blockId, waitMs),
    starting: (blockId) => void liveLogs.set(blockId, []),
    remote,
    place: (blockId, where) => {
      placements.set(blockId, where);
      // The App tab shows itself only when a UI waits for the user (onState "waiting").
      redraw();
    },
    placement: (blockId) => placements.get(blockId),
  },
  layer.element,
);

function flash(text: string, error = false) {
  panel.flash(text, error);
}

// Compare the finished turn so a multi-file edit asks once, after the code is ready.
// An explicit activation request during the turn already gave the user a choice.
const pageRequests = new Map<string, number>();
function watchPageUpdates() {
  const requests = new Map(pageRequests);
  const snapshot = (b: Workflow["blocks"][number]) => JSON.stringify([
    b.title, b.instruction, b.mode, b.ui, b.backend, b.llms, b.page, b.components, b.files,
  ]);
  const before = new Map(wf.blocks.filter((b) => b.location === "page").map((b) => [b.id, snapshot(b)]));
  return async () => {
    for (const { id } of wf.blocks) {
      const b = wf.blocks.find((block) => block.id === id);
      if (wf.untrusted || b?.location !== "page" || !b.page || b.page.enabled || !blockEntry(b)) continue;
      if (requests.get(id) !== pageRequests.get(id) || before.get(id) === snapshot(b)) continue;
      try {
        if (await switchOnPage(id, "") === "no-access") panel.flash("Site access wasn't granted. The block stays off.", true);
      } catch (error) {
        panel.flash((error as Error).message, true);
      }
    }
  };
}

/**
 * Ask the user to switch a page block on for web pages, in the extension's own dialog. `reason`: the
 * assistant's, when its chat asks; none when the user pressed Start.
 */
async function switchOnPage(blockId: string, reason?: string): Promise<"enabled" | "no-access" | "declined"> {
  const block = wf.blocks.find((b) => b.id === blockId);
  if (!block?.page) throw new Error("That block doesn't run on web pages");
  const matches = [...block.page.matches];
  pageRequests.set(blockId, (pageRequests.get(blockId) ?? 0) + 1);
  const answer = await pageAccessModal({ title: block.title, matches, origins: permissionOrigins(effectiveMatches(matches)), ...(reason === undefined ? { byUser: true } : { reason }) });
  if (answer !== "granted") return answer;
  // The workflow may have been replaced by a merge meanwhile; switch on only what the user saw.
  const now = wf.blocks.find((b) => b.id === blockId);
  if (wf.untrusted || now?.location !== "page" || !now.page || now.page.matches.join("\n") !== matches.join("\n")) throw new Error("The block's URL patterns changed while the user was asked: ask again");
  now.page.enabled = true;
  commit();
  return "enabled";
}

/** Why blocks' last starts failed, until they are started again. */
const problems = new Map<string, string>();

/** Whether the Chat tab is showing this block's error now: no need to say it twice. */
const errorShown = (blockId: string) => panel.currentTab === "chat" && (scope === GLOBAL || scope === blockId);

/** Run a block where it belongs (or at `where`, moving it there). */
async function runBlock(blockId: string, where?: BlockLocation) {
  problems.delete(blockId);
  panel.run.runAgain();
  try {
    const block = wf.blocks.find((b) => b.id === blockId);
    if (!block) return;
    // A page block that is off: ask to switch it on, instead of failing.
    if ((where ?? blockLocation(wf, block)) === "page" && block.page && !block.page.enabled && !wf.untrusted && !(!where && whereRuns(blockId))) {
      const answer = await switchOnPage(blockId);
      if (answer === "no-access") throw new Error("Chrome wasn't given access to the websites, so the block stays off. Test here runs it without a web page.");
      if (answer !== "enabled") return redraw();
      await sync.flush();
    }
    const live = blockMode(block) === "live";
    const moving = !!where && !!whereRuns(blockId);
    const r = await runtime.run(blockId, undefined, where ? { in: where } : {});
    if (!live) liveLogs.delete(blockId);
    const rec = r.record;
    if (rec.status === "error" && rec.error) problems.set(blockId, rec.error);
    // The Chat tab shows a failed block's error itself (run-bar.ts).
    if (rec.status === "error" && errorShown(blockId)) flash("");
    else if (moving && rec.status === "ok" && rec.ms === 0) flash(`Moved to the ${where === "canvas" ? "canvas" : "side panel"}.`);
    else if (live) flash(rec.status === "ok" ? "Block started: it runs until you stop it." : `The block didn't start: ${rec.error ?? ""}`, rec.status !== "ok");
    else flash(rec.status === "ok" ? "Block finished." : `Block ${rec.status}: ${rec.error ?? ""}`, rec.status === "error");
  } catch (e) {
    problems.set(blockId, (e as Error).message);
    flash(errorShown(blockId) ? "" : (e as Error).message, true);
  }
  redraw();
}

async function runAll() {
  try {
    panel.showRun();
    await runtime.runAll((block) => blockMode(block) === "once" && liveLogs.delete(block.id));
    const live = runtime.live.length + presence.registry.entries().filter(([, o]) => o.state === "live").length;
    flash(live ? `App run finished; ${live} live block${live > 1 ? "s keep" : " keeps"} running.` : "App run finished.");
  } catch (e) {
    flash((e as Error).message, true);
  }
  redraw();
}

function stopAll() {
  runtime.stop();
  redraw();
}

/** Select a block and show its App tab. */
function revealApp(blockId: string) {
  if (scope !== blockId) {
    scope = blockId;
    canvas.setSelected(scope);
    panel.scopeChanged();
    chat.show();
  }
  panel.showApp();
}

/** Show a block's UI without running it (under its node, or in the App tab). Resolves "ok" or what went wrong. */
async function previewBlock(blockId: string): Promise<string> {
  const block = wf.blocks.find((b) => b.id === blockId);
  if (!block) throw new Error("That block no longer exists");
  if (presence.owner(blockId)) return "The block is running in its own tab: it shows there (stop it to preview it here)";
  const running = runtime.runner.get(blockId);
  if (running?.running) {
    if ((placements.get(blockId) ?? "panel") === "panel") revealApp(blockId);
    placeFrames();
    return `The block is running: its UI is ${placements.get(blockId) === "canvas" ? "under its node on the canvas" : "in the App tab"}${running.errors.length ? `\n${running.errors.join("\n")}` : ""}`;
  }
  const where = blockLocation(wf, block) === "canvas" ? "canvas" : "panel";
  placements.set(blockId, where);
  if (where === "panel") revealApp(blockId);
  try {
    const b = await runtime.runner.start(block, { running: false, input: runtime.inputFor(block) });
    redraw();
    const report = await runtime.runner.report(b);
    redraw();
    return report;
  } catch (e) {
    panel.appMessage((e as Error).message);
    return (e as Error).message;
  }
}

async function openBlockTab(blockId: string, url?: string) {
  const block = wf.blocks.find((s) => s.id === blockId);
  const target = url ?? block?.startUrl;
  if (!target) throw new Error("This block has no start URL");
  const r = await runtime.openTab(target, { active: true });
  flash(`Opened tab ${r.tabId}; browser tools in this app now act on it.`);
  return r;
}

// ---- I/O cards ------------------------------------------------------------------

const cardHost = makeCardHost(() => wf, () => commit());

// ---- Tools ----------------------------------------------------------------------

const workflowHost: WorkflowHost = {
  get: () => wf,
  scope: () => scope,
  commit,
  runBlock: async (blockId, where) => {
    const r = await runtime.run(blockId, undefined, where ? { in: where } : {});
    const block = wf.blocks.find((b) => b.id === blockId);
    if (block && blockMode(block) === "once") liveLogs.delete(blockId);
    redraw();
    return { ...r.record, ...(r.report !== undefined ? { report: r.report } : {}) };
  },
  where: (blockId) => whereRuns(blockId),
  errors: (blockId) => runtime.runner.get(blockId)?.errors ?? [],
  stopBlock: (blockId) => stopBlock(blockId),
  openTab: (blockId, url) => openBlockTab(blockId, url),
  previewBlock: (blockId) => previewBlock(blockId),
  runTests: (opts) => runTests(opts),
  // The chat's llm_backends: only what can run (switched-off providers are listed for the user to set up).
  backends: async () => backends.filter((o) => !o[3]).map(([b]) => b),
  backendChoices: async () => backends.filter((o) => !o[3]).map(([id, label, group]): [string, string, string | undefined] => [id, label, group]),
  fileBlob: (fileId) => getFileBlob(wf.id, fileId),
  deleteFile: (s, name) => deleteFile(wf, s, name, commit),
  modulesChanged: () => modulesChanged(),
  askPageAccess: (blockId, reason) => switchOnPage(blockId, reason),
};

// ---- Tests -----------------------------------------------------------------------

let testing = false;

/**
 * Run test files (testing.ts); the Chat tab's log shows the report, and an app in a workspace folder gets
 * it in .runs/. One run at a time. `auto` (files changed on disk): real calls are refused, not asked.
 */
async function runTests(opts: TestOptions, auto = false): Promise<TestReport> {
  if (testing) throw new Error("Tests are already running");
  testing = true;
  panel.render();
  const runner = new TestRunner({
    get: () => wf,
    runtime,
    modules: () => activeModulesWithCode(wf).catch(() => []),
    // Real calls from tests ask like a block's tools do; auto-run lets them go ahead.
    confirmReal: (kinds) => (auto ? Promise.resolve(false) : autoRuns(wf) ? Promise.resolve(true) : panel.confirmTool(`real ${kinds.join(", ")} calls`, { kinds }, { subject: "A test wants to make" })),
  });
  try {
    const report = await runner.run(opts);
    panel.showTests(opts.scope, { report });
    reportTests(wf, report);
    return report;
  } catch (e) {
    panel.showTests(opts.scope, { error: (e as Error).message });
    reportTests(wf, { error: (e as Error).message });
    throw e;
  } finally {
    testing = false;
    panel.render();
  }
}

/** Active modules or the bank changed: chats get the new tools and prompt on their next message. */
function modulesChanged() {
  chat.markToolsStale();
  if (panel.currentTab === "modules") panel.render();
}

/** The skills a scope's chat has: a block's own, none on the global scope. */
function scopeSkills(s: Scope): Skill[] {
  if (s === GLOBAL) return [];
  const names = blockSkills(wf.blocks.find((b) => b.id === s));
  return names.map((n) => skillBank.find((k) => k.name === n)).filter((k): k is Skill => !!k);
}

/** A block's skills or the skill bank changed: chats get the new prompt and tools on their next message. */
function skillsChanged() {
  chat.markToolsStale();
  if (panel.currentTab === "skills") panel.render();
}

function setAutoRun(on: boolean) {
  if (on === !!wf.autoRun) return;
  if (on) wf.autoRun = true;
  else delete wf.autoRun;
  commit();
}

function toolOptions(confirm: RunOptions["confirm"], s: Scope = scope): RunOptions {
  return {
    skills: async () => scopeSkills(s),
    // Auto-run: every tool the chat calls goes ahead without asking, workflow tools that delete
    // things or bring in code (block_delete, component_delete, module_add, …) included.
    confirm: (rec, args) => (autoRuns(wf) ? Promise.resolve(true) : confirm(rec, args)),
    webSearch: (args) => uiSend({ type: "tool:web_search", args }),
    defaultTabId: () => runtime.ctx.current,
    workflow: workflowHost,
  };
}

/** The scope's skills for its chat; only the user adds skills to a block (its Skills tab). */
function skillsPrompt(s: Scope): string {
  if (s === GLOBAL) return "";
  const index = skillIndex(scopeSkills(s));
  return index ? `\n${index}\n` : "\nThis block has no skills; the user adds them in its Skills tab (you can write one with skill_create).\n";
}

function systemPrompt(s: Scope): string {
  const summary = JSON.stringify(describeWorkflow(wf, s, whereRuns));
  return `You help the user build an app in a browser extension. An app is a canvas of blocks; each block has private components and variables, and global components and variables are shared by every block. Components are scripts, html, css, datasets (JSON) and text.
Use the app tools (workflow_get, workflow_update, block_create, block_update, block_open_tab, component_write, component_read, component_list, var_define, dataset_append, block_run, block_stop, block_preview, run_tests) to make changes instead of only describing them. Keep code small and focused; put shared helpers, styles and configuration in the global scope.
This chat is on ${s === GLOBAL ? "the whole app (global scope)" : scopeLabel(wf, s)}: components and variables you write without a scope go there.

${BLOCK_API}

Module bank (module_list, module_activate, module_add):
${describeModules(bank, activeModules(wf))}
${skillsPrompt(s)}

The app now: ${summary.length > 6000 ? `${summary.slice(0, 6000)}… (call workflow_get for the rest)` : summary}`;
}

// ---- Page -----------------------------------------------------------------------

const canvas = new Canvas({
  select,
  openComponent: (target, name) => {
    select(target);
    panel.openComponent(name);
  },
  roles: { wf: () => wf, options: () => backends, fallback: () => fallbackBackend(), commit },
  moveBlock: () => sync.schedule(),
  addBlock: (position) => {
    const block = addBlock(wf, { position });
    scope = block.id;
    commit();
    panel.scopeChanged();
    chat.show();
  },
  connect: (from, to) => {
    try {
      addEdge(wf, from, to);
      commit();
    } catch (e) {
      panel.flash((e as Error).message, true);
    }
  },
  disconnect: (from, to) => {
    removeEdge(wf, from, to);
    commit();
  },
  runBlock: (blockId, where) => {
    select(blockId);
    void runBlock(blockId, where);
  },
  stopBlock: (blockId) => stopBlock(blockId),
  turnOffPage: (blockId) => turnOffPage(blockId),
  openTab: (blockId) => void openBlockTab(blockId).catch((e: Error) => panel.flash(e.message, true)),
  preview: (blockId) => void previewBlock(blockId),
  focusTab: (blockId) => void focusTab(blockId),
  resizeUi: (blockId, size) => resizeUi(blockId, size),
  viewChanged: () => sync.schedule(),
});

const chat = new WorkflowChat({
  watchPageUpdates,
  client,
  scope: () => scope,
  label: (s) => (s === GLOBAL ? "Workflow" : (wf.blocks.find((x) => x.id === s)?.title ?? "Block")),
  backend: backendFor,
  roles: { wf: () => wf, options: () => backends, fallback: () => fallbackBackend(), commit },
  systemPrompt,
  toolOptions,
  moduleTools: () => activeModuleTools(wf),
  skillOffer: (s) => {
    const k = scopeSkills(s);
    return { any: k.length > 0, scripts: k.some((x) => skillScripts(x).length > 0) };
  },
  runModuleTool: (name, args) => runtime.moduleTools.run(wf, name, args),
  autoRun: () => (wf.untrusted ? null : autoRuns(wf)),
  setAutoRun: (on) => setAutoRun(on),
});
client.onDisconnect = () => chat.forgetSessions();
const chatTab = new ChatTab(chat, {
  watchPageUpdates,
  wf: () => wf,
  scope: () => scope,
  sync: () => sync,
  commit,
  client,
  fallbackBackend,
  modules: () => activeModulesWithCode(wf).catch(() => []),
  running: () => wf.blocks.filter((b) => whereRuns(b.id)).map((b) => b.title),
  asking: () => {
    if (panel.currentTab !== "chat") panel.flash("The agent has a question for you in the Chat tab.");
  },
});

const tools = new ToolsPanel({ workflow: true });
const panel = new SidePanel(
  {
    wf: () => wf,
    scope: () => scope,
    select,
    commit,
    backends: () => backends,
    fallbackBackend,
    runtime,
    runBlock: (blockId, where) => void runBlock(blockId, where),
    where: (blockId) => whereRuns(blockId),
    focusTab: (blockId) => void focusTab(blockId),
    stopBlock: (blockId) => stopBlock(blockId),
    problem: (blockId) => problems.get(blockId),
    showBlock: (blockId) => revealApp(blockId),
    previewBlock: (blockId) => previewBlock(blockId),
    runAll: () => void runAll(),
    stop: () => stopAll(),
    card: cardHost,
    placeFrames: () => placeFrames(),
    removeBlock: (blockId) => {
      runtime.stopBlock(blockId);
      removeBlock(wf, blockId);
      scope = GLOBAL;
      commit();
      panel.scopeChanged();
    },
    exportBlock: (blockId) => {
      downloadBlock(wf, blockId).catch((e: Error) => panel.flash(e.message, true));
    },
    logs: (blockId) => liveLogs.get(blockId) ?? [],
    runTests: (s) => runTests({ scope: s }),
    testing: () => testing,
    running: () => runtime.busy,
    modulesChanged: () => modulesChanged(),
    skillsChanged: () => skillsChanged(),
    allowScripts: () => allowScripts(),
    setAutoRun: (on) => setAutoRun(on),
  },
  chatTab,
  tools,
);

function allowScripts() {
  delete wf.untrusted;
  commit();
  flash("Scripts allowed for this app.");
}

const runBtn = h("button", { type: "button", class: "primary", onclick: () => void runAll() }, "Run app");
const stopBtn = h("button", { type: "button", hidden: true, onclick: () => stopAll() }, "Stop");

/** The header's Run / Stop, as the run state stands. */
function runButtons() {
  const live = runtime.live.length;
  const elsewhere = presence.registry.entries().length;
  runBtn.disabled = runtime.busy || !!wf.untrusted;
  // Only while something runs (the chat has its own Stop).
  stopBtn.hidden = !runtime.busy && !live && !elsewhere;
  stopBtn.textContent = live || elsewhere ? `Stop all (${live + elsewhere} running)` : "Stop all";
  stopBtn.title = elsewhere ? "Stop the run and every block, those in their own tabs too" : "Stop the run and every live block";
}

const main = h("div", { class: "wf-main" }, canvas.element, panel.element);

// Import a .block.json into this workflow. Its code is unreviewed, so the workflow locks again.
const blockInput = h("input", { type: "file", accept: ".json,application/json", hidden: true, onchange: async () => {
  const file = blockInput.files?.[0];
  blockInput.value = "";
  if (!file) return;
  try {
    const imported = await readBlockFile(file);
    // The files' bytes first, so a block never names a file that isn't stored.
    await putBlobs(wf.id, imported.blobs);
    let r: ReturnType<typeof insertImportedBlocks>;
    try {
      r = insertImportedBlocks(wf, imported);
    } catch (e) {
      await deleteFileBlobs(wf.id, [...imported.blobs.keys()]);
      throw e;
    }
    commit();
    if (r.skippedFiles.length) await deleteFileBlobs(wf.id, r.skippedFiles.map((f) => f.id));
    select(r.blocks[0].id);
    const parts = [`Imported ${r.blocks.length > 1 ? `${r.blocks.length} blocks` : `block "${r.blocks[0].title}"`}.`];
    if (r.addedGlobals.length) parts.push(`Added globals: ${r.addedGlobals.join(", ")}.`);
    if (r.skippedGlobals.length) parts.push(`Kept existing globals: ${r.skippedGlobals.join(", ")}.`);
    if (r.addedVars.length) parts.push(`Added variables: ${r.addedVars.join(", ")}.`);
    if (r.skippedVars.length) parts.push(`Kept existing variables: ${r.skippedVars.join(", ")}.`);
    if (r.addedFiles.length) parts.push(`Added global files: ${r.addedFiles.map((f) => f.name).join(", ")}.`);
    if (r.skippedFiles.length) parts.push(`Kept existing files: ${r.skippedFiles.map((f) => f.name).join(", ")}.`);
    if (imported.leftOut.length) parts.push(`Its file left these out, so add them on the Data tab if it needs them: ${imported.leftOut.join(", ")}.`);
    parts.push("Review its code, then click Allow scripts in the Chat tab.");
    panel.flash(parts.join(" "));
    // The backends it names that can't run here: turn them on, or use defaults.
    const ids = new Set(r.blocks.map((b) => b.id));
    if (missingBackends(wf, await gatherFacts(backends), ids).length) await openBackendCheck(ids);
  } catch (e) {
    panel.flash(`${file.name}: ${(e as Error).message}`, true);
  }
} }) as HTMLInputElement;

const nameInput = h("input", { class: "wf-name", "aria-label": "App name", onchange: () => {
  wf.name = nameInput.value.trim() || "Untitled app";
  commit();
} });

async function start() {
  if (!id) throw new Error("No app id in the address");
  const loaded = await getWorkflow(id);
  if (!loaded) throw new Error("This app doesn't exist (it may have been deleted)");
  wf = loaded;
  sync = new WorkflowSync(wf, {
    status: (text, error) => {
      saveState.textContent = text;
      saveState.classList.toggle("warn-text", error);
    },
    adopted,
  });
  presence = new Presence(wf.id, {
    view: "workflow",
    local: () => runtime.claimed.map((blockId) => ({ block: blockId, location: placements.get(blockId) ?? "panel", state: states.get(blockId) ?? "running" })),
    run: async (blockId, input, location) => {
      try {
        return await runtime.run(blockId, undefined, { input: { value: input }, ...(location ? { in: location } : {}) });
      } finally {
        redraw();
      }
    },
    // Asked by another page: stop here only (never ask the others back).
    stop: (blockId) => {
      if (blockId) runtime.runner.stop(blockId, "Stopped");
      else runtime.stopHere();
      redraw();
    },
    changed: () => redraw(),
  });
  // Listen first: the Tools panel rendered before the built-ins were seeded.
  registryEvents.addEventListener("change", () => {
    chat.markToolsStale();
    void tools.render();
  });
  await seedBuiltins();
  backends = await backendOptions(client, { all: true });
  bank = await listModules().catch(() => []);
  skillBank = await listSkills().catch(() => []);
  onSkillsChange(() => {
    void listSkills().then((k) => {
      skillBank = k;
      skillsChanged();
    });
  });
  onModulesChange(() => {
    void listModules().then((b) => {
      bank = b;
      modulesChanged();
    });
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !("settings" in changes || PROVIDER_MODELS_KEY in changes || AGENT_STATUS_KEY in changes)) return;
    void backendOptions(client, { all: true }).then((b) => {
      backends = b;
      panel.render();
      chat.forgetBackendInfo();
      chat.show();
      scheduleBackendCheck();
    });
  });
  chrome.permissions.onAdded.addListener(scheduleBackendCheck);
  chrome.permissions.onRemoved.addListener(scheduleBackendCheck);
  // Another tab (the list, or this workflow open twice) changed it.
  onWorkflowChange(async (c) => {
    if (c.id !== wf.id || c.source === TAB_ID) return;
    if (c.deleted) {
      runtime.stop();
      chatTab.close();
      app.replaceChildren(h("p", { class: "warn" }, "This app was deleted in another tab."));
      return;
    }
    // Merged in: what this page changed since it last saved stays.
    void sync.pull();
  });

  app.append(
    h("header", { class: "wf-head row" },
      modeTabs("workflows"),
      h("a", { href: panelHref("workflows.html"), class: "small" }, inPanel() ? "← Build" : "All apps"),
      nameInput,
      saveState,
      folderBox,
      backendBanner,
      h("span", { class: "pg-spacer" }),
      h("button", { type: "button", title: "Add a block from a .block.json file", onclick: () => blockInput.click() }, "Import block…"),
      blockInput,
      h("button", { type: "button", onclick: () => void downloadWorkflow(wf).catch((e: Error) => flash(e.message, true)) }, "Export"),
      runBtn,
      stopBtn,
      inPanel() ? h("button", { type: "button", title: "The Chrome side panel can't be widened from here: move this app to a window the size of the screen. Running blocks start again there.", onclick: () => void openInWindow() }, "⤢ Open in window") : null,
      h("a", { href: "options.html", class: "small panel-hide" }, "Settings")),
    main,
    layer.element,
  );
  panel.attach(main);
  chatTab.start();
  nameInput.value = wf.name;
  document.title = `${wf.name} · App`;
  fileIds = new Set(allFiles(wf).map(({ file }) => file.id));
  runtime.runner.changed();
  redraw();
  if (wf.view.x === 0 && wf.view.y === 0 && wf.view.zoom === 1 && wf.blocks.length) canvas.fit();
  saveState.textContent = "";
  void checkBackendsOnLoad();
  // Workspace folders: this page syncs them too, and restarts its blocks when their files change.
  startFolderSync();
  onFolderChange(wf.id, folderChanged);
  const names = async () => {
    workspaceNameMap = await workspaceNames();
    showFolder();
  };
  onWorkspaceStatus(() => void names());
  void names();
  // Opened to run a block (a block's tab moved it here).
  const runId = params.get("run");
  const runIn = params.get("in");
  if (runId) {
    const url = new URL(location.href);
    url.searchParams.delete("run");
    url.searchParams.delete("in");
    history.replaceState(null, "", url);
    if (wf.blocks.some((b) => b.id === runId)) {
      select(runId);
      void runBlock(runId, isRunLocation(runIn) ? runIn : undefined);
    }
  }
}

start().catch((e) => app.replaceChildren(h("div", { class: "options" }, h("p", { class: "warn" }, String((e as Error).message ?? e)), h("a", { href: "workflows.html" }, "← All apps"))));
