// Choosing backends and models in the workflow UI: the grouped backend <select> (provider · model),
// and the LLM roles picker a block shows in its settings and, as "LLMs ▾", wherever it runs.
// Changes are the user's own; running code reads roles on its next api.llm() call.

import { h } from "../dom";
import { backendLabel, type BackendOption } from "../llm-client";
import { CHAT_ROLE, findBlock, GLOBAL, llmRoleError, resolveBackend, scopeChain, setLlmRoles, type Scope, type Workflow } from "./model";

/**
 * A backend <select>, one <optgroup> per provider. `inheritLabel` adds a first "" choice (null:
 * none). An id that isn't set up here (an imported workflow's) stays selectable, marked.
 */
export function backendSelect(options: BackendOption[], value: string | undefined, inheritLabel: string | null, onchange: (v: string | undefined) => void, label = "Backend"): HTMLSelectElement {
  const sel = h("select", { "aria-label": label, onchange: () => onchange(sel.value || undefined) },
    ...(inheritLabel !== null ? [h("option", { value: "", selected: !value }, inheritLabel)] : []),
    ...backendOptionNodes(options, value),
    ...(value && !options.some(([id]) => id === value) ? [h("option", { value, selected: true }, `${value} (not set up)`)] : []));
  return sel;
}

/** The choices as <option>s, in one <optgroup> per provider (also the playground's picker). */
export function backendOptionNodes(options: BackendOption[], value: string | undefined): Array<HTMLOptionElement | HTMLOptGroupElement> {
  const groups = new Map<string, BackendOption[]>();
  for (const o of options) {
    const g = o[2] ?? "";
    groups.set(g, [...(groups.get(g) ?? []), o]);
  }
  const opt = ([id, text]: BackendOption) => h("option", { value: id, selected: id === value }, text);
  return [...groups].flatMap(([g, list]) => (g ? [h("optgroup", { label: g }, ...list.map(opt))] : list.map(opt)));
}

/** What `role` resolves to from beyond `scope` itself (its ancestors, then the workflow); chat falls back to the backend. */
export function inheritedLlm(wf: Workflow, scope: Scope, role: string, fallback: string): string | undefined {
  for (const s of scopeChain(wf, scope).slice(1)) {
    const id = (s === GLOBAL ? wf.llms : findBlock(wf, s)?.llms)?.[role];
    if (id) return id;
  }
  return role === CHAT_ROLE ? resolveBackend(wf, scope, fallback) : undefined;
}

export interface RolePickerDeps {
  wf(): Workflow;
  options(): BackendOption[];
  fallback(): string;
  /** Save the change (the page's commit). */
  commit(): void;
}

/**
 * The roles `scope` resolves, each with a backend · model choice, plus "Add role". The block's own
 * roles can be removed; inherited ones are overridden by choosing a backend for them here.
 */
/**
 * The "Add role" form's draft, by place: pages rebuild their chrome on every change (a save, a live
 * block's log), and a rebuilt picker must keep what the user is typing and where the focus was.
 */
const drafts = new Map<string, { name: string; pick?: string; focused: boolean }>();

