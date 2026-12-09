// The infinite canvas: a world layer moved with translate/scale. Drag the background (or hold
// Space) to pan, pinch or Ctrl/⌘ + wheel to zoom, wheel to scroll. Step nodes drag by their
// header; drag a node's ● handle onto another node to set run order; double-click empty space to
// add a step. The Global node lists the components every step shares.

import { h } from "../dom";
import { hasApp } from "./app";
import type { StepState } from "./runtime";
import { GLOBAL, isAppStep, previewValue, type Component, type Scope, type Step, type Variable, type Workflow } from "./model";

export interface CanvasEvents {
  select(scope: Scope): void;
  moveStep(id: string, position: { x: number; y: number }): void;
  addStep(position: { x: number; y: number }): void;
  connect(from: string, to: string): void;
  disconnect(from: string, to: string): void;
  runStep(id: string): void;
  openTab(id: string): void;
  preview(scope: Scope): void;
  viewChanged(view: Workflow["view"]): void;
}

const NODE_W = 248;
const GLOBAL_POS = { x: 40, y: 80 };
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
const SVG = "http://www.w3.org/2000/svg";

const KIND_LABEL: Record<Component["kind"], string> = { script: "JS", html: "HTML", css: "CSS", dataset: "DATA", text: "TXT" };

function chips(components: Component[]) {
  if (!components.length) return h("p", { class: "small muted wf-empty-chips" }, "No components");
  return h("div", { class: "wf-chips" }, ...components.map((c) => h("span", { class: `wf-chip wf-chip-${c.kind}`, title: `${c.kind} · ${c.content.length} chars` }, h("b", {}, KIND_LABEL[c.kind]), " ", c.name)));
}

export class Canvas {
  readonly element = h("div", { class: "wf-canvas", tabindex: 0, "aria-label": "Workflow canvas" });
  private world = h("div", { class: "wf-world" });
  private edges = document.createElementNS(SVG, "svg");
  private zoomLabel = h("span", { class: "small muted" });
  private wf!: Workflow;
  private selected: Scope = GLOBAL;
  private states = new Map<string, StepState>();
  private nodes = new Map<string, HTMLElement>();
  private spaceDown = false;

  constructor(private on: CanvasEvents) {
    this.edges.classList.add("wf-edges");
    this.world.append(this.edges);
    const toolbar = h("div", { class: "wf-toolbar" },
      h("button", { type: "button", title: "Zoom out", onclick: () => this.zoomBy(1 / 1.2) }, "−"),
      this.zoomLabel,
      h("button", { type: "button", title: "Zoom in", onclick: () => this.zoomBy(1.2) }, "+"),
      h("button", { type: "button", title: "Show everything", onclick: () => this.fit() }, "Fit"),
      h("button", { type: "button", title: "Add a step", onclick: () => this.on.addStep(this.nextFreeSpot()) }, "+ Step"));
    this.element.append(this.world, toolbar, h("p", { class: "wf-hint small muted" }, "Drag to pan · pinch or Ctrl/⌘ + wheel to zoom · double-click to add a step · drag ● onto a step to set run order"));
    this.bindPanZoom();
  }

  render(wf: Workflow, selected: Scope, states: Map<string, StepState>) {
    this.wf = wf;
    this.selected = selected;
    this.states = states;
    this.nodes.clear();
    const nodes = [this.globalNode(), ...wf.steps.map((s, i) => this.stepNode(s, i))];
    this.world.replaceChildren(this.edges, ...nodes);
    this.applyView();
    this.drawEdges();
  }

  /** Move the selection highlight without rebuilding (a drag may be starting on the node). */
  setSelected(scope: Scope) {
    this.selected = scope;
    for (const [id, el] of this.nodes) el.classList.toggle("selected", id === scope);
  }

  // ---- Nodes --------------------------------------------------------------------

