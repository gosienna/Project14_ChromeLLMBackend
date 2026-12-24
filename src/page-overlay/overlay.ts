// The page-block overlay: a content script (isolated world) registered only for the URL patterns of
// the user's active page blocks (background/page-blocks.ts). It
// - asks the worker which blocks run on this page (the worker matches the URL Chrome reports and
//   returns one-time tokens), and shows each as a launcher chip or starts it at once;
// - holds each running block's *surface*: a transparent, borderless iframe of ui/page-block.html
//   (the block runs there, in its own sandbox frame) inside a closed shadow root, placed by
//   geometry only (fixed, anchored to an element, dragged). The block's own HTML draws everything
//   inside it; the extension's small badge (drag, minimize, stop) always stays on top of it, shown
//   while the pointer is over the block or the badge has focus;
// - serves the frame's DOM operations on a port the frame opens to this tab (api.page): read, fill,
//   click, insert sanitized HTML, add CSS, highlight, listen to events. Everything a block added is
//   removed when it stops. Block code never runs in the page. A target may reach into a frame of
//   the page's own origin ("#frame >>> selector"); frames of other sites stay out of reach. Nodes in
//   a frame belong to its own realm, so nothing here may test them with instanceof.

import { ALLOWED_TAGS, cleanAttr, isExtensionPage, cleanCss, DEFAULT_SURFACE, DROPPED_TAGS, type PageBlockEntry, type QueryReply } from "../shared/page-blocks";
import type { SurfaceGeometry } from "../ui/workflow/model";

type Entry = PageBlockEntry & { token: string };
type Target = string | undefined;

const FRAME_URL = chrome.runtime.getURL("ui/page-block.html");
const MAX_TEXT = 100_000;
const MAX_ITEMS = 500;
const FRAME_SEP = ">>>";     // "#frame >>> .in-it": a target in a same-origin frame
const MAX_FRAME_DEPTH = 5;
const POINTER_MS = 100;   // api.page.on("pointer"): at most ten a second


function start() {
  const host = document.createElement("llm-page-blocks");
  host.style.cssText = "all: initial !important; position: fixed !important; inset: 0 !important; pointer-events: none !important; z-index: 2147483647 !important; display: block !important;";
  const root = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = OVERLAY_CSS;
  const launchers = document.createElement("div");
  launchers.className = "launchers";
  root.append(style, launchers);
  const attach = () => {
    if (!host.isConnected) document.documentElement.append(host);
  };
  attach();
  // Some sites rebuild <html>'s children; put the host back.
  new MutationObserver(attach).observe(document.documentElement, { childList: true });

  const surfaces = new Map<string, Surface>();
  let entries: Entry[] = [];

  async function refresh() {
    let reply: QueryReply;
    try {
      reply = (await chrome.runtime.sendMessage({ type: "page-blocks:query" })) as QueryReply;
    } catch {
      return;
    }
    entries = reply?.blocks ?? [];
    const keys = new Set(entries.map(key));
    // Blocks that no longer match this URL stop.
    for (const [k, s] of surfaces) if (!keys.has(k)) s.close();
    renderLaunchers();
    for (const e of entries) if (e.start === "auto" && !surfaces.has(key(e)) && !dismissed.has(key(e))) openEntry(e);
  }

  function renderLaunchers() {
    launchers.replaceChildren(
      ...entries
        .filter((e) => !surfaces.has(key(e)))
        .map((e) => {
          const b = document.createElement("button");
          b.className = "launcher";
          b.type = "button";
          b.title = `Start "${e.title}" (an app block) on this page`;
          b.textContent = `▶ ${e.title}`;
          b.onclick = () => void open(e.block, e.wf);
          return b;
        }),
    );
  }

  const dismissed = new Set<string>();

  /** Start a block (a fresh token: the one from the last query may have expired). */
  async function open(block: string, wf: string): Promise<boolean> {
    await refresh();
    const e = entries.find((x) => x.block === block && x.wf === wf);
    if (e && !surfaces.has(key(e))) openEntry(e);
    return !!e;
  }

  function openEntry(e: Entry) {
    const s = new Surface(e, root, () => {
      surfaces.delete(key(e));
      void refresh();
    }, (why) => {
      if (why === "user" || why === "off") dismissed.add(key(e));
      // Off: switched off for every page, so reloads and new URLs don't start it again.
      if (why === "off") {
        entries = entries.filter((x) => key(x) !== key(e));
        void chrome.runtime.sendMessage({ type: "page-blocks:off", wf: e.wf, block: e.block }).catch(() => {}).finally(() => void refresh());
      }
    });
    surfaces.set(key(e), s);
    renderLaunchers();
  }

  // The frame opens a port to this tab named after its token.
  chrome.runtime.onConnect.addListener((port) => {
    if (port.sender?.id !== chrome.runtime.id || !isExtensionPage(port.sender.url, "/ui/page-block.html", chrome.runtime.id)) return;
    const s = [...surfaces.values()].find((x) => port.name === `page-block:${x.entry.token}`);
    if (!s) return port.disconnect();
    s.connect(port);
  });

  // The side panel's Site page starts and stops page blocks on this tab.
  chrome.runtime.onMessage.addListener((m: { type?: string; block?: string; wf?: string }, sender, sendResponse) => {
    // Extension pages only (the side panel's Site view), not other content scripts.
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith("chrome-extension://")) return;
    if (m?.type === "page-overlay:list") {
      sendResponse({ blocks: entries.map((e) => ({ wf: e.wf, block: e.block, title: e.title, running: surfaces.has(key(e)) })) });
    } else if (m?.type === "page-overlay:start" && m.block && m.wf) {
      dismissed.delete(`${m.wf}:${m.block}`);
      void open(m.block, m.wf).then((ok) => sendResponse({ ok }));
      return true;
    } else if (m?.type === "page-overlay:stop" && m.block && m.wf) {
      surfaces.get(`${m.wf}:${m.block}`)?.close("user");
      sendResponse({ ok: true });
    }
  });

  // Single-page apps: re-match on URL changes.
  let lastUrl = location.href;
  const onUrl = () => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    for (const s of surfaces.values()) s.emitAll("navigate", { url: location.href });
    void refresh();
  };
  const nav = (globalThis as unknown as { navigation?: EventTarget }).navigation;
  nav?.addEventListener("navigatesuccess", onUrl);
  setInterval(onUrl, 1000);
  addEventListener("popstate", onUrl);

  void refresh();
}

