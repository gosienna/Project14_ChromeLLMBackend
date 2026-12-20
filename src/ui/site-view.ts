// This site: enable the site in the active tab (browser gate), see active sessions, force-stop
// stuck generations, start or stop the app blocks on the page. It follows the active tab. Shown
// in Settings (the side panel's gear) and on its own page, ui/site.html.

import type { HostStatus } from "../shared/host-protocol";
import { getSite, normalizeOrigin, originPattern } from "../shared/settings";
import { h, send } from "./dom";
import { inPanel, showPanelView } from "./embed";

export function siteView(app: HTMLElement, opts: { title: boolean }): { refresh(): Promise<void> } {
  let rendering = Promise.resolve();
  const refresh = () => (rendering = rendering.then(render, render));

  async function render() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    let origin: string | null = null;
    try {
      if (tab?.url && /^https?:/.test(tab.url)) origin = normalizeOrigin(tab.url);
    } catch {
      origin = null;
    }
    const sessions = await send<Record<string, number>>({ type: "sessions" }).catch(() => ({}) as Record<string, number>);
    const total = Object.values(sessions).reduce((a, b) => a + b, 0);

    // Only ask the host when it has sessions: asking would otherwise start it.
    const status = total ? await send<HostStatus>({ type: "admin", admin: { op: "status" } }).catch(() => null) : null;
    const running = Object.values(status?.running ?? {}).reduce((a, b) => a + b, 0);

    app.replaceChildren();
    app.append(opts.title ? h("h1", {}, "Chrome LLM platform") : "", h("p", { class: "muted small" }, `${total} active session${total === 1 ? "" : "s"}`));
    if (running) {
      // One stuck generation holds up every local request behind it; this stops them all.
      app.append(h("div", { class: "row" },
        h("span", { class: "small muted" }, `${running} request${running === 1 ? "" : "s"} running or queued`),
        h("button", { class: "danger", title: "Abort every running and queued request. An engine that doesn't stop is unloaded.", onclick: async () => { await send({ type: "admin", admin: { op: "stop" } }); await refresh(); } }, "Force stop all")));
    }

    if (origin) {
      const site = await getSite(origin);
      const permitted = await chrome.permissions.contains({ origins: [originPattern(origin)] });
      const host = new URL(origin).host;
      const card = h("div", { class: "card stack" });
      if (site && permitted) {
        const state = site.consent === "always" ? "Always allowed" : site.consent === "deny" ? "Denied" : "Asks on first use";
        card.append(
          h("p", {}, h("strong", {}, host), " is enabled"),
          h("p", { class: "small muted" }, `${state} · backend: ${site.backend} · ${sessions[origin] ?? 0} session(s)`),
          h("button", { class: "danger", onclick: async () => { await send({ type: "site:revoke", origin }); await refresh(); } }, "Revoke access"),
        );
        // Idle sessions have nothing to abort, so the stop buttons below never show for them.
        if (sessions[origin]) card.append(h("button", { title: "Destroy this site's open sessions; the site stays enabled. The page's session objects stop working.", onclick: async () => { await send({ type: "admin", admin: { op: "revokeOrigin", origin } }); await refresh(); } }, `End sessions (${sessions[origin]})`));
        const siteRunning = status?.running[origin];
        if (siteRunning) card.append(h("button", { onclick: async () => { await send({ type: "admin", admin: { op: "stop", origin } }); await refresh(); } }, `Stop this site's requests (${siteRunning})`));
      } else {
        card.append(
          h("p", {}, "Let ", h("strong", {}, host), " use window.LanguageModel?"),
          h("p", { class: "small muted" }, "The site will be asked for consent the first time it creates a session. Reload the page after enabling."),
          h("button", {
            class: "primary",
            onclick: async () => {
              // Must run in the click handler: chrome.permissions.request needs a user gesture.
              const granted = await chrome.permissions.request({ origins: [originPattern(origin!)] });
              if (!granted) return;
              await send({ type: "site:enable", origin });
              if (tab?.id) chrome.tabs.reload(tab.id);
              await refresh();
            },
          }, "Enable on this site"),
        );
      }
      app.append(card);
      if (tab?.id !== undefined) {
        const blocks = await pageBlocks(tab.id);
        if (blocks) app.append(blocks);
      }
    } else {
      app.append(h("p", { class: "muted" }, "Open a website to enable it."));
    }
    // Links to the other views; hidden in the panel, where the shell's nav has them.
    const go = (view: string, page: string) => (e: Event) => {
      e.preventDefault();
      if (inPanel()) showPanelView(view);
      else void chrome.tabs.create({ url: chrome.runtime.getURL(`ui/${page}`) });
    };
    if (opts.title) app.append(h("p", { class: "small actions panel-hide" },
      h("a", { href: "#", onclick: go("playground", "playground.html") }, "Chat"), " · ",
      h("a", { href: "#", onclick: go("workflows", "workflows.html") }, "Build"), " · ",
      h("a", { href: "#", onclick: go("settings", "options.html") }, "Settings, models and usage")));
  }

  interface ListedBlock {
    wf: string;
    block: string;
    title: string;
    running: boolean;
  }

  /** Workflow blocks that run on this page (the page overlay lists them), with Start / Stop; null when none. */
  async function pageBlocks(tabId: number): Promise<HTMLElement | null> {
    // No overlay on the page (no page block matches it): sendMessage fails.
    const r = (await chrome.tabs.sendMessage(tabId, { type: "page-overlay:list" }).catch(() => null)) as { blocks?: ListedBlock[] } | null;
    const list = r?.blocks ?? [];
    if (!list.length) return null;
    const act = (type: string, b: ListedBlock) => async () => {
      await chrome.tabs.sendMessage(tabId, { type, wf: b.wf, block: b.block }).catch(() => {});
      setTimeout(() => void refresh(), 300);
    };
    const off = (b: ListedBlock) => async () => {
      await chrome.tabs.sendMessage(tabId, { type: "page-overlay:stop", wf: b.wf, block: b.block }).catch(() => {});
      await chrome.runtime.sendMessage({ type: "page-blocks:off", wf: b.wf, block: b.block }).catch(() => {});
      setTimeout(() => void refresh(), 300);
    };
    return h("div", { class: "card stack" },
      h("p", {}, h("strong", {}, "App blocks on this page")),
      ...list.map((b) =>
        h("div", { class: "row" },
          h("span", {}, b.title),
          h("span", { class: "small muted" }, b.running ? "running" : "not started"),
          h("span", { class: "pg-spacer" }),
          // Stop switches it off for every page: a page block that is on would start again by itself.
          b.running
            ? h("button", { class: "danger small", title: "Stop it and switch it off for every page, so reloads and new URLs don't start it; switch it on again in its settings (Active on pages)", onclick: off(b) }, "Stop")
            : h("button", { class: "primary small", onclick: act("page-overlay:start", b) }, "Start"),
          b.running ? "" : h("button", { class: "danger small", title: "Switch it off for every page, so reloads and new URLs don't start it; switch it on again in its settings (Active on pages)", onclick: off(b) }, "Turn off"))));
  }

  // Follow the active tab of this window: switching tabs, or the tab going to another address.
  void chrome.windows.getCurrent().then((win) => {
    chrome.tabs.onActivated.addListener((info) => { if (info.windowId === win.id) void refresh(); });
    chrome.tabs.onUpdated.addListener((_id, change, t) => {
      if (t.active && t.windowId === win.id && (change.url || change.status === "complete")) void refresh();
    });
  });

  refresh().catch((e) => app.append(h("p", { class: "warn" }, String(e))));
  return { refresh };
}
