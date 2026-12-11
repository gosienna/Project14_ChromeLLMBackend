// Injected into a page's isolated world by the browser tools (chrome.scripting files) for
// accessibility snapshots and ref-based clicks. Ported from Project05's mcp/tools/a11y/injected.js.

interface A11yNode {
  role: string;
  name: string;
  children: A11yNode[];
  level?: number;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  checked?: boolean | "mixed";
  pressed?: boolean | "mixed";
  url?: string;
  ref?: string;
  cursor?: string;
  box?: { x: number; y: number; width: number; height: number };
}

interface SnapshotOptions {
  generation?: number;
  depth?: number;
  boxes?: boolean;
  targetRef?: string;
}

(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  if (g.__llmA11yInjected) return;
  g.__llmA11yInjected = true;

  const REF_ATTR = "data-llm-ref";
  const GEN_ATTR = "data-llm-gen";
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "checkbox", "radio", "combobox", "listbox", "menuitem", "menuitemcheckbox",
    "menuitemradio", "option", "searchbox", "slider", "spinbutton", "switch", "tab", "treeitem",
  ]);
  const STRUCTURE_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "LABEL", "LI", "OPTION"]);
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "PATH", "IFRAME"]);

  function isHidden(el: Element): boolean {
    if (el.closest("[aria-hidden=true]") || el.hasAttribute("hidden")) return true;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return true;
    const rect = el.getBoundingClientRect();
    return rect.width === 0 && rect.height === 0;
  }

  function implicitRole(el: Element): string | null {
    const tag = el.tagName;
    const type = (el.getAttribute("type") ?? "").toLowerCase();
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "BUTTON") return "button";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") return "combobox";
    if (tag === "OPTION") return "option";
    if (tag === "INPUT") {
      const map: Record<string, string> = {
        button: "button", submit: "button", reset: "button", checkbox: "checkbox", radio: "radio", email: "textbox",
        number: "spinbutton", password: "textbox", search: "searchbox", tel: "textbox", text: "textbox", url: "textbox", range: "slider",
      };
      return map[type] ?? "textbox";
    }
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "LI") return "listitem";
    if (tag === "LABEL") return "label";
    return null;
  }

  const getRole = (el: Element) => el.getAttribute("role")?.toLowerCase().split(/\s+/)[0] ?? implicitRole(el);

  function accessibleName(el: HTMLElement): string {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText?.trim() ?? "").filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    if (el.id) {
      const label = document.querySelector<HTMLElement>(`label[for="${CSS.escape(el.id)}"]`);
      if (label) return (label.innerText || label.textContent || "").trim();
    }
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) return placeholder.trim();
    if (el instanceof HTMLInputElement && el.value && ["submit", "button", "reset"].includes(el.type)) return el.value.trim();
    return (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 200);
  }

  function interactable(el: HTMLElement, role: string): boolean {
    if (INTERACTIVE_ROLES.has(role)) return true;
    const tag = el.tagName;
    if ((tag === "A" && el.hasAttribute("href")) || ["BUTTON", "INPUT", "TEXTAREA", "SELECT"].includes(tag)) return true;
    const tabindex = el.getAttribute("tabindex");
    if (tabindex != null && tabindex !== "-1") return true;
    return getComputedStyle(el).cursor === "pointer";
  }

  function build(el: HTMLElement, refs: { n: number }, options: SnapshotOptions, depth: number, maxDepth: number): A11yNode | null {
    if (depth > maxDepth || SKIP_TAGS.has(el.tagName) || isHidden(el)) return null;
    const role = getRole(el);
    const hasRole = role || STRUCTURE_TAGS.has(el.tagName) || el.hasAttribute("aria-label");
    if (!hasRole && !el.querySelector("a,button,input,textarea,select,[role]")) {
      const children = [...el.children].map((c) => build(c as HTMLElement, refs, options, depth, maxDepth)).filter((n): n is A11yNode => !!n);
      if (!children.length) return null;
      return children.length === 1 ? children[0] : { role: "generic", name: "", children };
    }
    const node: A11yNode = { role: role ?? "generic", name: accessibleName(el), children: [] };
    if (role === "heading") node.level = Number(el.tagName.match(/^H(\d)$/)?.[1]) || undefined;
    if (el.hasAttribute("aria-disabled") || (el as HTMLButtonElement).disabled) node.disabled = true;
    if (el.getAttribute("aria-expanded") === "true") node.expanded = true;
    if (el.getAttribute("aria-selected") === "true") node.selected = true;
    if (el.getAttribute("aria-checked") === "mixed") node.checked = "mixed";
    else if (el.getAttribute("aria-checked") === "true" || (el instanceof HTMLInputElement && el.checked)) node.checked = true;
    if (el.getAttribute("aria-pressed") === "mixed") node.pressed = "mixed";
    else if (el.getAttribute("aria-pressed") === "true") node.pressed = true;
    if (role === "link" && el instanceof HTMLAnchorElement) node.url = el.href;
    if (interactable(el, node.role)) {
      node.ref = `e${++refs.n}`;
      el.setAttribute(REF_ATTR, node.ref);
      if (getComputedStyle(el).cursor === "pointer") node.cursor = "pointer";
    }
    if (options.boxes) {
      const r = el.getBoundingClientRect();
      node.box = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    }
    for (const c of el.children) {
      const n = build(c as HTMLElement, refs, options, depth + 1, maxDepth);
      if (n) node.children.push(n);
    }
    if (!node.name && !node.ref && !node.children.length) return null;
    if (node.role === "generic" && !node.name && node.children.length === 1) return node.children[0];
    return node;
  }

  g.__llmCaptureSnapshot = (options: SnapshotOptions = {}) => {
    const maxDepth = options.depth != null && options.depth >= 0 ? options.depth : 50;
    const root = options.targetRef ? document.querySelector<HTMLElement>(`[${REF_ATTR}="${options.targetRef}"]`) : document.body;
    if (!root) return { ok: false, error: options.targetRef ? `Ref ${options.targetRef} not found — capture a new browser_snapshot` : "Page has no body" };
    const scope: ParentNode = options.targetRef ? root : document;
    if (options.targetRef) root.removeAttribute(REF_ATTR);
    scope.querySelectorAll(`[${REF_ATTR}]`).forEach((el) => el.removeAttribute(REF_ATTR));
    document.documentElement.setAttribute(GEN_ATTR, String(options.generation ?? 0));
    const refs = { n: 0 };
    const nodes = options.targetRef
      ? [build(root, refs, options, 0, maxDepth)].filter(Boolean)
      : [...root.children].map((c) => build(c as HTMLElement, refs, options, 0, maxDepth)).filter(Boolean);
    return { ok: true, url: location.href, title: document.title, generation: options.generation ?? 0, refCount: refs.n, nodes };
  };

  const MODIFIERS: Record<string, { key: string; code: string; keyCode: number }> = {
    Alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
    Control: { key: "Control", code: "ControlLeft", keyCode: 17 },
    Meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
    Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
  };
  const BUTTONS: Record<string, number> = { left: 0, middle: 1, right: 2 };

  /** The element a ref (from the last snapshot) or a CSS selector names, or an error for the model. */
  function resolveTarget(target: string, generation?: number): { el: HTMLElement } | { error: string } {
    const ref = target.match(/^(?:f\d+)?(e\d+)$/)?.[1];
    if (ref) {
      if (generation != null && document.documentElement.getAttribute(GEN_ATTR) !== String(generation)) {
        return { error: `Ref ${ref} is stale — capture a new browser_snapshot` };
      }
      const el = document.querySelector<HTMLElement>(`[${REF_ATTR}="${ref}"]`);
      return el ? { el } : { error: `Ref ${ref} not found — capture a new browser_snapshot` };
    }
    let el: HTMLElement | null;
    try {
      el = document.querySelector<HTMLElement>(target);
    } catch {
      return { error: `Invalid selector "${target}"` };
    }
    return el ? { el } : { error: `No element matched "${target}"` };
  }

  g.__llmClickByTarget = (o: { target?: string; generation?: number; doubleClick?: boolean; button?: string; modifiers?: string[] } = {}) => {
    if (!o.target) return { ok: false, error: "target is required" };
    const found = resolveTarget(String(o.target), o.generation);
    if ("error" in found) return { ok: false, error: found.error };
    const el = found.el;
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const mods = (o.modifiers ?? []).map((m) => MODIFIERS[m]).filter(Boolean);
    const key = (type: string, m: (typeof mods)[number]) => el!.dispatchEvent(new KeyboardEvent(type, { ...m, bubbles: true, cancelable: true }));
    for (const m of mods) key("keydown", m);
    if (o.doubleClick) el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: BUTTONS[o.button ?? "left"] ?? 0, view: window }));
    else el.click();
    for (const m of [...mods].reverse()) key("keyup", m);
    return { ok: true };
  };
  // ---- press_key ---------------------------------------------------------------
  // Script-made key events have isTrusted false, so the browser never runs their default
  // action (typing, submitting, scrolling, moving focus). The tool runs the common ones itself,
  // unless a keydown listener called preventDefault().

  interface KeyDesc { key: string; code: string; keyCode: number; modifiers: string[] }

  const deepActive = (): HTMLElement => {
    let el = document.activeElement as HTMLElement | null;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
    return el ?? document.body ?? document.documentElement;
  };
  const TEXT_TYPES = /^(text|search|email|url|tel|password|number|)$/;
  const isTextInput = (el: Element): el is HTMLInputElement => el instanceof HTMLInputElement && TEXT_TYPES.test(el.type);
  const isEditable = (el: HTMLElement) =>
    ((isTextInput(el) || el instanceof HTMLTextAreaElement) && !el.readOnly && !el.disabled) || el.isContentEditable;
  const ACTIVATE_ROLES = new Set(["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "checkbox", "radio", "switch", "treeitem"]);
  const isActivatable = (el: HTMLElement) =>
    el instanceof HTMLButtonElement ||
    el instanceof HTMLAnchorElement ||
    el.tagName === "SUMMARY" ||
    (el instanceof HTMLInputElement && /^(submit|button|reset|checkbox|radio|image|file|color)$/.test(el.type)) ||
    ACTIVATE_ROLES.has(el.getAttribute("role") ?? "");
  const describe = (el: Element) => {
    const id = el.id ? `#${el.id}` : "";
    const name = el.getAttribute("name") ? `[name=${el.getAttribute("name")}]` : "";
    const ref = el.getAttribute(REF_ATTR) ? ` (ref ${el.getAttribute(REF_ATTR)})` : "";
    return `${el.tagName.toLowerCase()}${id}${name}${ref}`;
  };
  const fire = (el: Element, type: string, init: KeyboardEventInit) =>
    el.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, ...init }));
  const changed = (el: Element) => {
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  function insertText(el: HTMLElement, text: string): void {
    if (document.execCommand("insertText", false, text)) return;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const start = el.selectionStart ?? el.value.length;
      el.setRangeText(text, start, el.selectionEnd ?? start, "end");
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    }
  }

  function scrollerOf(el: Element | null): Element {
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const { overflowY, overflowX } = getComputedStyle(n);
      if ((/(auto|scroll)/.test(overflowY) && n.scrollHeight > n.clientHeight) || (/(auto|scroll)/.test(overflowX) && n.scrollWidth > n.clientWidth)) return n;
    }
    return document.scrollingElement ?? document.documentElement;
  }

  function moveFocus(from: HTMLElement, back: boolean): HTMLElement | null {
    const all = [...document.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable='true'], [contenteditable='']",
    )].filter((n) => n.tabIndex >= 0 && !(n as HTMLButtonElement).disabled && !(n instanceof HTMLInputElement && n.type === "hidden") && n.getClientRects().length > 0);
    const order = [...all.filter((n) => n.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex), ...all.filter((n) => n.tabIndex === 0)];
    if (!order.length) return null;
    const i = order.indexOf(from);
    const next = i < 0 ? order[back ? order.length - 1 : 0] : order[(i + (back ? -1 : 1) + order.length) % order.length];
    next.focus();
    return next;
  }

  /** Run the browser's default action for one key press; returns what it did, if anything. */
  function defaultAction(el: HTMLElement, k: KeyDesc): string | undefined {
    const mods = new Set(k.modifiers);
    const shortcut = mods.has("Control") || mods.has("Meta");
    if (shortcut) {
      if (k.key.toLowerCase() === "a" && isEditable(el)) {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
        else document.execCommand("selectAll");
        return "selected all text";
      }
      return undefined;
    }
    const editable = isEditable(el);
    const scroller = () => scrollerOf(el === document.body ? null : el);
    const page = () => (scroller() === document.scrollingElement ? window.innerHeight : scroller().clientHeight) * 0.9;
    const scrollBy = (x: number, y: number) => {
      const s = scroller();
      s.scrollBy({ left: x, top: y, behavior: "instant" });
      return `scrolled to ${Math.round(s.scrollLeft)},${Math.round(s.scrollTop)}`;
    };
    if (k.key.length === 1 && !mods.has("Alt")) {
      if (editable) return insertText(el, k.key), `typed "${k.key}"`;
      if (k.key === " ") {
        if (isActivatable(el)) return el.click(), `clicked ${describe(el)}`;
        return scrollBy(0, mods.has("Shift") ? -page() : page());
      }
      return undefined;
    }
    switch (k.key) {
      case "Enter":
        if (el instanceof HTMLTextAreaElement) return insertText(el, "\n"), "inserted a line break";
        if (el.isContentEditable) return document.execCommand("insertParagraph"), "inserted a paragraph";
        if (isTextInput(el) || (el instanceof HTMLInputElement && /^(date|time|datetime-local|month|week)$/.test(el.type))) {
          if (!el.form) return undefined;
          el.form.requestSubmit();
          return "submitted the form";
        }
        if (isActivatable(el) && !(el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(el.type))) return el.click(), `clicked ${describe(el)}`;
        return undefined;
      case "Tab": {
        const next = moveFocus(el, mods.has("Shift"));
        return next ? `focused ${describe(next)}` : undefined;
      }
      case "Backspace":
      case "Delete":
        if (!editable) return undefined;
        document.execCommand(k.key === "Backspace" ? "delete" : "forwardDelete");
        return k.key === "Backspace" ? "deleted backward" : "deleted forward";
      case "Escape":
        return undefined;
    }
    const arrow = /^Arrow(Up|Down|Left|Right)$/.exec(k.key)?.[1];
    if (el instanceof HTMLSelectElement && !el.multiple && (arrow || k.key === "Home" || k.key === "End")) {
      const last = el.options.length - 1;
      const i = k.key === "Home" ? 0 : k.key === "End" ? last : el.selectedIndex + (arrow === "Up" || arrow === "Left" ? -1 : 1);
      const next = Math.max(0, Math.min(last, i));
      if (next === el.selectedIndex) return undefined;
      el.selectedIndex = next;
      changed(el);
      return `selected "${el.options[next]?.text ?? ""}"`;
    }
    if (el instanceof HTMLInputElement && el.type === "range" && arrow) {
      if (arrow === "Up" || arrow === "Right") el.stepUp(); else el.stepDown();
      changed(el);
      return `set value to ${el.value}`;
    }
    if (el instanceof HTMLInputElement && el.type === "radio" && el.name && arrow) {
      const group = [...(el.form ?? document).querySelectorAll<HTMLInputElement>(`input[type=radio][name="${CSS.escape(el.name)}"]`)].filter((r) => !r.disabled);
      const next = group[(group.indexOf(el) + (arrow === "Up" || arrow === "Left" ? -1 : 1) + group.length) % group.length];
      if (!next || next === el) return undefined;
      next.focus();
      next.click();
      return `checked ${describe(next)}`;
    }
    if (editable) {
      if (isTextInput(el) || el instanceof HTMLTextAreaElement) {
        const len = el.value.length;
        const at = el.selectionDirection === "backward" ? el.selectionStart ?? 0 : el.selectionEnd ?? len;
        let to: number | undefined;
        if (arrow === "Left") to = Math.max(0, at - 1);
        else if (arrow === "Right") to = Math.min(len, at + 1);
        else if (k.key === "Home" || (arrow === "Up" && !(el instanceof HTMLTextAreaElement))) to = 0;
        else if (k.key === "End" || (arrow === "Down" && !(el instanceof HTMLTextAreaElement))) to = len;
        if (to == null) return undefined;
        try {
          el.setSelectionRange(to, to);
        } catch {
          return undefined; // email and number inputs have no selection API
        }
        return `moved the caret to ${to}`;
      }
      return undefined;
    }
    const step = 40;
    switch (k.key) {
      case "ArrowUp": return scrollBy(0, -step);
      case "ArrowDown": return scrollBy(0, step);
      case "ArrowLeft": return scrollBy(-step, 0);
      case "ArrowRight": return scrollBy(step, 0);
      case "PageUp": return scrollBy(0, -page());
      case "PageDown": return scrollBy(0, page());
      case "Home": return scrollBy(0, -scroller().scrollHeight);
      case "End": return scrollBy(0, scroller().scrollHeight);
    }
    return undefined;
  }

  g.__llmPressKey = (o: { keys?: KeyDesc[]; target?: string; generation?: number } = {}) => {
    if (!o.keys?.length) return { ok: false, error: "key is required" };
    if (o.target) {
      const found = resolveTarget(String(o.target), o.generation);
      if ("error" in found) return { ok: false, error: found.error };
      found.el.scrollIntoView({ block: "center", behavior: "instant" });
      found.el.focus();
    }
    const presses = o.keys.map((k) => {
      const el = deepActive();
      const mods = k.modifiers.map((m) => MODIFIERS[m]).filter(Boolean);
      const flags: KeyboardEventInit = {
        ctrlKey: k.modifiers.includes("Control"),
        altKey: k.modifiers.includes("Alt"),
        shiftKey: k.modifiers.includes("Shift"),
        metaKey: k.modifiers.includes("Meta"),
      };
      for (const m of mods) fire(el, "keydown", { ...m, ...flags });
      const init: KeyboardEventInit = { key: k.key, code: k.code, keyCode: k.keyCode, which: k.keyCode, ...flags } as KeyboardEventInit;
      const proceed = fire(el, "keydown", init);
      let action: string | undefined;
      if (proceed) {
        const printable = k.key.length === 1 || k.key === "Enter";
        const pressOk = printable && !flags.ctrlKey && !flags.metaKey && !flags.altKey
          ? fire(el, "keypress", { ...init, charCode: k.key === "Enter" ? 13 : k.key.charCodeAt(0) } as KeyboardEventInit)
          : true;
        if (pressOk) action = defaultAction(el, k);
      }
      fire(el, "keyup", init);
      for (const m of [...mods].reverse()) fire(el, "keyup", { ...m, ...flags });
      const label = [...k.modifiers, k.key === " " ? "Space" : k.key].join("+");
      return { key: label, target: describe(el), ...(proceed ? {} : { defaultPrevented: true }), ...(action ? { action } : {}) };
    });
    return { ok: true, presses, focused: describe(deepActive()), url: location.href };
  };
  // ---- type_text -----------------------------------------------------------------
  // Inputs and textareas get their value set. Rich editors (Quill, ProseMirror, Lexical…) keep
  // their own model of the text, so text goes in as typed input (execCommand insertText, which
  // their observers pick up) and HTML through their paste handling.

  const EDITORS: [string, string][] = [
    [".ql-editor", "quill"], [".ProseMirror", "prosemirror"], ["[data-lexical-editor]", "lexical"],
    [".ck-editor__editable", "ckeditor"], ["[data-slate-editor]", "slate"], [".cm-content", "codemirror"],
  ];
  const EDITABLE = "[contenteditable]:not([contenteditable='false']):not(.ql-clipboard), textarea, input";
  const BLOCKS = new Set(["P", "DIV", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "TR", "PRE", "BLOCKQUOTE", "UL", "OL", "TABLE", "SECTION", "ARTICLE"]);

  const isField = (el: Element): el is HTMLInputElement | HTMLTextAreaElement => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
  const isWritable = (el: Element) => isField(el) || (el instanceof HTMLElement && el.isContentEditable);

  /** An element's text, one line per block and "- " before list items. */
  function blockText(root: Node): string {
    let out = "";
    const walk = (n: Node) => {
      if (n.nodeType === Node.TEXT_NODE) return void (out += (n.textContent ?? "").replace(/\s+/g, " "));
      if (!(n instanceof Element) || ["SCRIPT", "STYLE", "TEMPLATE"].includes(n.tagName) || n.getAttribute("contenteditable") === "false") return;
      if (n.tagName === "BR") return void (out += "\n");
      const block = BLOCKS.has(n.tagName);
      if (block && out && !out.endsWith("\n")) out += "\n";
      if (n.tagName === "LI") out += "- ";
      n.childNodes.forEach(walk);
      if (block && !out.endsWith("\n")) out += "\n";
    };
    root.childNodes.forEach(walk);
    return out.split("\n").map((l) => l.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  const htmlToText = (html: string) => blockText(new DOMParser().parseFromString(html, "text/html").body);

  function findWritable(target: HTMLElement): HTMLElement | null {
    if (isWritable(target)) return target;
    const inner = target.querySelector<HTMLElement>(EDITABLE);
    if (inner) return inner;
    return target.closest<HTMLElement>("[contenteditable]:not([contenteditable='false'])");
  }

  function placeCaret(el: HTMLElement, at: string): void {
    const range = document.createRange();
    range.selectNodeContents(el);
    if (at !== "replace") range.collapse(at === "start");
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }

  function paste(el: HTMLElement, text: string, html?: string): boolean {
    const dt = new DataTransfer();
    if (html != null) dt.setData("text/html", html);
    dt.setData("text/plain", text);
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  }

  const settle = () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50)));
  const MAX_RESULT_TEXT = 2000;

  g.__llmTypeText = async (o: { target?: string; generation?: number; text?: string; html?: string; at?: string } = {}) => {
    if (!o.target) return { ok: false, error: "target (or selector) is required" };
    const found = resolveTarget(String(o.target), o.generation);
    if ("error" in found) return { ok: false, error: found.error };
    const el = findWritable(found.el);
    if (!el) return { ok: false, error: `${describe(found.el)} is not a text field or editor — use browser_snapshot to find the textbox` };
    if (el instanceof HTMLInputElement && !TEXT_TYPES.test(el.type) && !/^(date|time|datetime-local|month|week)$/.test(el.type)) {
      return { ok: false, error: `${describe(el)} is a ${el.type} input — use browser_click to change it` };
    }
    if (isField(el) ? el.disabled || el.readOnly : el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-readonly") === "true") {
      return { ok: false, error: `${describe(el)} is disabled or read-only` };
    }
    const at = o.at === "end" || o.at === "start" ? o.at : "replace";
    const html = o.html;
    const text = html != null ? htmlToText(html) : String(o.text ?? "");
    const editorMatch = EDITORS.find(([sel]) => el.closest(sel));
    const editor = editorMatch?.[1];
    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus();
    let mode: string;
    let htmlAsText = false;

    if (isField(el)) {
      mode = "value";
      htmlAsText = html != null;
      if (at === "replace") el.value = text;
      else {
        const pos = at === "start" ? 0 : el.value.length;
        try {
          el.setRangeText(text, pos, pos, "end");
        } catch {
          el.value = at === "start" ? text + el.value : el.value + text; // email/number inputs have no selection API
        }
      }
      changed(el);
    } else {
      placeCaret(el, at);
      const plainOnly = el.getAttribute("contenteditable") === "plaintext-only";
      // Quill 1 ignores script-made pastes (it waits for the browser's own paste into .ql-clipboard)
      // and its deferred handler would then delete the selection: never paste into it.
      const quill1 = !!el.parentElement?.querySelector(":scope > .ql-clipboard");
      if (html != null && !plainOnly) {
        mode = "html";
        let done = !quill1 && paste(el, text, html);
        if (!done) {
          try {
            done = document.execCommand("insertHTML", false, html);
          } catch {
            done = false; // Trusted Types pages reject HTML strings
          }
        }
        if (!done) {
          htmlAsText = true;
          if (!document.execCommand("insertText", false, text) && !quill1) paste(el, text);
        }
      } else {
        mode = "text";
        htmlAsText = html != null;
        if (!document.execCommand("insertText", false, text) && !quill1) paste(el, text);
      }
      await settle();
    }

    const now = isField(el) ? el.value : blockText(el);
    return {
      ok: true,
      mode,
      ...(editor ? { editor } : {}),
      ...(htmlAsText ? { htmlAsText: true } : {}),
      element: describe(el),
      text: now.length > MAX_RESULT_TEXT ? `${now.slice(0, MAX_RESULT_TEXT)}…[${now.length} chars]` : now,
    };
  };
})();