const key = (e: { wf: string; block: string }) => `${e.wf}:${e.block}`;

// ---- A running block on the page ------------------------------------------------------

interface Sub {
  event: string;
  selector?: string;
  preventDefault: boolean;
  off(): void;
}

class Surface {
  readonly box = document.createElement("div");
  private frame = document.createElement("iframe");
  private port: chrome.runtime.Port | null = null;
  private geom: SurfaceGeometry;
  /** Elements handed to the block as refs ("@e1"). */
  private refs = new Map<string, WeakRef<Element>>();
  private refOf = new WeakMap<Element, string>();
  private nRef = 0;
  /** What this block added to the page, removed when it stops. */
  private added = new Set<Element>();
  private highlights = new Map<string, { el: HTMLElement; outline: string; offset: string }>();
  private subs = new Map<string, Sub>();
  private nSub = 0;
  private dragFrom: { left: number; top: number } | null = null;
  private anchorTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(
    readonly entry: Entry,
    root: ShadowRoot,
    private onClosed: () => void,
    private onUserClose: (why: "user" | "off" | "done") => void,
  ) {
    this.geom = entry.surface ?? {};
    this.box.className = "surface";
    this.frame.src = `${FRAME_URL}#${entry.token}`;
    this.frame.title = `App block: ${entry.title}`;
    this.frame.setAttribute("allowtransparency", "true");
    const badge = document.createElement("div");
    badge.className = "badge";
    const grip = button("⠿", "Drag to move", "grip");
    const min = button("–", "Minimize to a launcher (the block keeps running)", "");
    const close = button("✕", `Stop "${entry.title}" and switch it off: it won't start again on reloads or other pages until you switch it on in its settings (Active on pages)`, "");
    badge.append(grip, min, close);
    close.onclick = (ev) => {
      if (ev.isTrusted) this.close("off");
    };
    min.onclick = () => this.box.classList.toggle("minimized");
    grip.addEventListener("pointerdown", (ev) => this.gripDrag(ev, grip));
    const mini = button(`▶ ${entry.title}`, "Show the block again", "mini");
    mini.onclick = () => this.box.classList.remove("minimized");
    this.box.append(this.frame, badge, mini);
    root.append(this.box);
    this.layout();
    addEventListener("resize", this.layoutSoon);
    addEventListener("scroll", this.layoutSoon, true);
  }

