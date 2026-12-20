// The Chrome side panel: one nav over the extension's pages, each framed with `?panel=1`.
// A view's frame is made the first time it is shown and then kept (hidden while another view is
// up), so a playground chat or a running workflow survives switching views.

import { h } from "./dom";
import { unpanelledUrl } from "./embed";

// The same three views and the gear in every build: My apps (the default), Chat (the playground)
// and Build; Settings behind the gear. Site lives in Settings, Skills under Build.
const VIEWS = [
  { id: "apps", label: "My apps", page: "apps.html" },
  { id: "playground", label: "Chat", page: "playground.html" },
  { id: "workflows", label: "Build", page: "workflows.html" },
  { id: "settings", label: "Settings", page: "options.html" },
] as const;
type ViewId = (typeof VIEWS)[number]["id"];
/** Views that moved: Site into Settings, Skills into Build. */
const MOVED: Record<string, { view: ViewId; page?: string }> = {
  site: { view: "settings", page: "options.html#site" },
  skills: { view: "workflows", page: "skills.html" },
};

const nav = document.querySelector<HTMLElement>(".sp-nav")!;
const host = document.querySelector<HTMLElement>(".sp-views")!;
const frames = new Map<ViewId, HTMLIFrameElement>();
const buttons = new Map<ViewId, HTMLButtonElement>();
let current: ViewId = "apps";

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

/** Whether a My apps frame is on its own pages: My apps, or an app it opened (`&app=1`). */
function onAppsPage(frame: HTMLIFrameElement): boolean {
  try {
    const url = new URL(frame.contentWindow?.location.href ?? frame.src, location.href);
    return /\/apps\.html$/.test(url.pathname) || (/\/workflow\.html$/.test(url.pathname) && url.searchParams.get("app") === "1");
  } catch {
    return true;
  }
}

function show(id: ViewId) {
  current = id;
  // The My apps view shows only My apps and its apps: anything else goes back to My apps.
  const apps = frames.get("apps");
  if (id === "apps" && apps && !onAppsPage(apps)) apps.src = "apps.html?panel=1";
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
  if (v.id === "settings") continue;
  const b = h("button", { type: "button", class: "sp-tab", onclick: () => show(v.id) }, v.label) as HTMLButtonElement;
  buttons.set(v.id, b);
  nav.append(b);
}
const gear = h("button", { type: "button", class: "sp-tab sp-gear", title: "Settings", "aria-label": "Settings", onclick: () => show("settings") }, "⚙") as HTMLButtonElement;
buttons.set("settings", gear);
nav.append(
  h("span", { class: "pg-spacer" }),
  h("button", { type: "button", class: "sp-tab", title: "Open this view in a browser tab", "aria-label": "Open in tab", onclick: () => void openInTab() }, "↗"),
  gear);

/** Show `id` with its frame at `page` (a moved view's page), unless it is there already. */
function showAt(id: ViewId, page: string) {
  const frame = frameFor(id);
  const [path, hash] = page.split("#");
  let there = "";
  try {
    there = new URL(frame.contentWindow?.location.href ?? frame.src, location.href).pathname;
  } catch {}
  if (!there.endsWith(`/${path}`)) frame.src = `${path}?panel=1${hash ? `#${hash}` : ""}`;
  else if (hash) frame.contentWindow?.document.getElementById(hash)?.scrollIntoView();
  show(id);
}

/** My apps' Edit: the Build view with that workflow's canvas. A canvas of the same workflow already there stays as it is. */
function editWorkflow(id: string) {
  const href = `workflow.html?id=${encodeURIComponent(id)}`;
  const frame = frameFor("workflows");
  let there: URL | null = null;
  try {
    there = new URL(frame.contentWindow?.location.href ?? frame.src, location.href);
  } catch {}
  const same = !!there && /\/workflow\.html$/.test(there.pathname) && there.searchParams.get("id") === id && !there.searchParams.has("block");
  if (!same) frame.src = `${href}&panel=1`;
  show("workflows");
}

// Framed pages ask for a view (the Site view's links, the playground's Edit skills, for instance).
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !e.source || ![...frames.values()].some((f) => f.contentWindow === e.source)) return;
  const data = e.data as { type?: string; id?: unknown };
  if (data?.type === "panel:edit-workflow") {
    if (typeof data.id === "string" && data.id.length > 0 && data.id.length <= 200) editWorkflow(data.id);
    return;
  }
  const view = (e.data as { type?: string; view?: string })?.type === "panel:view" ? (e.data as { view?: string }).view : null;
  if (typeof view !== "string") return;
  const moved = MOVED[view];
  if (moved) showAt(moved.view, moved.page!);
  else if (VIEWS.some((v) => v.id === view)) show(view as ViewId);
});

const saved = sessionStorage.getItem("sp-view");
show(VIEWS.some((v) => v.id === saved) ? (saved as ViewId) : MOVED[saved ?? ""]?.view ?? "apps");
