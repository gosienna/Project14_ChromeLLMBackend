// The I/O card of a scope (a block, or the workflow's global variables): a field for each input
// variable, typed by its `type` (text, long text, number, checkbox, select, JSON, image from the
// scope's files), and a live view of each output variable. Editing an input sets the variable,
// which running blocks see through api.vars.watch. A block without its own UI shows its card where
// it runs (under its node on the canvas, the App tab, its own tab); the Data tab shows the selected
// scope's card too. update() refreshes values in place, leaving a field the user is typing in alone.

import { h } from "../dom";
import { mountJsonTree } from "../json-tree";
import { isImage } from "./data-files";
import { GLOBAL, visibleFiles, type Scope, type Variable, type Workflow } from "./model";

export interface IoCardHost {
  wf(): Workflow;
  /** Set an input (throws with a reason when the value doesn't fit). */
  set(scope: Scope, name: string, value: unknown): void;
  /** An object URL for a file visible from the scope, for image outputs and inputs. */
  fileUrl(scope: Scope, name: string): Promise<string | null>;
}

/** Text typed into a JSON field: JSON when it parses, else the text itself. */
function parseJson(text: string): unknown {
  const t = text.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return text;
  }
}

const label = (v: Variable) => h("span", { class: "wf-io-label", title: v.description || v.name }, v.name, v.description ? h("span", { class: "small muted" }, ` · ${v.description}`) : "");

export class IoCard {
  readonly element = h("div", { class: "wf-io-card" });
  private inputs = new Map<string, { field: HTMLElement; sync(v: unknown): void }>();
  private outputs = new Map<string, { sync(v: unknown): void }>();
  private shape = "";
  private error = h("p", { class: "small warn-text", role: "alert" });

  constructor(
    private host: IoCardHost,
    readonly scope: Scope,
  ) {
    this.update();
  }

  /** Whether the scope has any I/O variables. */
  get empty(): boolean {
    return !this.ioVars().length;
  }

  private ioVars(): Variable[] {
    const wf = this.host.wf();
    const vars = this.scope === GLOBAL ? wf.vars : wf.blocks.find((b) => b.id === this.scope)?.vars;
    return (vars ?? []).filter((v) => v.io);
  }

  /** Rebuild when the variables' definitions changed; otherwise refresh the values. */
  update() {
    const vars = this.ioVars();
    const shape = JSON.stringify(vars.map((v) => [v.id, v.name, v.io, v.type, v.options, v.description]));
    if (shape !== this.shape) {
      this.shape = shape;
      this.build(vars);
    }
    for (const v of vars) (v.io === "input" ? this.inputs : this.outputs).get(v.id)?.sync(v.value);
  }

  private build(vars: Variable[]) {
    this.inputs.clear();
    this.outputs.clear();
    const ins = vars.filter((v) => v.io === "input");
    const outs = vars.filter((v) => v.io === "output");
    this.element.replaceChildren(
      ins.length ? h("div", { class: "wf-io-inputs stack" }, ...ins.map((v) => this.inputRow(v))) : "",
      this.error,
      outs.length ? h("div", { class: "wf-io-outputs stack" }, ...outs.map((v) => this.outputRow(v))) : "",
      !vars.length ? h("p", { class: "small muted" }, "No inputs or outputs: define variables with io input / output (Data tab, or ask the model).") : "",
    );
  }

  private set(v: Variable, value: unknown) {
    try {
      this.host.set(this.scope, v.name, value);
      this.error.textContent = "";
    } catch (e) {
      this.error.textContent = (e as Error).message;
    }
  }