export function rolePicker(deps: RolePickerDeps, scope: Scope, where = "settings"): HTMLElement {
  const key = `${where}:${scope}`;
  const el = h("div", { class: "wf-llm-roles stack" });
  const note = h("span", { class: "small pg-note", role: "status" });
  const change = (changes: Record<string, string>) => {
    try {
      setLlmRoles(deps.wf(), scope, changes);
      deps.commit();
      note.textContent = "";
    } catch (e) {
      note.textContent = (e as Error).message;
    }
    render();
  };
  const render = () => {
    const wf = deps.wf();
    const options = deps.options();
    const own = (scope === GLOBAL ? wf.llms : findBlock(wf, scope)?.llms) ?? {};
    const names = new Set<string>([CHAT_ROLE]);
    for (const s of scopeChain(wf, scope)) for (const r of Object.keys((s === GLOBAL ? wf.llms : findBlock(wf, s)?.llms) ?? {})) names.add(r);
    const rows = [...names].map((role) => {
      const inherited = inheritedLlm(wf, scope, role, deps.fallback());
      const from = role === CHAT_ROLE && !inherited ? "" : inherited ? backendLabel(options, inherited) : "";
      const inheritLabel = inherited ? (role === CHAT_ROLE && scope !== GLOBAL ? `Same as block (${from})` : `Inherit (${from})`) : null;
      const sel = backendSelect(options, own[role], inheritLabel, (v) => change({ [role]: v ?? "" }), `LLM for role ${role}`);
      return h("div", { class: "row wf-llm-role" },
        h("code", { title: role === CHAT_ROLE ? "What this scope's chat runs on" : `api.llm({ use: "${role}", … })` }, role),
        sel,
        own[role] && !inherited ? h("button", { type: "button", class: "small", title: `Remove role ${role}`, "aria-label": `Remove role ${role}`, onclick: () => change({ [role]: "" }) }, "✕") : "");
    });
    const draft = drafts.get(key) ?? { name: "", focused: false };
    drafts.set(key, draft);
    let pick: string | undefined = draft.pick && options.some(([id]) => id === draft.pick) ? draft.pick : options.find((o) => !o[3])?.[0];
    const name: HTMLInputElement = h("input", { placeholder: "new role, e.g. extract", "aria-label": "New role name", size: 14, value: draft.name,
      oninput: () => (draft.name = name.value),
      onfocus: () => (draft.focused = true),
      // Removed by a rebuild: still focused as far as the user is concerned.
      onblur: () => name.isConnected && (draft.focused = false) });
    if (draft.focused) {
      setTimeout(() => {
        if (!name.isConnected || document.activeElement === name) return;
        name.focus();
        name.setSelectionRange(name.value.length, name.value.length);
      });
    }
    const add = h("form", { class: "row wf-llm-add", onsubmit: (e: Event) => {
      e.preventDefault();
      const role = name.value.trim();
      const err = role ? llmRoleError(role) : "Name the role";
      if (err) return void (note.textContent = err);
      if (!pick) return void (note.textContent = "No backend is set up");
      drafts.delete(key);
      change({ [role]: pick });
    } },
      name,
      backendSelect(options, pick, null, (v) => (pick = draft.pick = v), "Backend for the new role"),
      h("button", { type: "submit", class: "small" }, "Add role"));
    el.replaceChildren(
      ...rows,
      add,
      h("p", { class: "small muted" }, "In code: api.llm({ prompt, use: \"role\" }). chat is what this scope's chat runs on."),
      note);
  };
  render();
  return el;
}

/** Popovers left open, by `where:scope`: pages re-render their chrome on every change. */
const openPops = new Set<string>();

/**
 * "LLMs ▾": the role picker as a popover in the extension's own chrome, next to a block's Run / Stop.
 * `where` names the place (app, canvas, tab, card) so it stays open across re-renders.
 */
export function rolesButton(deps: RolePickerDeps, scope: Scope, where: string): HTMLElement {
  const key = `${where}:${scope}`;
  const body = h("div", { class: "wf-llm-pop" });
  const det = h("details", { class: "wf-llms", ontoggle: () => {
    if (det.open) {
      openPops.add(key);
      body.replaceChildren(rolePicker(deps, scope, where));
    } else openPops.delete(key);
  } },
    h("summary", { class: "small", title: "Choose the backend and model for each of this block's LLM roles" }, "LLMs ▾"),
    body);
  if (openPops.has(key)) {
    det.open = true;
    body.replaceChildren(rolePicker(deps, scope, where));
  }
  // On the canvas a press would start dragging the node.
  for (const t of ["pointerdown", "mousedown", "dblclick", "wheel"]) det.addEventListener(t, (e) => e.stopPropagation());
  return det;
}
