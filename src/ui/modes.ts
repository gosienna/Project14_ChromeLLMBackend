// The extension UI's two modes, Chat (the playground) and Build, as header tabs in a browser tab
// (the side panel's nav replaces them).

import { h } from "./dom";
import { panelHref } from "./embed";

export function modeTabs(active: "playground" | "workflows"): HTMLElement {
  const tab = (id: typeof active, href: string, label: string) =>
    h("a", { href, class: `mode-tab${id === active ? " active" : ""}`, ...(id === active ? { "aria-current": "page" } : {}) }, label);
  return h("nav", { class: "mode-tabs", "aria-label": "Mode" }, tab("playground", "playground.html", "Chat"), tab("workflows", "workflows.html", "Build"));
}

/**
 * Build's own tabs: the list of apps here, Drive (import from host repos, upload to and pull from
 * the user's Drive) and Skills (the skill bank). Shown in the side panel too, where the mode tabs
 * are hidden.
 */
export function workflowsTabs(active: "list" | "drive" | "skills"): HTMLElement {
  const tab = (id: typeof active, page: string, label: string) =>
    h("a", { href: panelHref(page), class: `mode-tab${id === active ? " active" : ""}`, ...(id === active ? { "aria-current": "page" } : {}) }, label);
  return h("nav", { class: "wf-subtabs", "aria-label": "Build" }, tab("list", "workflows.html", "Apps"), tab("drive", "drive.html", "Drive"), tab("skills", "skills.html", "Skills"));
}
