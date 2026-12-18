// The infinite canvas: a world layer moved with translate/scale. Drag the background (or hold
// Space) to pan, pinch or Ctrl/⌘ + wheel to zoom, wheel to scroll. Block nodes drag by their
// header; drag a node's ● handle onto another node to set run order; double-click empty space to
// add a block. The Global node lists the components every block shares. A node shows whether the
// block runs once or live, what it runs (a UI or code), its I/O variables, its state and where it
// runs (canvas, side panel, its own tab). A block on the canvas gets a resizable UI area under its
// node: a slot the page lays the block's frame or I/O card over (FrameLayer), zoomed with the canvas.
// Clicking a component chip on a node opens that component in the side panel's editor.

import { h } from "../dom";
import type { BlockState } from "./runtime";
import { rolesButton, type RolePickerDeps } from "./llm-roles";
import { describeMatches } from "../../shared/page-blocks";
import { blockEntry, blockLocation, blockMode, RUN_LOCATIONS, clampUiSize, DEFAULT_UI_SIZE, GLOBAL, hasUi, LOCATION_LABEL, previewValue, sequenceNumbers, type BlockLocation, type Component, type Scope, type Block, type UiSize, type Variable, type Workflow } from "./model";

export interface CanvasEvents {
  select(scope: Scope): void;
  /** Open a component of a scope in the side panel's editor (a chip on its node was clicked). */
  openComponent(scope: Scope, name: string): void;
  moveBlock(id: string, position: { x: number; y: number }): void;
  addBlock(position: { x: number; y: number }): void;
  connect(from: string, to: string): void;
  disconnect(from: string, to: string): void;
  /** Run a block (at `where`: moves it there if it runs elsewhere). */
  runBlock(id: string, where?: BlockLocation): void;
  stopBlock(id: string): void;
  /** Switch a page block off for every page (Active on pages). */
  turnOffPage(id: string): void;
  /** Open the block's start URL. */
  openTab(id: string): void;
  preview(blockId: string): void;
  /** Bring the tab the block runs in to the front. */
  focusTab(id: string): void;
  /** The user resized a block's UI area. */
  resizeUi(id: string, size: UiSize): void;
  viewChanged(view: Workflow["view"]): void;
  /** The LLM roles picker's needs ("LLMs ▾" on each node). */
  roles: RolePickerDeps;
}

/** Where the page shows a block now, for its node. */
export interface NodeInfo {
  /** Where it runs now (another page: "tab"), if it runs. */
  at?: BlockLocation;
  /** It runs in another page (its tab, or this workflow open twice). */
  elsewhere?: boolean;
  /** Give it a UI area under its node. */
  uiArea: boolean;
}

const NODE_W = 248;
const GLOBAL_POS = { x: 40, y: 80 };
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
const SVG = "http://www.w3.org/2000/svg";

const KIND_LABEL: Record<Component["kind"], string> = { script: "JS", html: "HTML", css: "CSS", dataset: "DATA", text: "TXT" };

/** A scope's components; clicking one opens it in the side panel's editor. */
function chips(components: Component[], open: (name: string) => void) {
  if (!components.length) return h("p", { class: "small muted wf-empty-chips" }, "No components");
  return h("div", { class: "wf-chips" }, ...components.map((c) =>
    h("button", {
      type: "button",
      class: `wf-chip wf-chip-${c.kind}`,
      title: `${c.kind} · ${c.content.length} chars · click to view and edit`,
      onclick: (e: Event) => (e.stopPropagation(), open(c.name)),
    }, h("b", {}, KIND_LABEL[c.kind]), " ", c.name)));
}

export class Canvas {
  readonly element = h("div", { class: "wf-canvas", tabindex: 0, "aria-label": "App canvas" });
  private world = h("div", { class: "wf-world" });
  private edges = document.createElementNS(SVG, "svg");
  private zoomLabel = h("span", { class: "small muted" });
  private wf!: Workflow;
  private selected: Scope = GLOBAL;
  private states = new Map<string, BlockState>();
  private nodes = new Map<string, HTMLElement>();
  private uiSlots = new Map<string, HTMLElement>();
  /** The block whose Run ▾ menu is open (it stays open across re-renders). */
  private menuOpen: string | null = null;
  private info: (blockId: string) => NodeInfo = () => ({ uiArea: false });
  private spaceDown = false;

