// A page block on a web page (ui/page-block.html#<token>): the transparent frame the page overlay
// puts on a matching page (page-overlay/overlay.ts). It redeems its one-time token with the worker
// (which checks the frame is in the tab the token was issued for), loads the workflow, and runs the
// block itself (its own Runtime and BlockRunner, like a block's own tab): the block's index.html
// fills the frame (or its I/O card when it has no UI). api.page calls go to the overlay on this tab
// over a port; the overlay's events come back the same way.
//
// One page block may run on several tabs at once: its lock is per tab ("<block>@<tab>").

import type { RedeemReply } from "../../shared/page-blocks";
import { h } from "../dom";
import { backendOptions, LlmClient } from "../llm-client";
import { seedBuiltins } from "../tools/registry";
import { FrameLayer } from "./blocks";
import { IoCard } from "./io-card";
import { autoRuns, blockMode, blockUi, isPageBlock, type Block, type Workflow } from "./model";
import { activeModulesWithCode } from "./modules";
import { cardHost, confirmModal, fallbackBackend } from "./page-common";
import { blockTabUrl, claimBlock, Presence } from "./presence";
import { Runtime, type BlockState } from "./runtime";
import { getWorkflow, onWorkflowChange, TAB_ID } from "./store";
import { WorkflowSync } from "./sync";

const app = document.getElementById("app")!;
const token = location.hash.slice(1);
// The token is spent once redeemed; keep it out of the address.
history.replaceState(null, "", location.pathname);

let wf: Workflow;
let blockId = "";
let tabId = -1;
let state: BlockState = "idle";
const client = new LlmClient();
const layer = new FrameLayer();
const slot = h("div", { class: "pb-slot" });
const cardBox = h("div", { class: "pb-card", hidden: true });
const statusEl = h("p", { class: "pb-status", role: "status" });
let card: IoCard | null = null;
let sync: WorkflowSync;
let presence: Presence;
let runtime: Runtime;
let port: chrome.runtime.Port | null = null;

const block = (): Block | undefined => wf?.blocks.find((b) => b.id === blockId);

// ---- The overlay on this tab ----------------------------------------------------------

const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
let nextId = 0;

function connect() {
  port = chrome.tabs.connect(tabId, { name: `page-block:${token}`, frameId: 0 });
  port.onMessage.addListener((m: { id?: number; result?: unknown; error?: string; event?: string; value?: unknown }) => {
    if (typeof m?.event === "string") {
      runtime?.runner.emit(blockId, "page", m.event, m.value ?? null);
      return;
    }
    const p = typeof m?.id === "number" ? pending.get(m.id) : undefined;
    if (!p) return;
    pending.delete(m.id!);
    if (m.error !== undefined) p.reject(new Error(m.error));
    else p.resolve(m.result ?? null);
  });
  port.onDisconnect.addListener(() => {
    port = null;
    for (const p of pending.values()) p.reject(new Error("The page went away"));
    pending.clear();
    runtime?.stop();
  });
}

function pageOp(op: string, args: Record<string, unknown>): Promise<unknown> {
  if (!port) return Promise.reject(new Error("Not connected to the page"));
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    port!.postMessage({ id, op, args });
  });
}

// ---- UI -------------------------------------------------------------------------------------

function status(text: string) {
  statusEl.textContent = text;
}

function commit() {
  sync.schedule();
  runtime.runner.changed();
  render();
}

function render() {
  const b = block();
  if (!b) return;
  const frame = runtime.runner.get(b.id);
  const showFrame = !!frame && frame.kind === "html" && blockUi(b) === "custom";
  slot.hidden = !showFrame;
  if (!card) card = new IoCard(cardHost(() => wf, commit), b.id);
  card.update();
  const showCard = !showFrame && !card.empty && state !== "idle";
  if (showCard && card.element.parentElement !== cardBox) cardBox.replaceChildren(card.element);
  cardBox.hidden = !showCard;
  const errs = frame?.errors ?? [];
  if (errs.length) status(errs.slice(-2).join("\n"));
  layer.place(b.id, showFrame ? slot : null);
}