  private inputRow(v: Variable) {
    const busy = (el: HTMLElement) => document.activeElement === el;
    let field: HTMLElement;
    let sync: (value: unknown) => void;
    switch (v.type) {
      case "boolean": {
        const box = h("input", { type: "checkbox", "aria-label": v.name, onchange: () => this.set(v, box.checked) });
        field = h("label", { class: "row wf-io-check" }, box, label(v));
        sync = (value) => (box.checked = value === true);
        this.inputs.set(v.id, { field, sync });
        sync(v.value);
        return h("div", { class: "wf-io-row", "data-var": v.name }, field);
      }
      case "select": {
        const sel = h("select", { "aria-label": v.name, onchange: () => this.set(v, sel.value || null) },
          h("option", { value: "" }, "—"),
          ...(v.options ?? []).map((o) => h("option", { value: o }, o)));
        field = sel;
        sync = (value) => {
          if (!busy(sel)) sel.value = typeof value === "string" ? value : "";
        };
        break;
      }
      case "number": {
        const input = h("input", { type: "number", step: "any", "aria-label": v.name, oninput: () => this.set(v, input.value === "" ? null : Number(input.value)) });
        field = input;
        sync = (value) => {
          if (!busy(input)) input.value = typeof value === "number" ? String(value) : "";
        };
        break;
      }
      case "image": {
        const sel = h("select", { "aria-label": v.name, onchange: () => this.set(v, sel.value || null) });
        const img = h("img", { class: "wf-io-image", alt: v.name, hidden: true });
        field = h("div", { class: "stack" }, sel, img);
        sync = (value) => {
          const files = visibleFiles(this.host.wf(), this.scope).filter((f) => isImage(f.file.mime)).map((f) => f.file.name);
          sel.replaceChildren(h("option", { value: "" }, files.length ? "— pick an image file —" : "No image files (Data tab → Upload)"), ...files.map((n) => h("option", { value: n, selected: n === value }, n)));
          void this.showImage(img, value);
        };
        break;
      }
      case "json": {
        const area = h("textarea", { rows: 3, class: "wf-code", spellcheck: "false", "aria-label": v.name, onchange: () => this.set(v, parseJson(area.value)) });
        field = area;
        sync = (value) => {
          if (!busy(area)) area.value = value === null ? "" : (JSON.stringify(value, null, 2) ?? "");
        };
        break;
      }
      case "longtext": {
        const area = h("textarea", { rows: 5, "aria-label": v.name, oninput: () => this.set(v, area.value) });
        field = area;
        sync = (value) => {
          if (!busy(area)) area.value = typeof value === "string" ? value : value === null ? "" : JSON.stringify(value);
        };
        break;
      }
      default: {
        // text, or no type: a line of text (JSON when it parses, for untyped ones).
        const input = h("input", { "aria-label": v.name, oninput: () => this.set(v, v.type === "text" ? input.value : parseJson(input.value)) });
        field = input;
        sync = (value) => {
          if (!busy(input)) input.value = typeof value === "string" ? value : value === null ? "" : JSON.stringify(value);
        };
      }
    }
    this.inputs.set(v.id, { field, sync });
    sync(v.value);
    return h("label", { class: "wf-io-row stack", "data-var": v.name }, label(v), field);
  }

  private outputRow(v: Variable) {
    const body = h("div", { class: "wf-io-value", role: "status", "aria-label": v.name });
    let last = "\u0000";
    const sync = (value: unknown) => {
      const key = JSON.stringify(value) ?? "null";
      if (key === last) return;
      last = key;
      if (value === null || value === undefined) {
        body.replaceChildren(h("span", { class: "muted" }, "—"));
        return;
      }
      switch (v.type) {
        case "image": {
          const img = h("img", { class: "wf-io-image", alt: v.name });
          body.replaceChildren(img);
          void this.showImage(img, value);
          return;
        }
        case "boolean":
          body.textContent = value === true ? "✓ yes" : value === false ? "✗ no" : String(value);
          return;
        case "json": {
          const tree = h("div", { class: "pg-tree" });
          body.replaceChildren(tree);
          mountJsonTree(tree, value, { expandDepth: 2 });
          return;
        }
        default:
          if (typeof value === "string" || typeof value === "number") body.textContent = String(value);
          else {
            const tree = h("div", { class: "pg-tree" });
            body.replaceChildren(tree);
            mountJsonTree(tree, value, { expandDepth: 1 });
          }
      }
    };
    this.outputs.set(v.id, { sync });
    sync(v.value);
    return h("div", { class: `wf-io-row stack${v.type === "longtext" ? " wf-io-long" : ""}`, "data-var": v.name }, label(v), body);
  }

  private async showImage(img: HTMLImageElement, value: unknown) {
    let src: string | null = null;
    if (typeof value === "string" && value.startsWith("data:image/")) src = value;
    else if (typeof value === "string" && value) src = await this.host.fileUrl(this.scope, value);
    img.hidden = !src;
    if (src) img.src = src;
    else img.removeAttribute("src");
  }
}