  constructor(private on: CanvasEvents) {
    this.edges.classList.add("wf-edges");
    this.world.append(this.edges);
    const toolbar = h("div", { class: "wf-toolbar" },
      h("button", { type: "button", title: "Zoom out", onclick: () => this.zoomBy(1 / 1.2) }, "−"),
      this.zoomLabel,
      h("button", { type: "button", title: "Zoom in", onclick: () => this.zoomBy(1.2) }, "+"),
      h("button", { type: "button", title: "Show everything", onclick: () => this.fit() }, "Fit"),
      h("button", { type: "button", title: "Add a block", onclick: () => this.on.addBlock(this.nextFreeSpot()) }, "+ Block"));
    this.element.append(this.world, toolbar, h("p", { class: "wf-hint small muted" }, "Drag to pan · pinch or Ctrl/⌘ + wheel to zoom · double-click to add a block · drag ● onto a block to set run order"));
    this.bindPanZoom();
  }

  render(wf: Workflow, selected: Scope, states: Map<string, BlockState>, info?: (blockId: string) => NodeInfo) {
    this.wf = wf;
    this.selected = selected;
    this.states = states;
    if (info) this.info = info;
    this.nodes.clear();
    this.uiSlots.clear();
    const steps = sequenceNumbers(wf);
    const nodes = [this.globalNode(), ...wf.blocks.map((s) => this.blockNode(s, steps.get(s.id)))];
    this.world.replaceChildren(this.edges, ...nodes);
    this.applyView();
    this.drawEdges();
  }

  /** The UI area under a block's node, when it has one. */
  uiSlot(blockId: string): HTMLElement | undefined {
    return this.uiSlots.get(blockId);
  }