  private globalNode() {
    const wf = this.wf;
    const el = h("section", { class: `wf-node wf-global${this.selected === GLOBAL ? " selected" : ""}`, style: `left:${GLOBAL_POS.x}px;top:${GLOBAL_POS.y}px;width:${NODE_W}px`, "data-scope": GLOBAL },
      h("header", { class: "wf-node-head" }, h("strong", {}, "Global"), h("span", { class: "small muted" }, "shared by every step")),
      chips(wf.globals),
      varLines(wf.vars),
      h("div", { class: "row wf-node-actions" },
        wf.defaultBackend ? h("span", { class: "wf-badge", title: "Default backend" }, wf.defaultBackend) : h("span", { class: "wf-badge muted" }, "default backend"),
        hasApp(wf, GLOBAL) ? h("button", { type: "button", class: "small", onclick: (e: Event) => (e.stopPropagation(), this.on.preview(GLOBAL)) }, "App") : ""));
    el.addEventListener("pointerdown", () => this.on.select(GLOBAL));
    this.nodes.set(GLOBAL, el);
    return el;
  }

  private stepNode(step: Step, index: number) {
    const state = this.states.get(step.id) ?? "idle";
    const running = state !== "idle";
    const status = state === "waiting" ? "waiting for you…" : running ? "running…" : step.lastRun ? `${step.lastRun.status} · ${(step.lastRun.ms / 1000).toFixed(1)} s` : "not run";
    const head = h("header", { class: "wf-node-head", title: "Drag to move" },
      h("span", { class: "wf-step-num" }, String(index + 1)),
      h("strong", { class: "wf-step-title" }, step.title));
    const handle = h("span", { class: "wf-handle", title: "Drag onto another step: it runs after this one" }, "●");
    const el = h("section", {
      class: `wf-node wf-step${this.selected === step.id ? " selected" : ""}${running ? " running" : ""}${state === "waiting" ? " waiting" : ""}${step.lastRun?.status === "error" ? " failed" : ""}`,
      style: `left:${step.position.x}px;top:${step.position.y}px;width:${NODE_W}px`,
      "data-scope": step.id,
    },
      head,
      step.instruction ? h("p", { class: "small wf-instruction" }, step.instruction) : "",
      step.startUrl ? h("p", { class: "small muted wf-url", title: step.startUrl }, "↗ ", step.startUrl) : "",
      chips(step.components),
      varLines(step.vars),
      h("div", { class: "row wf-node-actions" },
        h("span", { class: "wf-badge", title: "Backend for this step's LLM calls" }, step.backend ?? "inherit"),
        h("span", { class: `small wf-status wf-status-${running ? state : (step.lastRun?.status ?? "none")}` }, status),
        h("span", { class: "pg-spacer" }),
        step.startUrl ? h("button", { type: "button", class: "small", title: "Open the start URL in a new tab and make it this step's current tab", onclick: (e: Event) => (e.stopPropagation(), this.on.openTab(step.id)) }, "Tab") : "",
        isAppStep(this.wf, step) ? h("span", { class: "wf-badge", title: "App step: running it shows its app (index.html), which ends the step" }, "app") : "",
        hasApp(this.wf, step.id) ? h("button", { type: "button", class: "small", onclick: (e: Event) => (e.stopPropagation(), this.on.preview(step.id)) }, "App") : "",
        h("button", { type: "button", class: "small primary", disabled: running, onclick: (e: Event) => (e.stopPropagation(), this.on.runStep(step.id)) }, "Run")),
      handle);
    el.addEventListener("pointerdown", () => this.on.select(step.id));
    this.dragNode(el, head, step);
    this.dragEdge(handle, step);
    this.nodes.set(step.id, el);
    return el;
  }

