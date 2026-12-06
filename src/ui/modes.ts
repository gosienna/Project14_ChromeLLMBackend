// The extension UI's two modes, Playground and Workflows, as header tabs.

import { h } from "./dom";

export function modeTabs(active: "playground" | "workflows"): HTMLElement {
  const tab = (id: typeof active, href: string, label: string) =>
    h("a", { href, class: `mode-tab${id === active ? " active" : ""}`, ...(id === active ? { "aria-current": "page" } : {}) }, label);
  return h("nav", { class: "mode-tabs", "aria-label": "Mode" }, tab("playground", "playground.html", "Playground"), tab("workflows", "workflows.html", "Workflows"));
}