  get zoom(): number {
    return this.wf?.view.zoom ?? 1;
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
      h("header", { class: "wf-node-head" }, h("strong", {}, "Global"), h("span", { class: "small muted" }, "shared by every block")),
      chips(wf.globals, (name) => this.on.openComponent(GLOBAL, name)),
      varLines(wf.vars),
      h("div", { class: "row wf-node-actions" },
        wf.defaultBackend ? h("span", { class: "wf-badge", title: "Default backend" }, wf.defaultBackend) : h("span", { class: "wf-badge muted" }, "default backend")));
    el.addEventListener("pointerdown", () => this.on.select(GLOBAL));
    this.nodes.set(GLOBAL, el);
    return el;
  }

  private blockNode(block: Block, step: number | undefined) {
    const state = this.states.get(block.id) ?? "idle";
    const active = state !== "idle";
    const live = blockMode(block) === "live";
    const entry = blockEntry(block);
    const info = this.info(block.id);
    const home = blockLocation(this.wf, block);
    const where = info.at ?? home;
    const status =
      (info.elsewhere ? (info.at === "page" ? "on a page · " : "in its tab · ") : "") +
      (state === "waiting" ? "waiting for you…" : state === "live" ? "live" : active ? "running…" : block.lastRun ? `${block.lastRun.status} · ${(block.lastRun.ms / 1000).toFixed(1)} s` : "not run");
    const runIn = (e: Event, at?: BlockLocation) => {
      e.stopPropagation();
      this.menuOpen = null;
      (e.currentTarget as HTMLElement).closest("details")?.removeAttribute("open");
      this.on.runBlock(block.id, at);
    };
    const menu = h("details", { class: "wf-run-menu", ...(this.menuOpen === block.id ? { open: true } : {}), ontoggle: (e: Event) => {
      const open = (e.currentTarget as HTMLDetailsElement).open;
      if (open) this.menuOpen = block.id;
      else if (this.menuOpen === block.id) this.menuOpen = null;
    } },
      h("summary", { class: "small", title: "Run it somewhere else this time", "aria-label": "Run in…" }, "▾"),
      h("div", { class: "wf-run-menu-list" },
        ...RUN_LOCATIONS.map((loc) =>
          h("button", { type: "button", class: "small", disabled: !entry || (active && loc === where), title: active && loc !== where && (loc === "tab" || info.elsewhere) ? "Restarts it there" : "", onclick: (e: Event) => runIn(e, loc) },
            `${active ? "Move to" : live ? "Start in" : "Run in"} ${LOCATION_LABEL[loc].toLowerCase()}${loc === home ? " (default)" : ""}`)),
        // A page block: on the web page in front (the active tab, if its patterns match), in a frame of its own.
        home === "page"
          ? h("button", { type: "button", class: "small", disabled: !entry, title: block.page?.enabled ? "Starts it on the tab you're looking at (or the matching tab you used last)" : "Switch it on first: its settings → Active on pages", onclick: (e: Event) => runIn(e, "page") },
              `${live ? "Start" : "Run"} on the current web page (default)`)
          : ""));
    const head = h("header", { class: "wf-node-head", title: "Drag to move" },
      step !== undefined ? h("span", { class: "wf-block-num", title: `Step ${step} of its sequence: runs after the blocks connected before it` }, String(step)) : "",
      h("strong", { class: "wf-block-title" }, block.title),
      h("span", { class: `wf-badge wf-mode-${live ? "live" : "once"}`, title: live ? "Live: keeps running until stopped" : "Once: runs to an output, in run order" }, live ? "live" : "once"));
    const handle = h("span", { class: "wf-handle", title: "Drag onto another block: it runs after this one" }, "●");
    const stop = (e: Event) => (e.stopPropagation(), this.on.stopBlock(block.id));
    const el = h("section", {
      class: `wf-node wf-block${this.selected === block.id ? " selected" : ""}${active ? " running" : ""}${state === "waiting" ? " waiting" : ""}${state === "live" ? " live" : ""}${block.lastRun?.status === "error" ? " failed" : ""}`,
      style: `left:${block.position.x}px;top:${block.position.y}px;width:${NODE_W}px`,
      "data-scope": block.id,
    },
      head,
      block.instruction ? h("p", { class: "small wf-instruction" }, block.instruction) : "",
      block.startUrl ? h("p", { class: "small muted wf-url", title: block.startUrl }, "↗ ", block.startUrl) : "",
      home === "page"
        ? h("p", { class: "small muted wf-url", title: block.page?.enabled ? "Active: starts on these pages" : "Off: switch it on in its settings (Active on pages)" },
            block.page?.enabled ? "⧉ " : "⧉ off · ", describeMatches(block.page?.matches ?? []))
        : "",
      chips(block.components, (name) => this.on.openComponent(block.id, name)),
      varLines(block.vars),
      h("div", { class: "row wf-node-actions" },
        h("span", { class: "wf-badge", title: entry ? `Runs its ${entry.name}` : "Nothing to run yet: add a private main.js (code) or index.html (a UI)" }, entry ? (entry.kind === "html" ? "UI" : "code") : "empty"),
        h("span", { class: "wf-badge", title: "Backend for this block's LLM calls" }, block.backend ?? "inherit"),
        h("span", { class: `wf-badge wf-where`, title: `Runs in: ${LOCATION_LABEL[home]}${block.location ? "" : " (the app's default)"}` }, LOCATION_LABEL[where].toLowerCase())),
      h("div", { class: "row wf-node-actions" },
        h("span", { class: `small wf-status wf-status-${active ? state : (block.lastRun?.status ?? "none")}` }, status),
        h("span", { class: "pg-spacer" }),
        info.elsewhere ? h("button", { type: "button", class: "small", title: "Bring the tab it runs in to the front", onclick: (e: Event) => (e.stopPropagation(), this.on.focusTab(block.id)) }, "Focus tab") : "",
        block.startUrl ? h("button", { type: "button", class: "small", title: "Open the start URL in a new tab and make it this block's current tab", onclick: (e: Event) => (e.stopPropagation(), this.on.openTab(block.id)) }, "URL") : "",
        hasUi(block) && !active ? h("button", { type: "button", class: "small", title: "Show its UI without running it", onclick: (e: Event) => (e.stopPropagation(), this.on.preview(block.id)) }, "View") : "",
        // A page block that is on starts by itself on matching pages; this switches it off everywhere.
        home === "page" && block.page?.enabled && !(active && (live || state === "waiting" || info.elsewhere))
          ? h("button", { type: "button", class: "small danger", title: "Switch it off for every page: it stops where it runs and doesn't start again on reloads or new URLs until you switch it on (its settings → Active on pages)", onclick: (e: Event) => (e.stopPropagation(), this.on.turnOffPage(block.id)) }, "Turn off")
          : "",
        active && (live || state === "waiting" || info.elsewhere)
          ? h("button", { type: "button", class: "small danger", title: home === "page" && info.at === "page" ? "Stop it and switch it off for every page (switch it on again in its settings → Active on pages)" : "", onclick: stop }, "Stop")
          : h("button", { type: "button", class: "small primary", disabled: active || !entry, title: `${live ? "Start" : "Run"} it in ${LOCATION_LABEL[home].toLowerCase()}`, onclick: (e: Event) => runIn(e) }, live ? "Start" : "Run"),
        menu,
        rolesButton(this.on.roles, block.id, "canvas")),
      info.uiArea ? this.uiArea(block) : "",
      handle);
    if (info.uiArea) el.style.width = `${Math.max(NODE_W, (block.uiSize ?? DEFAULT_UI_SIZE).width + 16)}px`;
    el.addEventListener("pointerdown", () => this.on.select(block.id));
    this.dragNode(el, head, block);
    this.dragEdge(handle, block);
    this.nodes.set(block.id, el);
    return el;
  }

  /** The block's UI area: a slot sized uiSize, and a corner handle to resize it. */
  private uiArea(block: Block) {
    const size = block.uiSize ?? DEFAULT_UI_SIZE;
    const slot = h("div", { class: "wf-node-ui-slot", style: `width:${size.width}px;height:${size.height}px` });
    const grip = h("span", { class: "wf-node-ui-grip", title: "Drag to resize", "aria-hidden": "true" });
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      const start = { x: e.clientX, y: e.clientY, w: size.width, h: size.height };
      let next = size;
      const move = (ev: PointerEvent) => {
        const z = this.wf.view.zoom;
        next = clampUiSize({ width: start.w + (ev.clientX - start.x) / z, height: start.h + (ev.clientY - start.y) / z });
        slot.style.width = `${next.width}px`;
        slot.style.height = `${next.height}px`;
        const node = this.nodes.get(block.id);
        if (node) node.style.width = `${Math.max(NODE_W, next.width + 16)}px`;
        this.drawEdges();
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        grip.removeEventListener("pointercancel", up);
        if (next !== size) this.on.resizeUi(block.id, next);
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    });
    this.uiSlots.set(block.id, slot);
    return h("div", { class: "wf-node-ui" }, slot, grip);
  }

  private dragNode(el: HTMLElement, head: HTMLElement, block: Block) {
    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      head.setPointerCapture(e.pointerId);
      const start = { x: e.clientX, y: e.clientY, px: block.position.x, py: block.position.y };
      let moved = false;
      const move = (ev: PointerEvent) => {
        const z = this.wf.view.zoom;
        block.position = { x: Math.round(start.px + (ev.clientX - start.x) / z), y: Math.round(start.py + (ev.clientY - start.y) / z) };
        el.style.left = `${block.position.x}px`;
        el.style.top = `${block.position.y}px`;
        moved = true;
        this.drawEdges();
      };
      const up = () => {
        head.removeEventListener("pointermove", move);
        head.removeEventListener("pointerup", up);
        head.removeEventListener("pointercancel", up);
        if (moved) this.on.moveBlock(block.id, block.position);
      };
      head.addEventListener("pointermove", move);
      head.addEventListener("pointerup", up);
      head.addEventListener("pointercancel", up);
    });
  }

  private dragEdge(handle: HTMLElement, block: Block) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      handle.setPointerCapture(e.pointerId);
      const temp = document.createElementNS(SVG, "path");
      temp.classList.add("wf-edge", "wf-edge-temp");
      this.edges.append(temp);
      const from = this.port(block.id, "out");
      const move = (ev: PointerEvent) => {
        const to = this.toWorld(ev.clientX, ev.clientY);
        temp.setAttribute("d", curve(from, to));
      };
      const up = (ev: PointerEvent) => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        temp.remove();
        const target = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>(".wf-block");
        const to = target?.dataset.scope;
        if (to && to !== block.id) this.on.connect(block.id, to);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
  }

  // ---- Edges --------------------------------------------------------------------

  private port(id: string, side: "in" | "out") {
    const el = this.nodes.get(id);
    const block = this.wf.blocks.find((s) => s.id === id);
    if (!el || !block) return { x: 0, y: 0 };
    const hgt = el.offsetHeight || 120;
    return { x: block.position.x + (side === "out" ? el.offsetWidth || NODE_W : 0), y: block.position.y + Math.min(hgt / 2, 60) };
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
    const boxes = [{ x: GLOBAL_POS.x, y: GLOBAL_POS.y }, ...this.wf.blocks.map((s) => s.position)];
    const minX = Math.min(...boxes.map((b) => b.x)) - 40;
    const minY = Math.min(...boxes.map((b) => b.y)) - 40;
    const maxX = Math.max(...this.wf.blocks.map((b) => b.position.x + (this.nodes.get(b.id)?.offsetWidth ?? NODE_W)), GLOBAL_POS.x + NODE_W) + 40;
    const maxY = Math.max(...boxes.map((b) => b.y)) + 260;
    const r = this.element.getBoundingClientRect();
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(r.width / (maxX - minX), r.height / (maxY - minY), 1.2)));
    this.wf.view = { zoom, x: -minX * zoom + (r.width - (maxX - minX) * zoom) / 2, y: -minY * zoom + (r.height - (maxY - minY) * zoom) / 2 };
    this.viewChanged();
  }

  /** A spot right of the last block, for "+ Block". */
  nextFreeSpot() {
    const last = this.wf.blocks.at(-1);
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
      this.on.addBlock(this.toWorld(e.clientX, e.clientY));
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
    ...shown.map((v) => h("li", { class: "small", title: `${v.name} (${[v.io, v.type, v.kind].filter(Boolean).join(", ")})${v.description ? `: ${v.description}` : ""}\n${previewValue(v.value, 400)}`, "data-var": v.name },
      v.io ? h("span", { class: `wf-io wf-io-${v.io}`, title: v.io === "input" ? "Input" : "Output" }, v.io === "input" ? "in" : "out") : "",
      h("code", {}, v.name), " = ", previewValue(v.value, 40))),
    vars.length > shown.length ? h("li", { class: "small muted" }, `+${vars.length - shown.length} more`) : "");
}
