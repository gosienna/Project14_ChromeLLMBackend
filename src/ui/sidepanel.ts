// The Chrome side panel: one nav over the extension's pages, each framed with `?panel=1`.
// A view's frame is made the first time it is shown and then kept (hidden while another view is
// up), so a playground chat or a running workflow survives switching views.

import { h } from "./dom";
import { unpanelledUrl } from "./embed";
import { getSettings } from "../shared/settings";

// My apps and Settings are always there; the rest only in developer mode (Settings → Limits and
// compatibility → Developer mode), which new installs start without.
const VIEWS = [
  { id: "apps", label: "My apps", page: "apps.html" },
  { id: "site", label: "Site", page: "site.html" },
  { id: "playground", label: "Playground", page: "playground.html" },
  { id: "workflows", label: "Workflows", page: "workflows.html" },
  { id: "skills", label: "Skills", page: "skills.html" },
  { id: "settings", label: "Settings", page: "options.html" },
] as const;
type ViewId = (typeof VIEWS)[number]["id"];
const ALWAYS: ReadonlySet<ViewId> = new Set(["apps", "settings"]);
let developer = true;
const visible = (id: ViewId) => developer || ALWAYS.has(id);

const nav = document.querySelector<HTMLElement>(".sp-nav")!;
const host = document.querySelector<HTMLElement>(".sp-views")!;
const frames = new Map<ViewId, HTMLIFrameElement>();
const buttons = new Map<ViewId, HTMLButtonElement>();
let current: ViewId = "site";

function frameFor(id: ViewId): HTMLIFrameElement {
  let frame = frames.get(id);
  if (!frame) {
    const view = VIEWS.find((v) => v.id === id)!;
    frame = h("iframe", { class: "sp-frame", title: view.label, src: `${view.page}?panel=1` }) as HTMLIFrameElement;
    frames.set(id, frame);
    host.append(frame);
  }
  return frame;
}

function show(id: ViewId) {
  current = id;
  sessionStorage.setItem("sp-view", id);
  const shown = frameFor(id);
  for (const [v, f] of frames) f.hidden = f !== shown;
  for (const [v, b] of buttons) {
    b.classList.toggle("active", v === id);
    b.setAttribute("aria-pressed", String(v === id));
  }
}

/** The shown view's page in a tab of its own. A framed workflow goes back to the list, so its canvas isn't open twice. */
async function openInTab() {
  const frame = frameFor(current);
  const href = frame.contentWindow?.location.href ?? frame.src;
  // A workflow moves itself: it stops its blocks and saves first.
  if (/\/workflow\.html/.test(href)) frame.contentWindow!.postMessage({ type: "panel:open-in-tab" }, location.origin);
  else await chrome.tabs.create({ url: unpanelledUrl(href) });
}

for (const v of VIEWS) {
  const b = h("button", { type: "button", class: "sp-tab", onclick: () => show(v.id) }, v.label) as HTMLButtonElement;
  buttons.set(v.id, b);
  nav.append(b);
}
nav.append(h("span", { class: "pg-spacer" }), h("button", { type: "button", class: "sp-tab", title: "Open this view in a browser tab", onclick: () => void openInTab() }, "Open in tab ↗"));

// Framed pages ask for a view (the Site view's links, the playground's Edit skills, for instance).
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !e.source || ![...frames.values()].some((f) => f.contentWindow === e.source)) return;
  const view = (e.data as { type?: string; view?: string })?.type === "panel:view" ? e.data.view : null;
  if (VIEWS.some((v) => v.id === view) && visible(view as ViewId)) show(view as ViewId);
});

/** Show the views developer mode allows; leave a view that went away. */
function applyMode() {
  for (const [id, b] of buttons) b.hidden = !visible(id);
  if (!visible(current)) show("apps");
}

developer = (await getSettings()).developerMode;
applyMode();
const saved = sessionStorage.getItem("sp-view") as ViewId | null;
// Developer mode opens on Site, as it always has; otherwise on My apps.
show(saved && VIEWS.some((v) => v.id === saved) && visible(saved) ? saved : developer ? "site" : "apps");
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  void getSettings().then((s) => {
    if (s.developerMode === developer) return;
    developer = s.developerMode;
    applyMode();
  });
});