  private dragNode(el: HTMLElement, head: HTMLElement, step: Step) {
    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      head.setPointerCapture(e.pointerId);
      const start = { x: e.clientX, y: e.clientY, px: step.position.x, py: step.position.y };
      let moved = false;
      const move = (ev: PointerEvent) => {
        const z = this.wf.view.zoom;
        step.position = { x: Math.round(start.px + (ev.clientX - start.x) / z), y: Math.round(start.py + (ev.clientY - start.y) / z) };
        el.style.left = `${step.position.x}px`;
        el.style.top = `${step.position.y}px`;
        moved = true;
        this.drawEdges();
      };
      const up = () => {
        head.removeEventListener("pointermove", move);
        head.removeEventListener("pointerup", up);
        head.removeEventListener("pointercancel", up);
        if (moved) this.on.moveStep(step.id, step.position);
      };
      head.addEventListener("pointermove", move);
      head.addEventListener("pointerup", up);
      head.addEventListener("pointercancel", up);
    });
  }

  private dragEdge(handle: HTMLElement, step: Step) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      handle.setPointerCapture(e.pointerId);
      const temp = document.createElementNS(SVG, "path");
      temp.classList.add("wf-edge", "wf-edge-temp");
      this.edges.append(temp);
      const from = this.port(step.id, "out");
      const move = (ev: PointerEvent) => {
        const to = this.toWorld(ev.clientX, ev.clientY);
        temp.setAttribute("d", curve(from, to));
      };
      const up = (ev: PointerEvent) => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        temp.remove();
        const target = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>(".wf-step");
        const to = target?.dataset.scope;
        if (to && to !== step.id) this.on.connect(step.id, to);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
  }

  // ---- Edges --------------------------------------------------------------------

  private port(id: string, side: "in" | "out") {
    const el = this.nodes.get(id);
    const step = this.wf.steps.find((s) => s.id === id);
    if (!el || !step) return { x: 0, y: 0 };
    const hgt = el.offsetHeight || 120;
    return { x: step.position.x + (side === "out" ? NODE_W : 0), y: step.position.y + Math.min(hgt / 2, 60) };
  }

  private drawEdges() {
    const paths: Element[] = [];
    for (const e of this.wf.edges) {
      if (!this.nodes.has(e.from) || !this.nodes.has(e.to)) continue;
      const a = this.port(e.from, "out");
      const b = this.port(e.to, "in");
      const path = document.createElementNS(SVG, "path");
      path.classList.add("wf-edge");
      path.setAttribute("d", curve(a, b));
      path.setAttribute("marker-end", "url(#wf-arrow)");
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const g = document.createElementNS(SVG, "g");
      g.classList.add("wf-edge-remove");
      g.setAttribute("transform", `translate(${mid.x},${mid.y})`);
      const circle = document.createElementNS(SVG, "circle");
      circle.setAttribute("r", "8");
      const title = document.createElementNS(SVG, "title");
      title.textContent = "Remove this connection";
      const x = document.createElementNS(SVG, "text");
      x.setAttribute("text-anchor", "middle");
      x.setAttribute("dy", "4");
      x.textContent = "×";
      g.append(circle, x, title);
      g.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      g.addEventListener("click", () => this.on.disconnect(e.from, e.to));
      paths.push(path, g);
    }
    const defs = document.createElementNS(SVG, "defs");
    defs.innerHTML = '<marker id="wf-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="wf-arrow"/></marker>';
    this.edges.replaceChildren(defs, ...paths);
  }

  // ---- Pan and zoom -----------------------------------------------------------------

  private applyView() {
    const { x, y, zoom } = this.wf.view;
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    this.zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    this.element.style.backgroundPosition = `${x}px ${y}px`;
    this.element.style.backgroundSize = `${24 * zoom}px ${24 * zoom}px`;
  }

  private toWorld(clientX: number, clientY: number) {
    const r = this.element.getBoundingClientRect();
    const { x, y, zoom } = this.wf.view;
    return { x: (clientX - r.left - x) / zoom, y: (clientY - r.top - y) / zoom };
  }

  private viewTimer: ReturnType<typeof setTimeout> | undefined;
  private viewChanged() {
    this.applyView();
    clearTimeout(this.viewTimer);
    this.viewTimer = setTimeout(() => this.on.viewChanged(this.wf.view), 400);
  }

  private zoomAt(factor: number, clientX: number, clientY: number) {
    const v = this.wf.view;
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.zoom * factor));
    const r = this.element.getBoundingClientRect();
    const px = clientX - r.left;
    const py = clientY - r.top;
    // Keep the point under the cursor in place.
    v.x = px - ((px - v.x) * zoom) / v.zoom;
    v.y = py - ((py - v.y) * zoom) / v.zoom;
    v.zoom = zoom;
    this.viewChanged();
  }

  zoomBy(factor: number) {
    const r = this.element.getBoundingClientRect();
    this.zoomAt(factor, r.left + r.width / 2, r.top + r.height / 2);
  }

  /** Fit every node in view. */
  fit() {
    const boxes = [{ x: GLOBAL_POS.x, y: GLOBAL_POS.y }, ...this.wf.steps.map((s) => s.position)];
    const minX = Math.min(...boxes.map((b) => b.x)) - 40;
    const minY = Math.min(...boxes.map((b) => b.y)) - 40;
    const maxX = Math.max(...boxes.map((b) => b.x)) + NODE_W + 40;
    const maxY = Math.max(...boxes.map((b) => b.y)) + 260;
    const r = this.element.getBoundingClientRect();
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(r.width / (maxX - minX), r.height / (maxY - minY), 1.2)));
    this.wf.view = { zoom, x: -minX * zoom + (r.width - (maxX - minX) * zoom) / 2, y: -minY * zoom + (r.height - (maxY - minY) * zoom) / 2 };
    this.viewChanged();
  }

  /** A spot right of the last step, for "+ Step". */
  nextFreeSpot() {
    const last = this.wf.steps.at(-1);
    return last ? { x: last.position.x + NODE_W + 72, y: last.position.y } : { x: GLOBAL_POS.x + NODE_W + 72, y: GLOBAL_POS.y };
  }

  private isBackground(t: EventTarget | null) {
    return t === this.element || t === this.world || t === this.edges;
  }

  private bindPanZoom() {
    const el = this.element;
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      if (!this.isBackground(e.target) && !(this.spaceDown && e.button === 0)) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      el.classList.add("panning");
      const start = { x: e.clientX, y: e.clientY, vx: this.wf.view.x, vy: this.wf.view.y };
      const move = (ev: PointerEvent) => {
        this.wf.view.x = start.vx + ev.clientX - start.x;
        this.wf.view.y = start.vy + ev.clientY - start.y;
        this.viewChanged();
      };
      const up = () => {
        el.classList.remove("panning");
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    });
    el.addEventListener("wheel", (e) => {
      // Scrolling inside a node's own scrollable content stays there.
      if ((e.target as HTMLElement).closest?.(".wf-node") && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) this.zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
      else {
        this.wf.view.x -= e.deltaX;
        this.wf.view.y -= e.deltaY;
        this.viewChanged();
      }
    }, { passive: false });
    el.addEventListener("dblclick", (e) => {
      if (!this.isBackground(e.target)) return;
      this.on.addStep(this.toWorld(e.clientX, e.clientY));
    });
    window.addEventListener("keydown", (e) => {
      if (e.code === "Space" && !isTyping(e.target)) {
        this.spaceDown = true;
        el.classList.add("pan-ready");
      }
    });
    window.addEventListener("keyup", (e) => {
      if (e.code === "Space") {
        this.spaceDown = false;
        el.classList.remove("pan-ready");
      }
    });
  }
}

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

function curve(a: { x: number; y: number }, b: { x: number; y: number }) {
  const dx = Math.max(40, Math.abs(b.x - a.x) / 2);
  return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
}

/** Up to 3 variables as "name = value" lines, so a run's progress shows on the card. */
function varLines(vars: Variable[] | undefined) {
  if (!vars?.length) return "";
  const shown = vars.slice(0, 3);
  return h("ul", { class: "wf-node-vars" },
    ...shown.map((v) => h("li", { class: "small", title: `${v.name} (${v.kind})${v.description ? `: ${v.description}` : ""}\n${previewValue(v.value, 400)}`, "data-var": v.name },
      h("code", {}, v.name), " = ", previewValue(v.value, 40))),
    vars.length > shown.length ? h("li", { class: "small muted" }, `+${vars.length - shown.length} more`) : "");
}
