// The preview under an agent chat: what the agent runs, or what the user picks to see. A picked block
// or HTML component runs in a sandbox frame of its own (AppSession.view), so looking around never
// disturbs the agent's run; other components show their text, which follows the app's changes.

import { h } from "../dom";
import { blockEntry, GLOBAL, scopeComponents, visibleComponents, type Component, type Scope, type Workflow } from "../workflow/model";
import type { AppSession } from "./app-session";

const AGENT = "agent";
const MAX_TEXT = 200_000;

interface Target { scope: Scope; component?: Component; title: string }

export class Preview {
  /** The box for the frame of the agent's run. */
  readonly agentMount = h("div", { class: "ag-preview-view" });
  readonly viewMount = h("div", { class: "ag-preview-view" });
  session!: AppSession;
  private agentTitle = "";
  private picked = AGENT;
  /** An HTML component is shown as code instead of as a page. */
  private code = false;
  /** The code the picked frame was loaded with. */
  private loaded = "";
  private options = "";
  private showing = h("span", { class: "small muted" });
  private select = h("select", { "aria-label": "Show in the preview", onchange: () => this.pick(this.select.value) });
  private codeBtn = h("button", { type: "button", class: "small", onclick: () => ((this.code = !this.code), this.load()) });
  private reloadBtn = h("button", { type: "button", class: "small", title: "Run it again, with the code as it is now", onclick: () => this.load() });
  private text = h("pre", { class: "ag-preview-text", tabindex: "0", "aria-label": "Component content" });
  private status = h("pre", { class: "small ag-preview-status", role: "status" });
  readonly element = h("details", { class: "ag-preview" },
    h("summary", {}, "Preview ", this.showing),
    h("div", { class: "row ag-preview-bar" }, this.select, this.codeBtn, this.reloadBtn),
    h("div", { class: "ag-preview-slot" }, this.agentMount, this.viewMount, this.text),
    this.status);

  constructor(private wf: () => Workflow) {}

  /** The agent runs `title` now. What the user picked stays shown. */
  agentRuns(title: string) {
    this.agentTitle = title;
    if (this.picked === AGENT) this.element.open = true;
    this.update();
  }

  /** The app changed. */
  update() {
    const wf = this.wf();
    if (this.picked !== AGENT && !this.target()) return this.pick(AGENT);
    this.fill(wf);
    const t = this.target();
    const frame = !!t && this.runs(t);
    this.agentMount.classList.toggle("ag-hidden", this.picked !== AGENT);
    this.viewMount.classList.toggle("ag-hidden", !frame);
    this.text.hidden = !t || frame;
    this.codeBtn.hidden = t?.component?.kind !== "html";
    this.codeBtn.textContent = this.code ? "Show as page" : "Show code";
    this.reloadBtn.hidden = !frame;
    this.reloadBtn.textContent = frame && this.loaded !== this.source(t) ? "Reload (changed)" : "Reload";
    this.showing.textContent = t ? `· ${t.title}` : this.agentTitle ? `· ${this.agentTitle}` : "Nothing runs yet";
    const text = t?.component && !frame ? contentText(t.component) : "";
    if (this.text.textContent !== text) this.text.textContent = text;
    this.status.textContent = frame ? this.session.viewReport() : "";
  }

  private pick(value: string) {
    this.picked = value;
    this.code = false;
    this.load();
  }

  /** Show what is picked, from the start. */
  private load() {
    const t = this.target();
    if (t && this.runs(t)) {
      this.loaded = this.source(t);
      this.session.view(t.scope, t.component);
    } else this.session.closeView();
    this.update();
  }

  private runs(t: Target) {
    return !t.component || (t.component.kind === "html" && !this.code);
  }

  /** The code that can be part of what is shown. */
  private source(t: Target) {
    return JSON.stringify(visibleComponents(this.wf(), t.scope).map((v) => v.component).filter((c) => c.kind === "html" || c.kind === "css" || c.kind === "script").map((c) => [c.name, c.content]));
  }

  private target(): Target | undefined {
    const [scope, id] = this.picked === AGENT ? [] : (JSON.parse(this.picked) as [Scope, string?]);
    if (scope === undefined) return undefined;
    const wf = this.wf();
    const block = wf.blocks.find((b) => b.id === scope);
    if (scope !== GLOBAL && !block) return undefined;
    if (!id) return block && blockEntry(block) ? { scope, title: block.title } : undefined;
    const component = scopeComponents(wf, scope).find((c) => c.id === id);
    return component && { scope, component, title: `${block?.title ?? "Global"} / ${component.name}` };
  }

  private fill(wf: Workflow) {
    const components = (scope: Scope, label: string) => ({ label, items: scopeComponents(wf, scope).map((c) => ({ value: JSON.stringify([scope, c.id]), text: c.name, off: false })) });
    const groups = [
      { label: "Blocks", items: wf.blocks.map((b) => ({ value: JSON.stringify([b.id]), text: blockEntry(b) ? b.title : `${b.title} (nothing to run)`, off: !blockEntry(b) })) },
      ...wf.blocks.map((b) => components(b.id, `Components of ${b.title}`)),
      components(GLOBAL, "Global components"),
    ].filter((g) => g.items.length);
    const first = `What the agent runs${this.agentTitle ? `: ${this.agentTitle}` : ""}`;
    // Rebuilt only when it changed: an open list would close.
    const key = JSON.stringify([first, groups]);
    if (key !== this.options) {
      this.options = key;
      this.select.replaceChildren(
        h("option", { value: AGENT }, first),
        ...groups.map((g) => h("optgroup", { label: g.label }, ...g.items.map((i) => h("option", { value: i.value, disabled: i.off }, i.text)))));
    }
    this.select.value = this.picked;
  }
}

function contentText(c: Component): string {
  let text = c.content;
  if (c.kind === "dataset") {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* shown as it is */
    }
  }
  if (!text) return "(empty)";
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (${text.length - MAX_TEXT} more characters: see the Components tab)` : text;
}