  private layoutSoon = () => requestAnimationFrame(() => this.layout());

  connect(port: chrome.runtime.Port) {
    this.port?.disconnect();
    this.port = port;
    port.onMessage.addListener((m: { id?: unknown; op?: unknown; args?: unknown }) => {
      if (typeof m?.id !== "number" || typeof m.op !== "string") return;
      const id = m.id;
      Promise.resolve()
        .then(() => this.op(String(m.op), (m.args && typeof m.args === "object" ? m.args : {}) as Record<string, unknown>))
        .then(
          (result) => port.postMessage({ id, result: result ?? null }),
          (e: Error) => port.postMessage({ id, error: e?.message ?? String(e) }),
        );
    });
    // The frame went (stopped, reloaded, closed): whatever it added goes.
    port.onDisconnect.addListener(() => {
      if (this.port === port) {
        this.port = null;
        this.cleanup();
      }
    });
  }

  close(why: "user" | "off" | "done" = "done") {
    if (this.closed) return;
    this.closed = true;
    this.onUserClose(why);
    this.cleanup();
    this.port?.disconnect();
    this.box.remove();
    removeEventListener("resize", this.layoutSoon);
    removeEventListener("scroll", this.layoutSoon, true);
    clearInterval(this.anchorTimer);
    this.onClosed();
  }

  emitAll(event: string, value: unknown) {
    for (const [id, s] of this.subs) if (s.event === event) this.emit(id, value);
  }

  private emit(sub: string, value: unknown) {
    this.port?.postMessage({ event: sub, value });
  }

  private cleanup() {
    for (const s of this.subs.values()) s.off();
    this.subs.clear();
    for (const el of this.added) el.remove();
    this.added.clear();
    for (const h of this.highlights.values()) {
      h.el.style.outline = h.outline;
      h.el.style.outlineOffset = h.offset;
    }
    this.highlights.clear();
  }

  // ---- Geometry ----

  private layout() {
    const g = this.geom;
    const s = this.box.style;
    s.cssText = "";
    s.zIndex = String(g.z ?? 0);
    this.box.classList.toggle("hidden", !!g.hidden);
    this.box.classList.toggle("nodrag", g.drag === false);
    const place = g.place ?? (g.anchor ? {} : DEFAULT_SURFACE.place);
    const width = place.width ?? (g.anchor ? "320px" : DEFAULT_SURFACE.place.width!);
    const height = place.height ?? (g.anchor ? "160px" : DEFAULT_SURFACE.place.height!);
    clearInterval(this.anchorTimer);
    if (g.anchor) {
      const el = document.querySelector(g.anchor.selector);
      if (!el) {
        this.box.classList.add("hidden");
        // The element may appear later.
        this.anchorTimer = setInterval(() => document.querySelector(g.anchor!.selector) && this.layout(), 1000);
        return;
      }
      const r = el.getBoundingClientRect();
      const off = g.anchor.offset ?? 4;
      const side = g.anchor.side ?? "after";
      s.width = side === "overlay" && !place.width ? `${r.width}px` : width;
      s.height = side === "overlay" && !place.height ? `${r.height}px` : height;
      const h = this.box.getBoundingClientRect().height || parseFloat(height) || 0;
      if (side === "after") Object.assign(s, { left: `${r.left}px`, top: `${r.bottom + off}px` });
      else if (side === "before") Object.assign(s, { left: `${r.left}px`, top: `${r.top - h - off}px` });
      else if (side === "inline") Object.assign(s, { left: `${r.right + off}px`, top: `${r.top}px` });
      else Object.assign(s, { left: `${r.left}px`, top: `${r.top}px` });
      return;
    }
    s.width = width;
    s.height = height;
    for (const k of ["top", "right", "bottom", "left"] as const) if (place[k] !== undefined) s[k] = place[k]!;
  }

  private move(next: SurfaceGeometry) {
    this.geom = { ...this.geom, ...next, ...(next.place ? { place: { ...(next.anchor ? {} : this.geom.place), ...next.place } } : {}) };
    if (next.place && !next.anchor) delete this.geom.anchor;
    this.layout();
  }

  /** Dragging by the extension's grip. */
  private gripDrag(ev: PointerEvent, grip: HTMLElement) {
    if (this.geom.drag === false) return;
    ev.preventDefault();
    grip.setPointerCapture(ev.pointerId);
    const start = { x: ev.screenX, y: ev.screenY };
    this.dragStart();
    const move = (e: PointerEvent) => this.dragBy(e.screenX - start.x, e.screenY - start.y);
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      this.dragFrom = null;
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
  }