async function run() {
  const b = block()!;
  status("");
  try {
    const r = await runtime.run(blockId);
    if (blockMode(b) === "once") {
      // A once block ended (api.done): its surface goes; a failure stays to be read.
      if (r.record.status === "ok") void pageOp("close", {}).catch(() => {});
      else status(`${r.record.status === "stopped" ? "Stopped" : "Failed"}${r.record.error ? `: ${r.record.error}` : ""}`);
    } else if (r.record.status !== "ok") status(`It didn't start: ${r.record.error ?? r.report ?? ""}`);
  } catch (e) {
    status((e as Error).message);
  } finally {
    render();
  }
}

// ---- Start --------------------------------------------------------------------------------------

async function start() {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw new Error("This frame starts only from a page block's launcher.");
  const reply = (await chrome.runtime.sendMessage({ type: "page-blocks:redeem", token })) as RedeemReply;
  if (!reply?.ok || !reply.wf || !reply.block || reply.tabId === undefined) throw new Error(reply?.error ?? "This page block could not start");
  blockId = reply.block;
  tabId = reply.tabId;
  const loaded = await getWorkflow(reply.wf);
  if (!loaded) throw new Error("This block's app no longer exists");
  wf = loaded;
  const b = block();
  if (!b) throw new Error("This block is no longer in its app");
  if (wf.untrusted) throw new Error("This app was imported: allow its scripts in the app first");
  if (!isPageBlock(wf, b) || !b.page?.enabled) throw new Error("This block isn't switched on for web pages");
  document.title = `${b.title} · ${wf.name}`;
  connect();
  sync = new WorkflowSync(wf, {
    status: (text, error) => error && status(text),
    adopted: () => {
      // Switched off (its ✕ on another tab, its settings, new patterns) or made untrusted: stop here too.
      const now = block();
      if (!now || wf.untrusted || !isPageBlock(wf, now) || !now.page?.enabled) {
        runtime.stop();
        void pageOp("close", {}).catch(() => {});
        return;
      }
      runtime.runner.changed();
      render();
    },
  });
  await seedBuiltins();
  const backends = await backendOptions(client, { agents: false });
  runtime = new Runtime(
    {
      get: () => wf,
      commit,
      client,
      fallbackBackend: () => fallbackBackend(backends),
      modules: () => activeModulesWithCode(wf).catch(() => []),
      confirmTool: (rec, args) => (autoRuns(wf) ? Promise.resolve(true) : confirmModal(rec.name, args, block()?.title ?? "a block")),
      onState: (id, s) => {
        state = s;
        presence.announce({ block: id, state: s, location: "page" });
        render();
      },
      framesChanged: () => render(),
      claim: (id, waitMs) => claimBlock(wf.id, `${id}@${tabId}`, waitMs),
      page: async (id, op, args) => {
        if (op !== "openTab") return pageOp(op, args);
        const url = blockTabUrl(wf.id, id) + "&pageTab=1";
        const [existing] = await chrome.runtime.getContexts({ documentUrls: [url] });
        if (existing && existing.tabId >= 0) {
          await chrome.tabs.update(existing.tabId, { active: true });
          await chrome.windows.update(existing.windowId, { focused: true });
        } else {
          await chrome.tabs.create({ url, active: true });
        }
        return null;
      },
    },
    layer.element,
    { onWebPage: true },
  );
  // Browser tools a block calls (api.tool) act on this page unless they name a tab.
  runtime.ctx.current = tabId;
  presence = new Presence(wf.id, {
    view: "block",
    local: () => runtime.claimed.map((id) => ({ block: id, location: "page" as const, state: state === "idle" ? "running" : state })),
    run: async () => {
      await run();
      return { record: block()?.lastRun ?? { status: "ok", startedAt: Date.now(), ms: 0, logs: [] } };
    },
    stop: (id) => {
      if (!id || id === blockId) {
        runtime.stop();
        void pageOp("close", {}).catch(() => {});
      }
    },
    changed: () => {},
  });
  onWorkflowChange((c) => {
    if (c.id !== wf.id || c.source === TAB_ID) return;
    if (c.deleted) {
      runtime.stop();
      void pageOp("close", {}).catch(() => {});
      return;
    }
    void sync.pull();
  });
  addEventListener("pagehide", () => {
    runtime.stop();
    void sync.flush();
    presence.dispose();
  });
  app.append(slot, cardBox, statusEl, layer.element);
  render();
  await run();
}

start().catch((e) => {
  app.replaceChildren(statusEl);
  status(String((e as Error).message ?? e));
});
