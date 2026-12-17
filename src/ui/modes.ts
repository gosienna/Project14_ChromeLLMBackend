// The extension UI's two modes, Playground and Workflows, as header tabs.

import { h } from "./dom";
import { panelHref } from "./embed";

export function modeTabs(active: "playground" | "workflows"): HTMLElement {
  const tab = (id: typeof active, href: string, label: string) =>
    h("a", { href, class: `mode-tab${id === active ? " active" : ""}`, ...(id === active ? { "aria-current": "page" } : {}) }, label);
  return h("nav", { class: "mode-tabs", "aria-label": "Mode" }, tab("playground", "playground.html", "Playground"), tab("workflows", "workflows.html", "Workflows"));
}

/**
 * Workflows' own tabs: the list of workflows here, and Drive (import from host repos, upload to
 * and pull from the user's Drive). Shown in the side panel too, where the mode tabs are hidden.
 */
export function workflowsTabs(active: "list" | "drive"): HTMLElement {
  const tab = (id: typeof active, page: string, label: string) =>
    h("a", { href: panelHref(page), class: `mode-tab${id === active ? " active" : ""}`, ...(id === active ? { "aria-current": "page" } : {}) }, label);
  return h("nav", { class: "wf-subtabs", "aria-label": "Workflows" }, tab("list", "workflows.html", "Workflows"), tab("drive", "drive.html", "Drive"));
}