  /** Dragging starts (the grip, or an element of the block's own UI marked data-page-drag). */
  private dragStart() {
    const r = this.box.getBoundingClientRect();
    this.dragFrom = { left: r.left, top: r.top };
  }

  private dragBy(dx: number, dy: number) {
    if (!this.dragFrom || this.geom.drag === false) return;
    const r = this.box.getBoundingClientRect();
    const left = Math.min(Math.max(0, this.dragFrom.left + dx), innerWidth - Math.min(r.width, 40));
    const top = Math.min(Math.max(0, this.dragFrom.top + dy), innerHeight - 24);
    this.geom = { ...this.geom, place: { ...(this.geom.place ?? {}), width: `${r.width}px`, height: `${r.height}px`, left: `${left}px`, top: `${top}px` } };
    delete this.geom.place!.right;
    delete this.geom.place!.bottom;
    delete this.geom.anchor;
    this.layout();
  }

  // ---- Elements ----

  private ref(el: Element): string {
    let r = this.refOf.get(el);
    if (!r) {
      r = `@e${++this.nRef}`;
      this.refOf.set(el, r);
      this.refs.set(r, new WeakRef(el));
    }
    return r;
  }

  private find(target: Target, all = false): Element[] {
    if (target === undefined || target === null || target === "") return [document.body];
    if (typeof target !== "string") throw new Error("A target is a CSS selector or a ref (\"@e3\") from api.page.query");
    if (target.startsWith("@") && !target.includes(FRAME_SEP)) {
      const el = this.refs.get(target)?.deref();
      // An element of a frame that went to another page stays connected, to a document no one sees.
      if (!el?.isConnected || !el.ownerDocument.defaultView) throw new Error(`${target} is no longer on the page`);
      return [el];
    }
    const { doc, selector } = this.scope(target);
    if (!selector) return [doc.body];
    let found: Element[];
    try {
      found = all ? [...doc.querySelectorAll(selector)] : [doc.querySelector(selector)].filter((x): x is Element => !!x);
    } catch {
      throw new Error(`"${target}" is not a valid CSS selector`);
    }
    if (!found.length) throw new Error(`Nothing on the page matches "${target}"`);
    return found;
  }

  /** The document a target is in, and the selector there: each part before a ">>>" is a frame. */
  private scope(target: string): { doc: Document; selector: string } {
    const parts = target.split(FRAME_SEP).map((x) => x.trim());
    const selector = parts.pop()!;
    let doc: Document = document;
    for (const part of parts) {
      let el: Element | null | undefined;
      try {
        el = part.startsWith("@") ? this.refs.get(part)?.deref() : doc.querySelector(part);
      } catch {
        throw new Error(`"${part}" is not a valid CSS selector`);
      }
      if (!el) throw new Error(`Nothing on the page matches "${part}"`);
      const inner = frameDocument(el);
      if (!inner) throw new Error(`"${part}" is not a frame this block can read (only frames of the page's own origin)`);
      doc = inner;
    }
    return { doc, selector };
  }

