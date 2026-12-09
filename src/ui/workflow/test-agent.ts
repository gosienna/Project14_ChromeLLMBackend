// The test agent: injected into a workflow app composed for a test run (composeApp(..., { test:
// true })). It drives the app's DOM for the test's `t` helper (click, type, waitFor, outline…):
// the runner posts { type: "test-cmd", id, cmd, args } down through the app sandbox and gets
// { type: "test-result", id, result | error } back. Self-contained: serialized with toString().

function testAgent() {
  type El = HTMLElement & { value?: string; checked?: boolean; disabled?: boolean; form?: HTMLFormElement | null };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const short = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const textOf = (el: Element) => ((el as HTMLElement).innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim();

  const visible = (el: Element) => {
    const r = (el as HTMLElement).getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
  };

  /** A few candidates, so a miss tells the test what is on the page. */
  function hint(): string {
    const items = [...document.querySelectorAll("button, a[href], input, select, textarea, [role=button]")]
      .slice(0, 12)
      .map((el) => {
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : "";
        const name = el.getAttribute("name") ? `[name=${el.getAttribute("name")}]` : "";
        const label = textOf(el) || el.getAttribute("placeholder") || el.getAttribute("aria-label") || "";
        return `${tag}${id}${name}${label ? ` "${short(label, 30)}"` : ""}`;
      });
    return items.length ? ` (on the page: ${items.join(", ")})` : " (the page has no buttons, links or inputs)";
  }

  /** A selector, or { text } to find the innermost visible element containing that text. */
  function find(target: unknown): El | null {
    if (typeof target === "string") return document.querySelector(target) as El | null;
    if (target && typeof target === "object" && typeof (target as { text?: unknown }).text === "string") {
      const want = (target as { text: string }).text;
      let best: Element | null = null;
      for (const el of document.body.querySelectorAll("*")) {
        if (!["SCRIPT", "STYLE"].includes(el.tagName) && textOf(el).includes(want) && visible(el)) best = el;
      }
      return best as El | null;
    }
    throw new Error("A target is a CSS selector or { text: \"…\" }");
  }

  const label = (target: unknown) => (typeof target === "string" ? `"${target}"` : JSON.stringify(target));

  function need(target: unknown): El {
    const el = find(target);
    if (!el) throw new Error(`No element matches ${label(target)}${hint()}`);
    return el;
  }

  function fire(el: Element, type: string, init: Record<string, unknown> = {}) {
    const Ctor = type.startsWith("key") ? KeyboardEvent : type.startsWith("pointer") ? PointerEvent : type.startsWith("mouse") || type === "click" ? MouseEvent : Event;
    return el.dispatchEvent(new (Ctor as typeof Event)(type, { bubbles: true, cancelable: true, composed: true, ...init } as EventInit));
  }

  function setValue(el: El, value: string) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    fire(el, "input");
    fire(el, "change");
  }

  /** A short text tree of the page: tags, ids, roles, text, values, hidden parts marked. */
  function outline(root: Element, max = 6000): string {
    const out: string[] = [];
    let size = 0;
    const walk = (el: Element, depth: number) => {
      if (size > max || ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(el.tagName)) return;
      const tag = el.tagName.toLowerCase();
      const bits = [tag + (el.id ? `#${el.id}` : "") + (el.classList.length ? `.${[...el.classList].slice(0, 3).join(".")}` : "")];
      const role = el.getAttribute("role");
      if (role) bits.push(`role=${role}`);
      const e = el as El;
      if (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || e instanceof HTMLSelectElement) {
        if (e instanceof HTMLInputElement && (e.type === "checkbox" || e.type === "radio")) bits.push(e.checked ? "checked" : "unchecked");
        else if (!(e instanceof HTMLInputElement && e.type === "password")) bits.push(`value=${JSON.stringify(short(String(e.value ?? ""), 60))}`);
        const ph = el.getAttribute("placeholder");
        if (ph) bits.push(`placeholder=${JSON.stringify(ph)}`);
      }
      if (e.disabled) bits.push("disabled");
      if (!visible(el)) bits.push("hidden");
      // Own text only (children print theirs).
      const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? "").join(" ").replace(/\s+/g, " ").trim();
      if (own) bits.push(JSON.stringify(short(own, 100)));
      if (el instanceof HTMLCanvasElement || el instanceof HTMLImageElement) bits.push(`${el.width}x${el.height}`);
      const line = `${"  ".repeat(depth)}${bits.join(" ")}`;
      out.push(line);
      size += line.length;
      for (const c of el.children) walk(c, depth + 1);
    };
    walk(root, 0);
    return size > max ? `${out.join("\n")}\n… (cut)` : out.join("\n");
  }

  async function waitFor(target: unknown, opts: { timeout?: number; gone?: boolean } = {}) {
    const timeout = typeof opts.timeout === "number" ? opts.timeout : 5000;
    const until = Date.now() + timeout;
    for (;;) {
      const el = find(target);
      const ok = opts.gone ? !el || !visible(el) : !!el && visible(el);
      if (ok) return true;
      if (Date.now() > until) {
        throw new Error(`Timed out after ${timeout} ms waiting for ${label(target)}${opts.gone ? " to go away" : el ? " to become visible" : ""}. The page now:\n${outline(document.body, 1500)}`);
      }
      await sleep(40);
    }
  }

  const commands: Record<string, (...a: unknown[]) => unknown> = {
    click: async (target) => {
      const el = need(target);
      if (el.disabled) throw new Error(`${label(target)} is disabled`);
      el.scrollIntoView?.({ block: "center" });
      el.focus?.();
      for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup"]) fire(el, t);
      el.click();
      await sleep(0);
      return true;
    },
    type: async (target, text, o) => {
      const el = need(target);
      const opts = (o ?? {}) as { append?: boolean };
      el.focus?.();
      if (el.isContentEditable) {
        el.textContent = (opts.append ? el.textContent ?? "" : "") + String(text ?? "");
        fire(el, "input");
      } else {
        if (!("value" in el)) throw new Error(`${label(target)} is not an input, textarea or contenteditable`);
        setValue(el, (opts.append ? String(el.value ?? "") : "") + String(text ?? ""));
      }
      await sleep(0);
      return true;
    },
    select: async (target, value) => {
      const el = need(target);
      if (!(el instanceof HTMLSelectElement)) throw new Error(`${label(target)} is not a <select>`);
      const opt = [...el.options].find((o) => o.value === value || o.text.trim() === value);
      if (!opt) throw new Error(`${label(target)} has no option ${JSON.stringify(value)} (options: ${[...el.options].map((o) => JSON.stringify(o.value)).join(", ")})`);
      setValue(el as El, opt.value);
      return opt.value;
    },
    check: async (target, on) => {
      const el = need(target);
      const want = on !== false;
      if (el.checked !== want) el.click();
      await sleep(0);
      return !!el.checked;
    },
    press: async (key, target) => {
      const el = (target === undefined || target === null ? document.activeElement ?? document.body : need(target)) as El;
      const k = String(key);
      const init = { key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k };
      const go = fire(el, "keydown", init);
      fire(el, "keypress", init);
      fire(el, "keyup", init);
      // Enter in a form field submits the form, as it would for a real key press.
      if (go && k === "Enter" && el instanceof HTMLInputElement && el.form) el.form.requestSubmit();
      await sleep(0);
      return true;
    },
    text: (target) => (target === undefined || target === null ? textOf(document.body) : textOf(need(target))),
    value: (target) => {
      const el = need(target);
      return el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? el.checked : (el.value ?? null);
    },
    attr: (target, name) => need(target).getAttribute(String(name)),
    count: (target) => (typeof target === "string" ? document.querySelectorAll(target).length : find(target) ? 1 : 0),
    exists: (target) => !!find(target),
    visible: (target) => {
      const el = find(target);
      return !!el && visible(el);
    },
    waitFor: (target, o) => waitFor(target, (o ?? {}) as { timeout?: number; gone?: boolean }),
    outline: (target) => outline(target === undefined || target === null ? document.body : need(target)),
    html: (target) => (target === undefined || target === null ? document.body.innerHTML : need(target).outerHTML).slice(0, 20000),
    evaluate: async (code) => {
      // Indirect eval: the app's globals, like a console line.
      const v = await (0, eval)(String(code));
      return v === undefined ? null : JSON.parse(JSON.stringify(v));
    },
  };

  addEventListener("message", async (ev: MessageEvent) => {
    const m = ev.data as { type?: string; id?: string; cmd?: string; args?: unknown[] } | null;
    if (ev.source !== parent || m?.type !== "test-cmd" || !m.id) return;
    const reply = (msg: object) => parent.postMessage({ type: "test-result", id: m.id, ...msg }, "*");
    try {
      const fn = commands[String(m.cmd)];
      if (!fn) throw new Error(`Unknown test command ${m.cmd}`);
      const result = await fn(...(Array.isArray(m.args) ? m.args : []));
      reply({ result: result === undefined ? null : result });
    } catch (e) {
      reply({ error: e instanceof Error ? e.message : String(e) });
    }
  });
}

/** The agent as an inline script body. */
export const TEST_AGENT_SCRIPT = `(${testAgent.toString()})();`;
