// Pages framed in the Chrome side panel shell (ui/sidepanel.html) carry `?panel=1`. There the
// shell's nav replaces each page's own mode tabs and Settings link, and links that stay inside
// the frame keep the flag.

export function inPanel(): boolean {
  return new URLSearchParams(location.search).has("panel");
}

/** `href` (relative to ui/) with `panel=1` added when this page is in the panel. */
export function panelHref(href: string): string {
  if (!inPanel()) return href;
  const url = new URL(href, location.href);
  url.searchParams.set("panel", "1");
  return url.pathname.split("/").pop()! + url.search + url.hash;
}

/** This page's address without the panel flag: for opening it in a tab or window of its own. */
export function unpanelledUrl(href = location.href): string {
  const url = new URL(href);
  url.searchParams.delete("panel");
  return url.href;
}

/** Ask the shell to show a view (`site`, `playground`, `workflows`, `skills`, `settings`). */
export function showPanelView(view: string): void {
  window.parent?.postMessage({ type: "panel:view", view }, location.origin);
}

if (inPanel()) document.documentElement.classList.add("in-panel");