  /** The frames a block can reach, outer ones first, each with the selector that leads to it. */
  private frames(doc: Document = document, prefix = "", depth = 0): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    if (depth >= MAX_FRAME_DEPTH) return out;
    for (const el of doc.querySelectorAll("body iframe")) {
      const inner = frameDocument(el);
      if (!inner) continue;
      const box = el.getBoundingClientRect();
      const selector = prefix + pathOf(el);
      const visible = box.width > 0 && box.height > 0 && doc.defaultView!.getComputedStyle(el).visibility === "visible";
      out.push({ selector, ref: this.ref(el), url: inner.URL, title: inner.title, visible });
      out.push(...this.frames(inner, `${selector} ${FRAME_SEP} `, depth + 1).map((f) => (visible ? f : { ...f, visible: false })));
    }
    return out.slice(0, MAX_ITEMS);
  }

  private one(target: Target): Element {
    return this.find(target)[0];
  }

  private describe(el: Element, fields: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = { ref: this.ref(el), tag: el.tagName.toLowerCase() };
    for (const f of fields) {
      if (f === "text") out.text = clip((el as HTMLElement).innerText ?? el.textContent ?? "", 4000);
      else if (f === "html") out.html = clip(el.outerHTML, 20_000);
      else if (f === "value") out.value = isPassword(el) ? null : ((el as HTMLInputElement).value ?? null);
      else if (/^[a-z][a-z0-9_:-]*$/i.test(f)) out[f] = el.getAttribute(f);
    }
    return out;
  }

  private mine(el: Element | null): boolean {
    for (let n = el; n; n = n.parentElement) if (this.added.has(n)) return true;
    return false;
  }

  // ---- Operations ----

  private op(op: string, a: Record<string, unknown>): unknown {
    const target = a.target as Target;
    switch (op) {
      case "url":
        return { url: location.href, title: document.title };
      case "frames":
        return this.frames();
      case "query": {
        const fields = Array.isArray(a.fields) ? a.fields.map(String).slice(0, 20) : ["text"];
        const limit = Math.min(MAX_ITEMS, Math.max(1, Number(a.limit) || 50));
        let els: Element[];
        try {
          els = this.find(target, a.all !== false);
        } catch (e) {
          if (String((e as Error).message).startsWith("Nothing")) return [];
          throw e;
        }
        return els.slice(0, limit).map((el) => this.describe(el, fields));
      }
      case "text":
        return clip((this.one(target) as HTMLElement).innerText ?? "", MAX_TEXT);
      case "html":
        return clip(this.one(target).outerHTML, 200_000);
      case "table": {
        const t = this.one(target);
        return [...t.querySelectorAll("tr")].slice(0, 2000).map((tr) => [...tr.querySelectorAll("th,td")].map((c) => clip((c as HTMLElement).innerText.trim(), 2000)));
      }
      case "selection": {
        const sel = getSelection();
        const text = sel?.toString() ?? "";
        const node = sel?.anchorNode;
        const el = node ? (node.nodeType === 1 ? (node as Element) : node.parentElement) : null;
        return { text: clip(text, MAX_TEXT), ...(el && text ? { ref: this.ref(el) } : {}) };
      }
      case "fill":
        return fill(this.one(target), a.value);
      case "fillForm": {
        const fields = a.fields && typeof a.fields === "object" ? (a.fields as Record<string, unknown>) : {};
        const out: Record<string, unknown> = {};
        for (const [t, v] of Object.entries(fields)) {
          try {
            out[t] = fill(this.one(t), v);
          } catch (e) {
            out[t] = { ok: false, error: (e as Error).message };
          }
        }
        return out;
      }
      case "click": {
        const el = this.one(target) as HTMLElement;
        el.scrollIntoView({ block: "center", inline: "nearest" });
        el.click();
        return { ok: true };
      }
      case "insert": {
        const where = a.where ?? "after";
        if (!["after", "before", "append", "prepend"].includes(where as string)) throw new Error('where is "after", "before", "append" or "prepend"');
        const anchors = this.find(target, a.all === true).slice(0, MAX_ITEMS);
        return anchors.map((anchor) => {
          const wrap = document.createElement(a.inline ? "span" : "div");
          wrap.setAttribute("data-llm-block", this.entry.block);
          if (typeof a.className === "string" && /^[\w -]{1,200}$/.test(a.className)) wrap.className = a.className;
          wrap.append(sanitize(String(a.html ?? "")));
          if (where === "after") anchor.after(wrap);
          else if (where === "before") anchor.before(wrap);
          else if (where === "append") anchor.append(wrap);
          else anchor.prepend(wrap);
          this.added.add(wrap);
          return this.ref(wrap);
        });
      }
      case "update": {
        const el = this.one(target);
        if (!this.added.has(el)) throw new Error("api.page.update changes only what this block inserted");
        el.replaceChildren(sanitize(String(a.html ?? "")));
        return { ok: true };
      }
      case "remove": {
        const els = target === undefined ? [...this.added] : this.find(target);
        let n = 0;
        for (const el of els) {
          if (!this.added.has(el)) throw new Error("api.page.remove removes only what this block inserted (insert, css)");
          el.remove();
          this.added.delete(el);
          n++;
        }
        const h = typeof target === "string" ? this.highlights.get(target) : undefined;
        if (h) {
          h.el.style.outline = h.outline;
          h.el.style.outlineOffset = h.offset;
          this.highlights.delete(target as string);
        }
        return { removed: n };
      }
      case "css": {
        const el = document.createElement("style");
        el.setAttribute("data-llm-block", this.entry.block);
        el.textContent = cleanCss(String(a.css ?? ""));
        const doc = typeof a.frame === "string" && a.frame ? this.scope(`${a.frame} ${FRAME_SEP}`).doc : document;
        (doc.head ?? doc.documentElement).append(el);
        this.added.add(el);
        return this.ref(el);
      }
      case "highlight": {
        const color = typeof a.color === "string" && /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s.,%]+\))$/i.test(a.color) ? a.color : "#f5b400";
        return this.find(target, a.all === true).slice(0, MAX_ITEMS).map((el) => {
          const e = el as HTMLElement;
          const r = this.ref(e);
          if (!this.highlights.has(r)) this.highlights.set(r, { el: e, outline: e.style.outline, offset: e.style.outlineOffset });
          e.style.outline = `3px solid ${color}`;
          e.style.outlineOffset = "2px";
          return r;
        });
      }
      case "on":
        return this.subscribe(String(a.event ?? ""), typeof a.selector === "string" ? a.selector : undefined, a.preventDefault === true);
      case "off": {
        const s = this.subs.get(String(a.sub));
        s?.off();
        this.subs.delete(String(a.sub));
        return { ok: true };
      }
      case "surface.move":
        this.move(checkGeom(a.geometry));
        return { ok: true };
      case "drag": {
        if (a.phase === "start") this.dragStart();
        else if (a.phase === "move") this.dragBy(Number(a.dx) || 0, Number(a.dy) || 0);
        else this.dragFrom = null;
        return null;
      }
      case "close":
        this.close("done");
        return { ok: true };
    }
    throw new Error(`api.page: unknown operation ${op}`);
  }

  private subscribe(event: string, target: string | undefined, preventDefault: boolean): string {
    // Listens in the document the selector is for: the page's, or a frame's ("#frame >>> button").
    const { doc, selector } = target ? this.scope(target) : { doc: document, selector: "" };
    if (selector) {
      try {
        doc.querySelector(selector);
      } catch {
        throw new Error(`"${target}" is not a valid CSS selector`);
      }
    }
    const id = `s${++this.nSub}`;
    const send = (v: unknown) => this.emit(id, v);
    let off: () => void;
    const matchOf = (t: EventTarget | null): Element | null => {
      const el = elementOf(t as Node | null);
      if (!el || el.closest("llm-page-blocks")) return null;
      return selector ? el.closest(selector) : el;
    };
    switch (event) {
      case "click": {
        const h = (e: Event) => {
          const el = matchOf(e.target);
          if (!el) return;
          // Only a click on something this block inserted may be kept from the page.
          if (preventDefault && this.mine(el)) e.preventDefault();
          send({ ref: this.ref(el), text: clip((el as HTMLElement).innerText ?? "", 2000), data: { ...(el as HTMLElement).dataset } });
        };
        doc.addEventListener("click", h, true);
        off = () => doc.removeEventListener("click", h, true);
        break;
      }
      case "input":
      case "change": {
        const h = (e: Event) => {
          const el = matchOf(e.target);
          if (!el) return;
          const value = isPassword(el) ? null : ((el as HTMLInputElement).value ?? (el as HTMLElement).innerText ?? null);
          // What the block inserted is known by its data-*, as in a click; the page's own fields send only their value.
          send({ ref: this.ref(el), value, ...(this.mine(el) ? { data: { ...(el as HTMLElement).dataset } } : {}) });
        };
        doc.addEventListener(event, h, true);
        off = () => doc.removeEventListener(event, h, true);
        break;
      }
      case "submit": {
        const h = (e: Event) => {
          const form = matchOf(e.target);
          if (!form || !isForm(form)) return;
          const fields: Record<string, string> = {};
          for (const el of form.elements) {
            const f = el as HTMLInputElement;
            if (!f.name || isPassword(f) || f.type === "hidden" || f.type === "file") continue;
            if ((f.type === "checkbox" || f.type === "radio") && !f.checked) continue;
            fields[f.name] = clip(String(f.value ?? ""), 4000);
          }
          send({ ref: this.ref(form), fields });
        };
        doc.addEventListener("submit", h, true);
        off = () => doc.removeEventListener("submit", h, true);
        break;
      }
      case "selection": {
        let t: ReturnType<typeof setTimeout> | undefined;
        let last = "";
        const h = () => {
          clearTimeout(t);
          t = setTimeout(() => {
            const text = doc.getSelection()?.toString() ?? "";
            if (text === last) return;
            last = text;
            send({ text: clip(text, MAX_TEXT) });
          }, 300);
        };
        doc.addEventListener("selectionchange", h);
        off = () => (doc.removeEventListener("selectionchange", h), clearTimeout(t));
        break;
      }
      case "mutation": {
        let t: ReturnType<typeof setTimeout> | undefined;
        let count = 0;
        const root = selector ? doc.querySelector(selector) : doc.body;
        if (!root) throw new Error(`Nothing on the page matches "${target}"`);
        const mo = new MutationObserver((records) => {
          // Ignore what this block itself inserted.
          const real = records.filter((r) => !this.mine(elementOf(r.target)) && ![...r.addedNodes].every((n) => this.added.has(n as Element)));
          if (!real.length) return;
          count += real.length;
          clearTimeout(t);
          t = setTimeout(() => {
            send({ count });
            count = 0;
          }, 500);
        });
        mo.observe(root, { childList: true, subtree: true, characterData: true });
        off = () => (mo.disconnect(), clearTimeout(t));
        break;
      }
      case "navigate":
        off = () => {};
        break;
      case "pointer": {
        // Where the mouse is in the window: coordinates and the window's size only (nothing about
        // what is under it), at most every POINTER_MS, the last position always sent. The block's
        // own frame sees the mouse over itself; the page doesn't, so neither does this.
        if (target) throw new Error("api.page.on: pointer takes no selector");
        let t: ReturnType<typeof setTimeout> | undefined;
        let at = 0;
        let pos: { x: number; y: number } | null = null;
        const flush = () => {
          t = undefined;
          if (!pos) return;
          at = Date.now();
          send({ x: Math.round(pos.x), y: Math.round(pos.y), w: innerWidth, h: innerHeight });
          pos = null;
        };
        const h = (e: PointerEvent) => {
          pos = { x: e.clientX, y: e.clientY };
          if (t === undefined) t = setTimeout(flush, Math.max(0, POINTER_MS - (Date.now() - at)));
        };
        doc.addEventListener("pointermove", h, { capture: true, passive: true });
        off = () => (doc.removeEventListener("pointermove", h, { capture: true }), clearTimeout(t));
        break;
      }
      default:
        throw new Error("api.page.on: event is click, input, change, submit, selection, mutation, navigate or pointer");
    }
    this.subs.set(id, { event, selector: target, preventDefault, off });
    return id;
  }
}

