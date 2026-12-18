// The workflow tab (ui/workflow.html?id=…[&run=<block>&in=<location>]): one workflow's infinite
// canvas of blocks with the side panel (chat, components, data, run, app, tools). Each block runs in
// one location: under its node on the canvas, in the side panel's App tab, or in a browser tab of
// its own (block-view.ts). Frames of blocks running here live in one layer (FrameLayer) and are laid
// over the canvas slot or the App tab, so they move between the two without reloading; a block in
// its own tab runs there, and this page sees it through presence.ts. Talks to the router over the
// same port as the playground; tools and blocks run from this page.

import { h, send as uiSend } from "../dom";
import { backendOptions, LlmClient, type BackendOption } from "../llm-client";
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
import { deleteFile } from "./data-files";
import { downloadBlock, downloadWorkflow, readBlockFile } from "./files";
import { IoCard } from "./io-card";
import {
  addEdge,
  addBlock,
  allFiles,
  autoRuns,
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

/** Redraw the canvas and the panel (no save). */
function redraw() {
  if (!wf) return;
  canvas.render(wf, scope, shownStates(), nodeInfo);
  panel.render();
  chat.show();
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
  // Stopped here first: the blocks' locks go now, so the new page can run them.
  runtime.stop();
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
      if (panel.currentTab === "run") panel.render();
    },
    onState: (blockId, state) => {
      if (state === "idle") states.delete(blockId);
      else states.set(blockId, state);
      if (state === "running" || state === "live") liveLogs.set(blockId, []);
      presence.announce({ block: blockId, state, location: placements.get(blockId) ?? "panel" });
      if (state === "idle" && !runtime.runner.get(blockId)) placements.delete(blockId);
      // A UI in the side panel waiting for the user: show it.
      if (state === "waiting" && (placements.get(blockId) ?? "panel") === "panel") revealApp(blockId);
      redraw();
    },
    framesChanged: () => redraw(),
    resizeUi,
    claim: (blockId, waitMs) => claimBlock(wf.id, blockId, waitMs),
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

/** Run a block where it belongs (or at `where`, moving it there). */
async function runBlock(blockId: string, where?: BlockLocation) {
  try {
    const block = wf.blocks.find((b) => b.id === blockId);
    if (!block) return;
    const live = blockMode(block) === "live";
    const moving = !!where && !!whereRuns(blockId);
    const r = await runtime.run(blockId, undefined, where ? { in: where } : {});
    if (!live) liveLogs.delete(blockId);
    const rec = r.record;
    if (moving && rec.status === "ok" && rec.ms === 0) flash(`Moved to the ${where === "canvas" ? "canvas" : "side panel"}.`);
    else if (live) flash(rec.status === "ok" ? "Block started: it runs until you stop it." : `The block didn't start: ${rec.error ?? ""}`, rec.status !== "ok");
    else flash(rec.status === "ok" ? "Block finished." : `Block ${rec.status}: ${rec.error ?? ""}`, rec.status === "error");
  } catch (e) {
    flash((e as Error).message, true);
  }
  redraw();
}

async function runAll() {
  try {
    panel.setTab("run");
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
  backends: async () => backends.map(([b]) => b),
  backendChoices: async () => backends,
  fileBlob: (fileId) => getFileBlob(wf.id, fileId),
  deleteFile: (s, name) => deleteFile(wf, s, name, commit),
  modulesChanged: () => modulesChanged(),
  askPageAccess: async (blockId, reason) => {
    const block = wf.blocks.find((b) => b.id === blockId);
    if (!block?.page) throw new Error("That block doesn't run on web pages");
    const matches = [...block.page.matches];
    const answer = await pageAccessModal({ title: block.title, matches, origins: permissionOrigins(effectiveMatches(matches)), reason });
    if (answer !== "granted") return answer === "no-access" ? "no-access" : "declined";
    // The workflow may have been replaced by a merge meanwhile; switch on only what the user saw.
    const now = wf.blocks.find((b) => b.id === blockId);
    if (!now?.page || now.page.matches.join("\n") !== matches.join("\n")) throw new Error("The block's URL patterns changed while the user was asked: ask again");
    now.page.enabled = true;
    commit();
    return "enabled";
  },
};

// ---- Tests -----------------------------------------------------------------------

let testing = false;

/** Run test files (testing.ts); the Run tab shows the report. One run at a time. */
async function runTests(opts: TestOptions): Promise<TestReport> {
  if (testing) throw new Error("Tests are already running");
  testing = true;
  panel.render();
  const runner = new TestRunner({
    get: () => wf,
    runtime,
    modules: () => activeModulesWithCode(wf).catch(() => []),
    // Real calls from tests ask like a block's tools do; auto-run lets them go ahead.
    confirmReal: (kinds) => (autoRuns(wf) ? Promise.resolve(true) : panel.confirmTool(`real ${kinds.join(", ")} calls`, { kinds }, { subject: "A test wants to make" })),
  });
  try {
    const report = await runner.run(opts);
    panel.showTests(opts.scope, { report });
    return report;
  } catch (e) {
    panel.showTests(opts.scope, { error: (e as Error).message });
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

const BLOCK_API = `An app is made of blocks. A block is code with an optional UI, run in its own sandboxed frame:
- What it runs: its private index.html (a UI: <link rel="stylesheet" href="style.css"> and <script src="app.js"></script> name other components) or, without one, its private main.js (headless code: the body of an async function). Both get the same global \`api\`.
- Mode "once" (default): it runs in run order and ends with an output: api.done(output) (a UI ends this way when the user is finished), or main.js's return value; api.fail(message) or a throw ends it with an error. Its output is the next blocks' api.input.
- Mode "live": it keeps running until it is stopped (its Stop, or Stop all): listeners, clocks, monitors. Run app starts every live block, then runs the once blocks in order. A live block's return value is ignored.
- Its interface is its variables. io "input": the user sets it (the block's card shows a field for it, typed by type: text, longtext, number, boolean, select with options, json, image) or another block sets it; io "output": the block writes it, the card shows it live. Define them with var_define (name, io, type, options, initial, description) on the block's scope; inputs are persistent by default. Where it runs, a block shows a card of its I/O, or its own UI when it has an index.html (block_update ui: "card" | "custom").
- Where it runs (block_update location; the app's default: workflow_update blockLocation, default "panel"): "canvas" (its UI under its node on the canvas, zoomed with it: for dashboards of small blocks side by side), "panel" (the side panel's App tab: one block at a time, full height), "tab" (a browser tab of its own: a block the user keeps open while using other tabs; it keeps running when the editor tab closes). A running block is in one location only: block_run with in moves it (between canvas and panel it keeps running; to or from its tab it restarts). "page": the block runs on web pages, in a transparent frame on every page its URL patterns match (block_update pageMatches; none, the default, means every website: fine for general tools such as translate or summarize, but name the sites when the task is about particular ones; pageStart "button" (a launcher, default) or "auto", pageSurface): page tools such as a Translate button, a floating comment box, form-filling help, a data extractor. It starts there by itself, not in an app run; only the user switches it on (Active on pages, which also grants access to those sites): when the block is written and its patterns are final, call page_block_activate, which shows them the extension's dialog (you can't switch it on yourself; if they decline, don't ask again unless they ask), or tell them to tick Active on pages in its settings. Once it is on, Run (block_run) starts it on the matching open tab the user used last and brings that tab forward; before that, Run explains how to switch it on. To try its UI without a page, run it in the canvas or panel (api.page then fails).
Example live block "World clock": var_define timezone (io input, type select, options ["Asia/Tokyo","Europe/Paris","America/New_York"], initial "Asia/Tokyo"), var_define time (io output, type text); main.js: let tz = await api.in("timezone"); api.vars.watch("timezone", (v) => (tz = v)); const tick = () => api.out("time", new Date().toLocaleTimeString("en-US", { timeZone: tz || "UTC" })); tick(); setInterval(tick, 1000);
Example live block "Grammar check": var_define text (io input, type longtext), var_define suggestions (io output, type longtext); main.js: let timer; api.vars.watch("text", (t) => { clearTimeout(timer); timer = setTimeout(async () => { if (!t) return api.out("suggestions", ""); api.out("suggestions", await api.llm({ system: "Fix the grammar. Reply with the corrected text, then the changes as a short list.", prompt: t })); }, 800); });
To feed one block's output into another live block, use a global variable: the first writes it (api.vars.set), the second watches it (api.vars.watch).
The api:
- api.input: the previous blocks' output (a list when several feed this one); api.block: { id, title, mode }; api.running: false in a preview (block_preview shows a UI without running it: done, tools and tabs refuse)
- await api.llm("prompt") or api.llm({ system, messages, prompt, images, temperature, use }) → reply text, on the block's backend; use: "role" runs it on one of the block's LLM roles instead (each role is a backend · model the user picks: its settings, or LLMs ▾ where it runs; set them with block_update llms, ids from llm_backends), e.g. a fast model for chat-like answers and a strong one for extraction. api.llm.roles() → { role: backend id }. Never put model ids in code: name a role. The block's skills (chosen by the user in its Skills tab) are added to the system prompt in full; skill scripts aren't available there. images: up to 8 PNG/JPEG/WebP/GIF, each a file name (api.files / Data tab), a data: URL, a Blob or bytes. Text-only backends refuse images (api.llm rejects with \"… does not accept images\"). A failed api call rejects its promise and also leaves an \"error: api.<method>: …\" line in the block's log (what block_run and run_tests return), even when the block catches it. In a live block the calls run one at a time and at most 30 a minute: debounce listeners.
- Variables (small JSON values the user watches): await api.in(name) / api.vars.get(name) → value or null; await api.out(name, value) / api.vars.set(name, value) (an unknown name becomes a new dynamic private variable; a typed variable refuses a value of another type); api.vars.watch(name, (value) => …) calls back now and on every change (from the user, a card, another block, the chat) and returns an unsubscribe function; api.vars.define(name, { kind, io, type, options, initial, description, global }); api.vars.list(); api.vars.delete(name). Dynamic variables reset to their initial value when their block runs (global ones: when the whole app runs); persistent ones keep their value.
- Datasets (JSON collections): await api.data.get(name) / api.data.set(name, value); api.data.watch(name, cb)
- Files (images, audio, PDFs, any binary): await api.files.save(name, data, mime?) where data is a Blob, bytes, a data: URL or base64; api.files.get(name) → Blob; api.files.dataUrl(name) → "data:…" (e.g. img.src = await api.files.dataUrl("shot.png")); api.files.list(); api.files.delete(name). Name them with an extension. Blocks can't download files: the user downloads them from the Data tab.
- await api.tool(name, args) → a registry tool's result (browser tools such as navigate, read_page, get_links, click, type_text (inputs and rich editors such as Quill), browser_snapshot, browser_click, press_key, execute_script; web_search; tools of active modules). Browser tools act on the current tab unless args.tabId is given.
- await api.tabs.open(url, { active }) → { tabId, url } (becomes the current tab); api.tabs.use(tabId); api.tabs.current(); api.tabs.list(); api.tabs.close(tabId)
- api.page (location "page" only: the page the block's frame is on). A target is a CSS selector or a ref ("@e3") from query. Reads: await api.page.url() → { url, title }; api.page.query(selector, { all (default true), fields: ["text", "html", "value", "<attribute>"], limit }) → [{ ref, tag, text, … }] (password values are null); api.page.text(target?), html(target?), table(target) → rows of cell texts; api.page.selection() → { text, ref }. Acting: api.page.fill(target, value) (inputs, textareas, selects, contenteditable; the page's own listeners fire); api.page.fillForm({ "#name": "Ada", "#city": "Paris" }); api.page.click(target). Changing (everything the block adds goes when it stops): await api.page.insert(target, html, { where: "after" | "before" | "append" | "prepend", all, inline, className }) → refs of the inserted wrappers (HTML is sanitized: no scripts, no on* handlers, no forms; use data-* attributes and api.page.on for buttons); api.page.update(ref, html) replaces an inserted wrapper's content; api.page.remove(ref?) (inserted things only; no ref: all of them); api.page.css(text) (no url() or @import); api.page.highlight(target, { color, all }). Events: const off = await api.page.on(event, selector?, (e) => …, { preventDefault }) for click (e: { ref, text, data: the element's data-* }), input / change (e: { ref, value }), submit (e: { ref, fields }), selection (e: { text }), mutation (e: { count }, debounced), navigate (e: { url }, single-page apps); preventDefault works on what the block inserted. The frame: it is transparent and borderless, so the block's index.html draws everything (a pill button, a bubble, a panel); api.page.surface.move({ place: { top, right, bottom, left, width, height } (CSS lengths) } or { anchor: { selector, side: "after" | "before" | "inline" | "overlay", offset } }), surface.fit() (size it to the body's content: don't make the body 100% high), surface.hide(), surface.show(); an element with the attribute data-page-drag drags the frame. The extension adds a small badge (drag, minimize, stop) the block can't remove. api.page.close() ends it on this page. Browser tools (api.tool) act on this page by default.
UI on a web page (a button, a floating panel, a comment box, anything the user clicks on the page): always a page block, never execute_script. Two ways reach a page, and only one can show UI there:
  1. Page block (location "page" + api.page): the block's own index.html is the UI, in an extension frame the extension's content script places on the page; reads and changes go through api.page, so no code is ever evaluated in the page. Works on every matching page, including pages with Trusted Types or a strict CSP (Google sites, exam and test platforms, banks), and starts by itself when the user opens the page. Dragging: data-page-drag; cleanup: automatic when it stops.
  2. Browser tools from a block on the canvas, panel or tab (api.tool("execute_script" | "click" | "type_text" | "read_page" …)): for scripted automation of the current tab (read it, click, type, run one function), not for UI. execute_script sends the function as a string that the page evaluates, so pages with Trusted Types ("require-trusted-types-for") or a CSP without 'unsafe-eval' refuse it ("violates this document's Trusted Type assignment requirements"), whatever the code does; DOM built by it also lives in the page's own document, where the page's CSS and scripts can break it, and nothing removes it when the block stops. Don't inject panels, buttons or styles with it, and don't poll the page with it to fake events (api.page.on gives real ones).
  Pick 1 when the user wants to see or click something on the page, or when it should appear every time they visit; pick 2 for a one-off scripted pass over a tab from an app run. A block can't be both: if an app run needs the page's data, let the page block write it with api.out / api.data.set and a canvas block read it. If the user asks you to fix a block that injects UI with execute_script (or hits the Trusted Types error), rewrite it as a page block: its index.html becomes the panel, extraction uses api.page.html / query / text, inject and cleanup code goes.
Example page block "Translate" (location page, mode live, pageMatches ["https://news.example.com/*"]); index.html: <button id="go" data-page-drag style="border-radius:999px;padding:6px 12px">Translate</button><script src="app.js"></script>; app.js: const esc = (s) => s.replace(/[&<>"]/g, (c) => "&#" + c.charCodeAt(0) + ";"); api.page.surface.fit(); document.getElementById("go").onclick = async () => { for (const p of await api.page.query("article p")) { const t = await api.llm({ system: "Translate to English. Reply with the translation only.", prompt: p.text }); await api.page.insert(p.ref, '<p class="tr">' + esc(t) + "</p>"); } };
- await api.read(name) → a component's text; await api.lib(name) → what a library script component returns (e.g. \`return { parse }\`)
- Modules (libraries from the module bank: three.js, PDF.js, Chart.js…): active modules are preloaded as globals (THREE, pdfjsLib, Chart…) before the block's own scripts; also await api.module(name). Never <script src="https://…"> (blocked) or import.
- api.onStop(() => …) runs when the block is stopped; api.ui.resize({ width, height }) sets the size of its UI under its node on the canvas (px); api.log(...values)
- A block may have a start URL: it opens in a new tab (the current tab) before its code starts; the user can log in there first.
- UIs that need the user (values to type, a choice, a password, a review, a drawing, a conversation with the LLM): write the block's index.html; a once block's UI ends the block with api.done(output). Talk with the LLM from a UI by keeping the messages in the page and calling api.llm({ system, messages }) each turn. Passwords: an <input type="password">, used in the page (api.tool("type_text", …)), never passed to api.done or stored in variables.
Tests (check your work: write them next to the code, then call run_tests after each change and fix what fails): script components whose name ends in .test.js (block.test.js), in the block's scope or global. They never run as a block's code. A test file calls test(name, async (t) => { … }) (describe(name, fn) groups) and checks with expect(value).toBe / toEqual / toContain / toMatch / toBeTruthy / toBeFalsy / toBeNull / toHaveLength / toHaveProperty / toBeGreaterThan / toBeLessThan, each with .not; await expect(fn or promise).toThrow(text or /re/).
- await t.block() runs this scope's block off-screen as it runs for real (t.block("Clock"), t.block({ input })). A UI: await t.click(sel), t.type(sel, text), t.select(sel, value), t.check(sel, on), t.press(key, sel?), t.waitFor(sel or { text }, { timeout, gone }), t.text(sel?), t.value(sel), t.attr(sel, name), t.count(sel), t.exists(sel), t.visible(sel), t.outline(sel?) (a text tree of the page), t.html(sel?), t.evaluate("js expression in the block"). I/O: await t.setInput(name, value) sets an input (its watchers fire, as its card does); await t.output(name) reads a variable; await t.wait(ms) lets timers run. await t.done() → a once block's output once it ends (throws on api.fail).
- Modules: await t.module("pdfjs") → the active module's global; await t.tool(name, args) → a tool's result.
- Faked by default: api reads see the real data, but writes (data.set, vars.set, files.save…) go to a copy thrown away after the test: check them with await t.writes.data(name) / t.writes.vars(name) / t.writes.files(name), or t.output(name). api.llm answers only what you mock: t.mock.llm(["first reply", "second"]) or t.mock.llm({ "text in the prompt": "reply" }); tools: t.mock.tool(name, result) (module tools run for real); tabs can't open. api.page has no page in a test: its reads return what you mock (t.mock.page("query", [{ ref: "@e1", text: "Hello" }])), its changes and listeners do nothing (check them with t.calls("page.insert")). await t.calls("llm") lists the calls made. await t.real("llm" | "tool" | "tabs" | "writes") makes them real (the user is asked first); avoid it unless the user wants a live check.
- An uncaught error in the block fails the test (t.allowErrors() if expected). Each test has 30 s (t.timeout(ms)).
- run_tests returns each test's status and, on failure, the error with the file, line and source line where it happened, plus the block's errors and logs. Read the location, fix that component, run again.
Example main.test.js (once): test("summarizes", async (t) => { t.mock.llm(["A short summary"]); await t.block({ input: "long text" }); expect(await t.done()).toEqual({ summary: "A short summary" }); });
Example clock.test.js (live): test("shows Tokyo time", async (t) => { await t.block(); await t.setInput("timezone", "Asia/Tokyo"); await t.wait(1100); expect(await t.output("time")).toMatch(/\\d+:\\d\\d/); });
Example ui.test.js: test("adds an item", async (t) => { await t.block(); await t.type("#item", "milk"); await t.click("#add"); expect(await t.text("#list")).toContain("milk"); expect(await t.writes.data("items")).toEqual(["milk"]); });`;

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
      try {
        downloadBlock(wf, blockId);
      } catch (e) {
        panel.flash((e as Error).message, true);
      }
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
  chat,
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
    const r = insertImportedBlocks(wf, imported);
    commit();
    select(r.blocks[0].id);
    const parts = [`Imported ${r.blocks.length > 1 ? `${r.blocks.length} blocks` : `block "${r.blocks[0].title}"`}.`];
    if (r.addedGlobals.length) parts.push(`Added globals: ${r.addedGlobals.join(", ")}.`);
    if (r.skippedGlobals.length) parts.push(`Kept existing globals: ${r.skippedGlobals.join(", ")}.`);
    if (r.addedVars.length) parts.push(`Added variables: ${r.addedVars.join(", ")}.`);
    if (r.skippedVars.length) parts.push(`Kept existing variables: ${r.skippedVars.join(", ")}.`);
    parts.push("Review its code, then click Allow scripts on the Run tab.");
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
  backends = await backendOptions(client);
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
    if (area !== "local" || !("settings" in changes || PROVIDER_MODELS_KEY in changes)) return;
    void backendOptions(client).then((b) => {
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
      backendBanner,
      h("span", { class: "pg-spacer" }),
      h("button", { type: "button", title: "Add a block from a .block.json file", onclick: () => blockInput.click() }, "Import block…"),
      blockInput,
      h("button", { type: "button", onclick: () => downloadWorkflow(wf) }, "Export"),
      runBtn,
      stopBtn,
      inPanel() ? h("button", { type: "button", title: "The Chrome side panel can't be widened from here: move this app to a window the size of the screen. Running blocks start again there.", onclick: () => void openInWindow() }, "⤢ Open in window") : null,
      h("a", { href: "options.html", class: "small panel-hide" }, "Settings")),
    main,
    layer.element,
  );
  panel.attach(main);
  nameInput.value = wf.name;
  document.title = `${wf.name} · App`;
  fileIds = new Set(allFiles(wf).map(({ file }) => file.id));
  runtime.runner.changed();
  redraw();
  if (wf.view.x === 0 && wf.view.y === 0 && wf.view.zoom === 1 && wf.blocks.length) canvas.fit();
  saveState.textContent = "";
  void checkBackendsOnLoad();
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