// ---- Helpers -------------------------------------------------------------------------------

function button(text: string, title: string, cls: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.title = title;
  b.setAttribute("aria-label", title);
  if (cls) b.className = cls;
  return b;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const isInput = (el: Element): el is HTMLInputElement => el.localName === "input";
const isSelect = (el: Element): el is HTMLSelectElement => el.localName === "select";
const isForm = (el: Element): el is HTMLFormElement => el.localName === "form";
const isPassword = (el: Element) => isInput(el) && el.type === "password";
const elementOf = (n: Node | null): Element | null => (n?.nodeType === Node.ELEMENT_NODE ? (n as Element) : (n?.parentElement ?? null));

/** A frame's document when it has the page's own origin (Chrome gives null for any other), once it has a body. */
function frameDocument(el: Element): Document | null {
  if (el.localName !== "iframe" && el.localName !== "frame") return null;
  try {
    const doc = (el as HTMLIFrameElement).contentDocument;
    return doc?.body && doc.defaultView ? doc : null;
  } catch {
    return null;
  }
}

/** An element's position from the body, as a selector (no ids: they may hold the page's data). */
function pathOf(el: Element): string {
  let s = "";
  for (let e: Element | null = el; e && e.localName !== "body"; e = e.parentElement) s = `>:nth-child(${[...(e.parentElement?.children ?? [])].indexOf(e) + 1})${s}`;
  return `body${s}`;
}

/** Set a field's value the way typing does, so frameworks (React, Vue) see it. */
function fill(el: Element, value: unknown): { ok: true } {
  const v = value === null || value === undefined ? "" : String(value);
  if (isInput(el) && (el.type === "checkbox" || el.type === "radio")) {
    el.checked = value === true || v === "true" || v === "on" || v === el.value;
  } else if (isInput(el) || isSelect(el) || el.localName === "textarea") {
    if (isSelect(el) && ![...el.options].some((o) => o.value === v)) {
      const byText = [...el.options].find((o) => o.text.trim() === v.trim());
      if (!byText) throw new Error(`The list has no option "${v}"`);
      el.value = byText.value;
    } else {
      const proto = Object.getPrototypeOf(el) as object;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, v);
      else (el as HTMLInputElement).value = v;
    }
  } else if ((el as HTMLElement).isContentEditable) {
    (el as HTMLElement).focus();
    (el as HTMLElement).innerText = v;
  } else {
    throw new Error(`<${el.tagName.toLowerCase()}> is not a field (input, textarea, select or contenteditable)`);
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
}

/** HTML from a block, as page nodes: allowed tags and attributes only, no scripts or handlers. */
export function sanitize(html: string): DocumentFragment {
  if (html.length > 500_000) throw new Error("api.page.insert takes at most 500 000 characters of HTML");
  const parsed = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const out = document.createDocumentFragment();
  const copy = (from: Node, to: Node) => {
    for (const n of from.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) {
        to.appendChild(document.createTextNode(n.textContent ?? ""));
        continue;
      }
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      const el = n as Element;
      const tag = el.tagName.toLowerCase();
      if (DROPPED_TAGS.has(tag)) continue;
      if (!ALLOWED_TAGS.has(tag)) {
        copy(el, to);
        continue;
      }
      const clean = document.createElement(tag);
      for (const attr of el.attributes) {
        const v = cleanAttr(tag, attr.name, attr.value);
        if (v !== null) clean.setAttribute(attr.name, v);
      }
      if (tag === "a") {
        clean.setAttribute("rel", "noopener noreferrer");
        clean.setAttribute("target", "_blank");
      }
      if (tag === "button" && !clean.hasAttribute("type")) clean.setAttribute("type", "button");
      copy(el, clean);
      to.appendChild(clean);
    }
  };
  copy(parsed.body, out);
  return out;
}

function checkGeom(x: unknown): SurfaceGeometry {
  if (!x || typeof x !== "object") throw new Error("api.page.surface.move(geometry): an object");
  const g = x as SurfaceGeometry;
  const ok = /^(0|-?\d{1,5}(\.\d{1,3})?(px|%|vh|vw))$/;
  if (g.place) for (const v of Object.values(g.place)) if (typeof v !== "string" || !ok.test(v)) throw new Error("Surface lengths are like 16px, 50%, 80vh");
  return g;
}

const OVERLAY_CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.launchers { position: fixed; right: 12px; bottom: 12px; display: flex; flex-direction: column; align-items: flex-end; gap: 6px; pointer-events: none; }
.launcher, .mini {
  pointer-events: auto; font: 500 12px/1.2 system-ui, sans-serif; color: #fff; background: #3b4cca; border: 0;
  border-radius: 999px; padding: 6px 12px; cursor: pointer; box-shadow: 0 2px 10px rgba(0,0,0,.25); max-width: 260px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.launcher:hover, .mini:hover { background: #2c3aa6; }
.surface { position: fixed; pointer-events: auto; }
.surface.hidden { display: none; }
.surface iframe { width: 100%; height: 100%; border: 0; background: transparent; color-scheme: normal; display: block; }
.badge {
  position: absolute; top: -10px; right: -10px; display: flex; gap: 2px; padding: 2px; border-radius: 999px;
  background: rgba(30,30,40,.82); opacity: 0; transition: opacity .15s; z-index: 1;
}
/* Hidden until the pointer is over the block (or a badge button has keyboard focus, or it is being
   dragged): it stays in place, so moving onto the block always brings back Stop. Not on focus inside
   the block's frame, which stays focused after a click and would keep the badge up. */
.surface:hover .badge, .badge:focus-within, .badge:active { opacity: 1; }
.badge button {
  all: unset; width: 18px; height: 18px; border-radius: 50%; color: #fff; font: 12px/18px system-ui, sans-serif;
  text-align: center; cursor: pointer;
}
.badge button:hover, .badge button:focus-visible { background: rgba(255,255,255,.25); }
.badge .grip { cursor: grab; }
.surface.nodrag .grip { display: none; }
.mini { display: none; position: absolute; right: 0; bottom: 0; }
.surface.minimized { width: auto !important; height: auto !important; }
.surface.minimized iframe, .surface.minimized .badge { display: none; }
.surface.minimized .mini { display: block; position: static; }
`;

// Last, so every constant above is initialized. A second injection (registered script plus
// executeScript into an open tab) finds the flag and does nothing.
const flag = globalThis as unknown as { __llmPageOverlay?: boolean };
if (!flag.__llmPageOverlay) {
  flag.__llmPageOverlay = true;
  start();
}
