// The canvas side panel: tabs for Chat, Components (scope settings and the component editor),
// Data (variables, live and editable, with the step's run info; files: images previewed,
// other types listed for download; datasets read-only), Modules (module-bank libraries the
// workflow uses),
// Run (run / stop, live logs, last result), App (sandboxed preview) and Tools (the registry,
// same panel as the playground's). Its scope follows the canvas selection.

import { h } from "../dom";
import { ToolsPanel } from "../playground/tools-panel";
import { composeApp, locateAppError, type AppErrorReport } from "./app";
import type { TestReport } from "./testing";
import type { SourceInfo } from "../../shared/stack";
import type { AppRunEvents, AppStepRun } from "./step-channel";
import { activeModulesWithCode, missingModules } from "./modules";
import { ModulesTab } from "./modules-tab";
import type { WorkflowChat } from "./chat";
import { deleteFile, fileNameFor, formatBytes, isImage, saveFile } from "./data-files";
import {
  COMPONENT_KINDS,
  deleteComponent,
  GLOBAL,
  defineVar,
  deleteVar,
  moveComponent,
  moveFile,
  moveVar,
  previewValue,
  renameComponent,
  renameFile,
  scopeComponents,
  autoRuns,
  isAppStep,
  isTestName,
  syncEntry,
  type AppSize,
  scopeFiles,
  scopeVars,
  setVar,
  VARIABLE_KINDS,
  scopeLabel,
  validateContent,
  visibleComponents,
  visibleFiles,
  visibleVars,
  writeComponent,
  type Component,
  type ComponentKind,
  type FileMeta,
  type Variable,
  type VariableKind,
  type Scope,
  type Step,
  type Workflow,
} from "./model";
import { toolsUsed } from "./portable";
import type { Runtime } from "./runtime";
import { getFileBlob } from "./store";

export interface PanelApi {
  wf(): Workflow;
  scope(): Scope;
  select(scope: Scope): void;
  /** Save and redraw the canvas (and the panel, unless an editor is open). */
  commit(): void;
  backends(): Array<[string, string]>;
  fallbackBackend(): string;
  runtime: Runtime;
  runStep(id: string): void;
  runAll(): void;
  stop(): void;
  removeStep(id: string): void;
  /** Download the step as a .step.json file (with the workflow's globals). */
  exportStep(id: string): void;
  logs(stepId: string): string[];
  running(): boolean;
  allowScripts(): void;
  setAutoRun(on: boolean): void;
  /** The workflow's active modules changed. */
  modulesChanged(): void;
  /** Save, then open `scope`'s app in its own tab. */
  openAppTab(scope: Scope): Promise<unknown>;
  /** Run the scope's *.test.js files (testing.ts); the panel shows the report. */
  runTests(scope: Scope): Promise<TestReport>;
  testing(): boolean;
}

const WIDTH_KEY = "workflow.panelWidth";
const WIDE_KEY = "workflow.panelWide";
const MIN_PANEL = 320;
/** Canvas left beside a dragged panel. */
const MIN_CANVAS = 160;

function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePref(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

type Tab = "chat" | "components" | "data" | "modules" | "run" | "app" | "tools";
const TABS: Array<[Tab, string]> = [["chat", "Chat"], ["components", "Components"], ["data", "Data"], ["modules", "Modules"], ["run", "Run"], ["app", "App"], ["tools", "Tools"]];


const KIND_HINT: Record<ComponentKind, string> = {
  script: "JavaScript: an async function body with `api` (a step's entry script) or a library for api.lib(name), or a <script src> of an app",
  html: "HTML page; index.html is the app. <link rel=stylesheet href=style.css> and <script src=app.js> load components by name",
  css: "Stylesheet; global CSS applies to every app",
  dataset: "JSON data (api.data.get / api.data.set)",
  text: "Notes, prompts, templates (api.read)",
};

export class SidePanel {
  readonly element = h("aside", { class: "wf-panel" });
  private tab: Tab = "chat";
  private tabBar = h("div", { class: "tabs wf-tabs", role: "tablist" });
  private title = h("div", { class: "wf-panel-title" });
  private wideBtn = h("button", { type: "button", class: "small wf-panel-wide-btn", "aria-pressed": "false", onclick: () => this.setWide(!this.wide) }, "Full width");
  private resizer = h("div", { class: "wf-resizer", role: "separator", "aria-orientation": "vertical", "aria-label": "Resize the side panel", title: "Drag to resize; double-click to reset" });
  private main: HTMLElement | null = null;
  private wide = false;
  private body = h("div", { class: "wf-panel-body" });
  private sections: Record<Tab, HTMLElement>;
  /** The component being edited ("" = a new one), or null. */
  private editing: string | null = null;
  private appFrame: HTMLIFrameElement | null = null;
  private appScope: Scope = GLOBAL;
  private appStatus = h("p", { class: "small muted pg-text", role: "status" });
  private appWaiters: Array<(s: string) => void> = [];
  /** The shown app's scripts (to locate its errors) and the errors it reported since it was rendered. */
  private appSources: ReadonlyMap<string, SourceInfo> = new Map();
  private appErrors: string[] = [];
  /** The app document last sent to the frame: sent again if the sandbox page reloads. */
  private appHtml: string | null = null;
  /** The app step whose app the App tab shows while it runs; `full`: the run made the panel full size. */
  private appRun: { run: AppStepRun; events: AppRunEvents; full: boolean } | null = null;
  private note = h("p", { class: "small", role: "status" });
  /** Object URLs of file blobs, by `${id}:${updatedAt}` (so a changed file gets a new one). */
  private blobUrls = new Map<string, string>();
  /** The file shown large in the Data tab, by id. */
  private previewId: string | null = null;
  /** The file being renamed in the Data tab, by id. */
  private renamingId: string | null = null;
  /** The variable whose value is being edited ("" = the Add form), by id; live updates don't redraw it. */
  private editingVarId: string | null = null;
  /** Variables shown with their full value, by id. */
  private expandedVars = new Set<string>();
  private modulesTab: ModulesTab;

  constructor(private api: PanelApi, chat: WorkflowChat, tools: ToolsPanel) {
    this.modulesTab = new ModulesTab({ wf: () => api.wf(), commit: () => api.commit(), changed: () => api.modulesChanged(), flash: (t, e) => this.flash(t, e) });
    this.sections = {
      chat: chat.element,
      components: h("div", { class: "wf-section stack" }),
      data: h("div", { class: "wf-section stack wf-data" }),
      modules: this.modulesTab.element,
      run: h("div", { class: "wf-section stack" }),
      app: h("div", { class: "wf-section wf-app" }),
      tools: h("div", { class: "wf-section" }, tools.element),
    };
    this.element.append(this.resizer, h("div", { class: "row wf-panel-head" }, this.title, h("span", { class: "pg-spacer" }), this.wideBtn), this.tabBar, this.note, this.body);
    this.resizer.addEventListener("pointerdown", (e) => this.startResize(e));
    this.resizer.addEventListener("dblclick", () => this.setWidth(null));
    window.addEventListener("message", (ev) => this.onAppMessage(ev));
    // The page calls render() once the workflow is loaded.
  }

  /** Lay out in `main` (the canvas | panel grid): the saved width and full-width mode. */
  attach(main: HTMLElement) {
    this.main = main;
    this.setWidth(readPref(WIDTH_KEY) ? Number(readPref(WIDTH_KEY)) : null);
    this.setWide(readPref(WIDE_KEY) === "on");
  }

  /** The panel's width in px, kept within the window; null = the default (about a third). */
  private setWidth(px: number | null) {
    if (!this.main) return;
    if (px === null || !Number.isFinite(px)) {
      this.main.style.removeProperty("--wf-panel-w");
      writePref(WIDTH_KEY, null);
      return;
    }
    const w = Math.round(Math.min(Math.max(px, MIN_PANEL), Math.max(MIN_PANEL, this.main.clientWidth - MIN_CANVAS)));
    this.main.style.setProperty("--wf-panel-w", `${w}px`);
    writePref(WIDTH_KEY, String(w));
  }

  /** Full width: the panel covers the canvas. */
  private setWide(on: boolean) {
    this.wide = on;
    this.main?.classList.toggle("wf-wide", on);
    this.wideBtn.textContent = on ? "Show canvas" : "Full width";
    this.wideBtn.setAttribute("aria-pressed", String(on));
    this.wideBtn.title = on ? "Bring back the canvas beside the panel" : "Widen the panel to the whole window";
    writePref(WIDE_KEY, on ? "on" : null);
  }

  private startResize(e: PointerEvent) {
    if (!this.main || e.button !== 0) return;
    e.preventDefault();
    // Dragging out of full width starts from the full width.
    if (this.wide) this.setWide(false);
    const right = this.main.getBoundingClientRect().right;
    this.resizer.setPointerCapture(e.pointerId);
    this.main.classList.add("wf-resizing");
    const move = (ev: PointerEvent) => this.setWidth(right - ev.clientX);
    const end = () => {
      this.resizer.removeEventListener("pointermove", move);
      this.resizer.removeEventListener("pointerup", end);
      this.resizer.removeEventListener("pointercancel", end);
      this.main?.classList.remove("wf-resizing");
    };
    this.resizer.addEventListener("pointermove", move);
    this.resizer.addEventListener("pointerup", end);
    this.resizer.addEventListener("pointercancel", end);
  }

  flash(text: string, error = false) {
    this.note.textContent = text;
    this.note.classList.toggle("warn-text", error);
    if (text) setTimeout(() => this.note.textContent === text && (this.note.textContent = ""), 6000);
  }

  setTab(tab: Tab) {
    this.tab = tab;
    this.render();
  }

  /** Re-render everything but an open editor (so typing isn't lost) and the chat. */
  render() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    this.title.replaceChildren(
      h("strong", {}, scope === GLOBAL ? "Workflow" : wf.steps.find((s) => s.id === scope)?.title ?? "Step"),
      h("span", { class: "small muted" }, scope === GLOBAL ? " · global scope" : " · step (private scope)"));
    this.tabBar.replaceChildren(...TABS.map(([id, label]) => h("button", { type: "button", role: "tab", "aria-selected": String(id === this.tab), onclick: () => this.setTab(id) }, label)));
    if (this.tab === "components" && this.editing === null) this.renderComponents();
    if (this.tab === "data" && this.renamingId === null && this.editingVarId === null) this.renderData();
    if (this.tab === "modules") void this.modulesTab.render();
    if (this.tab === "run") this.renderRun();
    if (this.tab === "app") this.renderApp();
    // Re-inserting the same section would drop focus and scroll position. The App section stays
    // in place (hidden when another tab shows): moving or detaching its iframe would reload the
    // app and lose what the user did in it, a running app step included.
    const want = this.sections[this.tab];
    const app = this.sections.app;
    if (app.parentElement !== this.body) this.body.append(app);
    for (const c of [...this.body.children]) if (c !== app && c !== want) c.remove();
    if (want !== app && want.parentElement !== this.body) this.body.insertBefore(want, app);
    app.hidden = want !== app;
  }

  /** Scope changed: close the editor. */
  scopeChanged() {
    this.editing = null;
    this.previewId = null;
    this.renamingId = null;
    this.editingVarId = null;
    this.render();
  }

  // ---- Components ---------------------------------------------------------------

  private backendSelect(value: string | undefined, inheritLabel: string, onchange: (v: string | undefined) => void) {
    const options = this.api.backends();
    const sel = h("select", { "aria-label": "Backend", onchange: () => onchange(sel.value || undefined) },
      h("option", { value: "" }, inheritLabel),
      ...options.map(([id, label]) => h("option", { value: id, selected: id === value }, label)),
      ...(value && !options.some(([id]) => id === value) ? [h("option", { value, selected: true }, `${value} (not set up)`)] : []));
    return sel;
  }

  private renderComponents() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const el = this.sections.components;
    const settings = scope === GLOBAL ? this.workflowSettings(wf) : this.stepSettings(wf, wf.steps.find((s) => s.id === scope)!);
    const own = scopeComponents(wf, scope);
    const inherited = scope === GLOBAL ? [] : visibleComponents(wf, scope).filter((v) => v.scope !== scope);
    el.replaceChildren(
      settings,
      h("div", { class: "row" },
        h("h3", {}, scope === GLOBAL ? "Global components" : "Private components"),
        h("span", { class: "pg-spacer" }),
        h("button", { type: "button", onclick: () => this.edit("") }, "Add component")),
      this.editing === "" ? this.editor(null) : "",
      own.length ? h("ul", { class: "wf-comp-list" }, ...own.map((c) => this.componentRow(c))) : h("p", { class: "small muted" }, "None yet. Ask the model in Chat, or add one."),
      inherited.length ? h("details", { class: "wf-inherited" },
        h("summary", { class: "small muted" }, `Also visible here: ${inherited.length} global`),
        h("ul", { class: "wf-comp-list" }, ...inherited.map((v) => h("li", { class: "small" }, h("code", {}, v.component.name), ` ${v.component.kind}`)))) : "",
    );
  }

  private workflowSettings(wf: Workflow) {
    const name = h("input", { value: wf.name, "aria-label": "Workflow name", onchange: () => {
      wf.name = name.value.trim() || "Untitled workflow";
      this.api.commit();
    } });
    const desc = h("textarea", { rows: 2, placeholder: "What this workflow does", "aria-label": "Description", onchange: () => {
      wf.description = desc.value;
      this.api.commit();
    } });
    desc.value = wf.description;
    return h("div", { class: "stack wf-settings" },
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Name"), name),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Description"), desc),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Default backend"),
        this.backendSelect(wf.defaultBackend, `Default (${this.api.fallbackBackend()})`, (v) => {
          if (v) wf.defaultBackend = v;
          else delete wf.defaultBackend;
          this.api.commit();
        })));
  }

  private stepSettings(wf: Workflow, step: Step) {
    const title = h("input", { value: step.title, "aria-label": "Step title", onchange: () => {
      step.title = title.value.trim() || step.title;
      this.api.commit();
    } });
    const instruction = h("textarea", { rows: 3, placeholder: "What this step does, e.g. open site A and log in", "aria-label": "Instruction", onchange: () => {
      step.instruction = instruction.value;
      this.api.commit();
    } });
    instruction.value = step.instruction;
    const scripts = visibleComponents(wf, step.id).filter((v) => v.component.kind === "script");
    const entry = h("select", { "aria-label": "Entry script", onchange: () => {
      if (entry.value) step.entry = entry.value;
      else delete step.entry;
      this.api.commit();
    } }, h("option", { value: "" }, "None"), ...scripts.map((v) => h("option", { value: v.component.name, selected: v.component.name === step.entry }, `${v.component.name}${v.scope === GLOBAL ? " (global)" : ""}`)));
    const url = h("input", { type: "url", value: step.startUrl ?? "", placeholder: "https://… (optional)", "aria-label": "Start URL", onchange: () => {
      const v = url.value.trim();
      if (!v) delete step.startUrl;
      else if (/^https?:\/\//i.test(v)) step.startUrl = v;
      else return this.flash("The start URL must begin with http:// or https://", true);
      this.api.commit();
    } });
    const close = h("input", { type: "checkbox", checked: !!step.closeTabsAfter, onchange: () => {
      step.closeTabsAfter = close.checked;
      this.api.commit();
    } });
    const appSize = h("select", { "aria-label": "Where the app opens", onchange: () => {
      if (appSize.value === "full" || appSize.value === "tab") step.appSize = appSize.value;
      else delete step.appSize;
      this.api.commit();
    } }, ...([["panel", "Side panel"], ["full", "Whole workflow page"], ["tab", "Its own browser tab"]] as const).map(([v, label]) => h("option", { value: v, selected: (step.appSize ?? "panel") === v }, label)));
    const del = h("button", { type: "button", class: "danger small", onclick: () => {
      if (del.dataset.armed !== "1") {
        del.dataset.armed = "1";
        del.textContent = "Click again to delete the step";
        return;
      }
      this.api.removeStep(step.id);
    } }, "Delete step");
    return h("div", { class: "stack wf-settings" },
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Title"), title),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Instruction"), instruction),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Backend for api.llm() and chat"),
        this.backendSelect(step.backend, `Inherit (${wf.defaultBackend ?? this.api.fallbackBackend()})`, (v) => {
          if (v) step.backend = v;
          else delete step.backend;
          this.api.commit();
        })),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Entry script (what Run executes)"), entry),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Start URL (opened in a new tab first)"), url),
      h("label", { class: "small" }, close, " Close the tabs this step opens when it finishes"),
      isAppStep(wf, step)
        ? h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "App step: where its index.html opens when the step runs"), appSize)
        : h("p", { class: "small muted" }, "Add a private html component named index.html to make this an app step: running it shows that app, and the app ends the step with workflowApi.step.done(output)."),
      h("div", { class: "row" },
        h("button", { type: "button", class: "small", title: "Download this step, with the workflow's global components and variables, as a .step.json file", onclick: () => this.api.exportStep(step.id) }, "Export step"),
        del));
  }

  private edit(name: string | null) {
    this.editing = name;
    this.renderComponents();
  }

  private componentRow(c: Component) {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const otherScope = scope === GLOBAL ? null : GLOBAL;
    const del = h("button", { type: "button", class: "pg-link small danger", onclick: () => {
      if (del.dataset.armed !== "1") {
        del.dataset.armed = "1";
        del.textContent = "Sure?";
        return;
      }
      deleteComponent(wf, scope, c.name);
      this.api.commit();
      this.renderComponents();
    } }, "Delete");
    return h("li", { class: "wf-comp" },
      h("div", { class: "row" },
        h("code", {}, c.name),
        h("span", { class: `wf-chip wf-chip-${c.kind}` }, c.kind),
        h("span", { class: "small muted" }, `${c.content.length} chars`),
        h("span", { class: "pg-spacer" }),
        h("button", { type: "button", class: "pg-link small", onclick: () => this.edit(this.editing === c.name ? null : c.name) }, this.editing === c.name ? "Close" : "Edit"),
        otherScope !== null
          ? h("button", { type: "button", class: "pg-link small", title: "Move to the global scope, shared by every step", onclick: () => this.tryMove(scope, GLOBAL, c.name) }, "Make global")
          : this.makePrivateSelect(c),
        del),
      this.editing === c.name ? this.editor(c) : "");
  }

  private makePrivateSelect(c: Component) {
    const wf = this.api.wf();
    if (!wf.steps.length) return "";
    const sel = h("select", { class: "small", "aria-label": `Move ${c.name} to a step`, onchange: () => {
      if (sel.value) this.tryMove(GLOBAL, sel.value, c.name);
    } }, h("option", { value: "" }, "Make private…"), ...wf.steps.map((s) => h("option", { value: s.id }, s.title)));
    return sel;
  }

  private tryMove(from: Scope, to: Scope, name: string) {
    try {
      moveComponent(this.api.wf(), from, to, name);
      this.api.commit();
      this.flash(`Moved ${name} to ${scopeLabel(this.api.wf(), to)}.`);
    } catch (e) {
      this.flash((e as Error).message, true);
    }
    this.renderComponents();
  }

  private editor(c: Component | null) {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const name = h("input", { value: c?.name ?? "", placeholder: "e.g. main, index.html, style.css, articles", "aria-label": "Component name" });
    const kind = h("select", { "aria-label": "Kind" }, ...COMPONENT_KINDS.map((k) => h("option", { value: k, selected: k === (c?.kind ?? "script") }, k)));
    const hint = h("p", { class: "small muted" });
    const content = h("textarea", { class: "wf-code", rows: 14, spellcheck: "false", "aria-label": "Content" });
    content.value = c?.content ?? "";
    const error = h("p", { class: "small warn-text", role: "alert" });
    const showHint = () => (hint.textContent = KIND_HINT[kind.value as ComponentKind]);
    kind.addEventListener("change", showHint);
    showHint();
    const save = () => {
      try {
        const k = kind.value as ComponentKind;
        const err = validateContent(k, content.value);
        if (err) throw new Error(err);
        const newName = name.value.trim();
        if (c && newName !== c.name) renameComponent(wf, scope, c.name, newName);
        const written = writeComponent(wf, scope, newName, k, content.value);
        const step = wf.steps.find((s) => s.id === scope);
        if (step) syncEntry(step, written);
        this.editing = null;
        this.api.commit();
        this.renderComponents();
      } catch (e) {
        error.textContent = (e as Error).message;
      }
    };
    content.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        save();
      }
      // Tab inserts two spaces instead of leaving the field.
      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        content.setRangeText("  ", content.selectionStart, content.selectionEnd, "end");
      }
    });
    return h("div", { class: "wf-editor stack" },
      h("div", { class: "row" }, name, kind),
      hint,
      content,
      error,
      h("div", { class: "row" },
        h("button", { type: "button", class: "primary", onclick: save }, "Save"),
        h("button", { type: "button", onclick: () => this.edit(null) }, "Cancel"),
        h("span", { class: "small muted" }, "⌘/Ctrl + S saves")));
  }

  // ---- Data ---------------------------------------------------------------------

  /** An object URL for a file's bytes, made once per version of the file. */
  private async blobUrl(f: FileMeta): Promise<string | null> {
    const key = `${f.id}:${f.updatedAt}`;
    const have = this.blobUrls.get(key);
    if (have) return have;
    const blob = await getFileBlob(this.api.wf().id, f.id);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    this.blobUrls.set(key, url);
    return url;
  }

  /** Revoke the URLs of files that are gone or changed. */
  private pruneBlobUrls() {
    const live = new Set(visibleFiles(this.api.wf(), this.api.scope()).map(({ file }) => `${file.id}:${file.updatedAt}`));
    for (const [key, url] of this.blobUrls) {
      if (live.has(key)) continue;
      URL.revokeObjectURL(url);
      this.blobUrls.delete(key);
    }
  }

  private renderData() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const el = this.sections.data;
    this.pruneBlobUrls();
    const own = scopeFiles(wf, scope);
    const inherited = scope === GLOBAL ? [] : visibleFiles(wf, scope).filter((v) => v.scope !== scope);
    const shown = [...own.map((file) => ({ file, scope })), ...inherited];
    const previewed = shown.find((v) => v.file.id === this.previewId);
    const picker = h("input", { type: "file", multiple: true, hidden: true, "aria-label": "Upload files", onchange: () => void this.upload([...(picker.files ?? [])]) });
    const datasets = visibleComponents(wf, scope).filter((v) => v.component.kind === "dataset");
    el.replaceChildren(
      ...this.variablesSection(),
      h("div", { class: "row" },
        h("h3", {}, scope === GLOBAL ? "Global files" : "Private files"),
        h("span", { class: "small muted" }, own.length ? `${own.length} · ${formatBytes(own.reduce((n, f) => n + f.size, 0))}` : ""),
        h("span", { class: "pg-spacer" }),
        picker,
        h("button", { type: "button", onclick: () => picker.click() }, "Upload files")),
      h("p", { class: "small muted" }, "Images, audio, PDFs or any other data, up to 25 MB each. Step scripts save them with api.files.save(); apps read them with workflowApi.files. Exports leave files out."),
      previewed ? this.filePreview(previewed.file, previewed.scope) : "",
      own.length ? h("ul", { class: "wf-file-grid" }, ...own.map((f) => this.fileCard(f, scope))) : h("p", { class: "small muted" }, "No files yet."),
      inherited.length ? h("details", { class: "wf-inherited", open: true },
        h("summary", { class: "small muted" }, `Also visible here: ${inherited.length} global`),
        h("ul", { class: "wf-file-grid" }, ...inherited.map((v) => this.fileCard(v.file, v.scope)))) : "",
      h("h3", {}, "Datasets"),
      datasets.length
        ? h("div", { class: "stack" }, ...datasets.map((v) => this.datasetView(v.component, v.scope)))
        : h("p", { class: "small muted" }, "No datasets. Step scripts write them with api.data.set()."),
    );
  }

  // Variables: named JSON values, watched live and editable here.

  private variablesSection(): Array<Node | string> {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const own = scopeVars(wf, scope);
    const inherited = scope === GLOBAL ? [] : visibleVars(wf, scope).filter((v) => v.scope !== scope);
    return [
      h("div", { class: "row" },
        h("h3", {}, scope === GLOBAL ? "Global variables" : "Variables"),
        h("span", { class: "pg-spacer" }),
        h("button", { type: "button", onclick: () => {
          this.editingVarId = "";
          this.renderData();
        } }, "Add variable")),
      h("p", { class: "small muted" }, "Named values the workflow uses and you can watch: URLs, ids, counters, status. Dynamic ones reset when their step runs (global ones when the whole workflow runs); persistent ones keep their value. Scripts use api.vars; the model can create them."),
      this.editingVarId === "" ? this.varForm() : "",
      own.length ? h("ul", { class: "wf-var-list" }, ...own.map((v) => this.varRow(v, scope))) : h("p", { class: "small muted" }, "No variables yet."),
      inherited.length ? h("details", { class: "wf-inherited", open: true },
        h("summary", { class: "small muted" }, `Also visible here: ${inherited.length} global`),
        h("ul", { class: "wf-var-list" }, ...inherited.map((v) => this.varRow(v.variable, v.scope)))) : "",
      this.runInfo(),
    ];
  }

  /** Text typed for a value: JSON when it parses, else the text itself as a string. */
  private static parseValue(text: string): unknown {
    const t = text.trim();
    if (!t) return null;
    try {
      return JSON.parse(t);
    } catch {
      return text;
    }
  }

  private varRow(v: Variable, scope: Scope) {
    const wf = this.api.wf();
    const own = scope === this.api.scope();
    const editing = this.editingVarId === v.id;
    const expanded = this.expandedVars.has(v.id);
    const full = JSON.stringify(v.value, null, 2) ?? "null";
    const value = editing
      ? this.varEditor(v, scope)
      : h("pre", { class: `wf-var-value${expanded ? " wf-var-expanded" : ""}`, title: expanded ? "Click to collapse" : "Click to show all", onclick: () => {
        if (expanded) this.expandedVars.delete(v.id);
        else this.expandedVars.add(v.id);
        this.renderData();
      } }, expanded ? full : previewValue(v.value, 200));
    const del = h("button", { type: "button", class: "pg-link small danger", onclick: () => {
      if (del.dataset.armed !== "1") {
        del.dataset.armed = "1";
        del.textContent = "Sure?";
        return;
      }
      deleteVar(wf, scope, v.name);
      this.api.commit();
    } }, "Delete");
    const actions = own && !editing
      ? [
        h("button", { type: "button", class: "pg-link small", onclick: () => {
          this.editingVarId = v.id;
          this.renderData();
        } }, "Edit"),
        v.kind === "dynamic" ? h("button", { type: "button", class: "pg-link small", title: `Back to ${previewValue(v.initial, 60)}`, onclick: () => {
          setVar(wf, scope, v.name, v.initial);
          this.api.commit();
        } }, "Reset") : "",
        scope === GLOBAL ? this.moveVarSelect(v) : h("button", { type: "button", class: "pg-link small", onclick: () => this.tryMoveVar(scope, GLOBAL, v.name) }, "Make global"),
        del,
      ]
      : [];
    return h("li", { class: "wf-var", "data-var": v.name },
      h("div", { class: "row" },
        h("code", {}, v.name),
        h("span", { class: `wf-chip wf-var-${v.kind}`, title: v.kind === "dynamic" ? "Resets to its initial value when its step (or, for global ones, the workflow) runs" : "Keeps its value across runs" }, v.kind),
        own ? "" : h("span", { class: "small muted" }, "global"),
        h("span", { class: "small muted", title: new Date(v.updatedAt).toLocaleString() }, new Date(v.updatedAt).toLocaleTimeString()),
        h("span", { class: "pg-spacer" }),
        ...actions),
      v.description ? h("p", { class: "small muted wf-var-desc" }, v.description) : "",
      value);
  }

  private varEditor(v: Variable, scope: Scope) {
    const input = h("textarea", { class: "wf-code", rows: 3, spellcheck: "false", "aria-label": `Value of ${v.name}` });
    input.value = JSON.stringify(v.value, null, 2) ?? "null";
    const error = h("p", { class: "small warn-text", role: "alert" });
    const done = (save: boolean) => {
      if (save) {
        try {
          setVar(this.api.wf(), scope, v.name, SidePanel.parseValue(input.value));
        } catch (e) {
          error.textContent = (e as Error).message;
          return;
        }
      }
      this.editingVarId = null;
      this.api.commit();
      this.renderData();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        done(true);
      }
      if (e.key === "Escape") done(false);
    });
    queueMicrotask(() => input.focus());
    return h("div", { class: "stack" }, input, error,
      h("div", { class: "row" },
        h("button", { type: "button", class: "primary small", onclick: () => done(true) }, "Save"),
        h("button", { type: "button", class: "small", onclick: () => done(false) }, "Cancel"),
        h("span", { class: "small muted" }, "JSON; other text is saved as a string. Shift+Enter: new line")));
  }

  private varForm() {
    const name = h("input", { placeholder: "e.g. loginUrl, pagesDone, status", "aria-label": "Variable name" });
    const kind = h("select", { "aria-label": "Variable kind" }, ...VARIABLE_KINDS.map((k) => h("option", { value: k }, k)));
    const initial = h("input", { placeholder: "Initial value (JSON or text), default null", "aria-label": "Initial value" });
    const description = h("input", { placeholder: "What it tracks (optional)", "aria-label": "Variable description" });
    const error = h("p", { class: "small warn-text", role: "alert" });
    const close = () => {
      this.editingVarId = null;
      this.renderData();
    };
    const add = () => {
      try {
        defineVar(this.api.wf(), this.api.scope(), name.value.trim(), { kind: kind.value as VariableKind, initial: SidePanel.parseValue(initial.value), description: description.value.trim() });
      } catch (e) {
        error.textContent = (e as Error).message;
        return;
      }
      this.editingVarId = null;
      this.api.commit();
      this.renderData();
    };
    return h("div", { class: "wf-editor stack" },
      h("div", { class: "row" }, name, kind),
      initial,
      description,
      error,
      h("div", { class: "row" },
        h("button", { type: "button", class: "primary", onclick: add }, "Add"),
        h("button", { type: "button", onclick: close }, "Cancel")));
  }

  private moveVarSelect(v: Variable) {
    const wf = this.api.wf();
    if (!wf.steps.length) return "";
    const sel = h("select", { class: "small", "aria-label": `Move ${v.name} to a step`, onchange: () => {
      if (sel.value) this.tryMoveVar(GLOBAL, sel.value, v.name);
    } }, h("option", { value: "" }, "Make private…"), ...wf.steps.map((s) => h("option", { value: s.id }, s.title)));
    return sel;
  }

  private tryMoveVar(from: Scope, to: Scope, name: string) {
    try {
      moveVar(this.api.wf(), from, to, name);
      this.api.commit();
      this.flash(`Moved ${name} to ${scopeLabel(this.api.wf(), to)}.`);
    } catch (e) {
      this.flash((e as Error).message, true);
    }
    this.renderData();
  }

  /** Read-only: the step's last input, output and status, and the current tab; for the workflow, each step's status. */
  private runInfo() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const current = this.api.runtime.ctx.current;
    const row = (name: string, value: string) => h("li", { class: "wf-var wf-var-info", "data-info": name }, h("div", { class: "row" }, h("code", {}, name)), h("pre", { class: "wf-var-value" }, value));
    let rows: HTMLElement[];
    if (scope === GLOBAL) {
      rows = wf.steps.map((s) => row(s.title, s.lastRun ? `${s.lastRun.status} · ${(s.lastRun.ms / 1000).toFixed(1)} s · ${new Date(s.lastRun.startedAt).toLocaleTimeString()}` : "not run"));
    } else {
      const r = wf.steps.find((s) => s.id === scope)?.lastRun;
      rows = [
        row("status", r ? `${r.status} · ${(r.ms / 1000).toFixed(1)} s · ${new Date(r.startedAt).toLocaleTimeString()}${r.error ? ` · ${r.error.split("\n")[0]}` : ""}` : "not run"),
        row("input", r && "input" in r ? previewValue(r.input, 200) : "—"),
        row("output", r && r.output !== undefined ? previewValue(r.output, 200) : "—"),
      ];
    }
    rows.push(row("current tab", current == null ? "none" : String(current)));
    return h("details", { class: "wf-run-info", open: true },
      h("summary", { class: "small muted" }, scope === GLOBAL ? "Run info (read-only): steps" : "Run info (read-only): last run"),
      h("ul", { class: "wf-var-list" }, ...rows));
  }

  private async upload(files: File[]) {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const done: string[] = [];
    for (const file of files) {
      const name = fileNameFor(file.name);
      try {
        await saveFile(wf, scope, name, file, () => this.api.commit(), { exact: true });
        done.push(name);
      } catch (e) {
        this.flash(`${file.name}: ${(e as Error).message}`, true);
        return;
      }
    }
    if (done.length) this.flash(`Uploaded ${done.join(", ")}.`);
  }

  private fileCard(f: FileMeta, scope: Scope) {
    const wf = this.api.wf();
    const own = scope === this.api.scope();
    const image = isImage(f.mime);
    const ext = /\.([A-Za-z0-9]+)$/.exec(f.name)?.[1]?.toUpperCase() ?? f.mime.split("/")[1]?.toUpperCase() ?? "FILE";
    const thumb = image
      ? h("img", { class: "wf-file-thumb", alt: f.name })
      : h("div", { class: "wf-file-thumb wf-file-badge" }, ext.slice(0, 5));
    if (image) void this.blobUrl(f).then((url) => url && ((thumb as HTMLImageElement).src = url));
    const download = h("a", { class: "pg-link small", download: f.name, href: "#", onclick: async (e: Event) => {
      if (download.getAttribute("href") !== "#") return;
      e.preventDefault();
      const url = await this.blobUrl(f);
      if (!url) return this.flash(`The bytes of ${f.name} are missing`, true);
      download.setAttribute("href", url);
      download.click();
    } }, "Download");
    const del = h("button", { type: "button", class: "pg-link small danger", onclick: () => {
      if (del.dataset.armed !== "1") {
        del.dataset.armed = "1";
        del.textContent = "Sure?";
        return;
      }
      if (this.previewId === f.id) this.previewId = null;
      deleteFile(wf, scope, f.name, () => this.api.commit()).catch((e: Error) => this.flash(e.message, true));
    } }, "Delete");
    const renaming = this.renamingId === f.id;
    const rename = h("input", { value: f.name, class: "small", "aria-label": `New name for ${f.name}` });
    const finishRename = (save: boolean) => {
      this.renamingId = null;
      if (save) {
        try {
          renameFile(wf, scope, f.name, rename.value.trim());
        } catch (e) {
          this.flash((e as Error).message, true);
        }
      }
      this.api.commit();
      this.renderData();
    };
    rename.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finishRename(true);
      if (e.key === "Escape") finishRename(false);
    });
    const actions = own
      ? [
        download,
        h("button", { type: "button", class: "pg-link small", onclick: () => {
          this.renamingId = f.id;
          this.renderData();
        } }, "Rename"),
        scope === GLOBAL ? this.moveFileSelect(f) : h("button", { type: "button", class: "pg-link small", title: "Move to the global scope, shared by every step", onclick: () => this.tryMoveFile(scope, GLOBAL, f.name) }, "Make global"),
        del,
      ]
      : [download, h("span", { class: "small muted" }, "global")];
    return h("li", { class: `wf-file${this.previewId === f.id ? " wf-file-selected" : ""}`, "data-file": f.name },
      h("button", { type: "button", class: "wf-file-open", title: image ? `Preview ${f.name}` : `Details of ${f.name}`, onclick: () => {
        this.previewId = this.previewId === f.id ? null : f.id;
        this.renderData();
      } }, thumb),
      renaming ? h("div", { class: "row" }, rename, h("button", { type: "button", class: "small", onclick: () => finishRename(true) }, "OK")) : h("code", { class: "wf-file-name", title: f.name }, f.name),
      h("span", { class: "small muted" }, `${f.mime} · ${formatBytes(f.size)}`),
      h("div", { class: "row wf-file-actions" }, ...actions));
  }

  private filePreview(f: FileMeta, scope: Scope) {
    const body = isImage(f.mime) ? h("img", { class: "wf-file-large", alt: f.name }) : h("p", { class: "small muted" }, `Preview for ${f.mime} files is coming later; download it to open it.`);
    if (isImage(f.mime)) void this.blobUrl(f).then((url) => url && ((body as HTMLImageElement).src = url));
    return h("figure", { class: "wf-file-preview stack" },
      body,
      h("figcaption", { class: "row small" },
        h("code", {}, f.name),
        h("span", { class: "muted" }, `${f.mime} · ${formatBytes(f.size)} · ${scope === GLOBAL ? "global" : "private"} · ${new Date(f.updatedAt).toLocaleString()}`),
        h("span", { class: "pg-spacer" }),
        h("button", { type: "button", class: "pg-link small", onclick: () => {
          this.previewId = null;
          this.renderData();
        } }, "Close")));
  }

  private moveFileSelect(f: FileMeta) {
    const wf = this.api.wf();
    if (!wf.steps.length) return "";
    const sel = h("select", { class: "small", "aria-label": `Move ${f.name} to a step`, onchange: () => {
      if (sel.value) this.tryMoveFile(GLOBAL, sel.value, f.name);
    } }, h("option", { value: "" }, "Make private…"), ...wf.steps.map((s) => h("option", { value: s.id }, s.title)));
    return sel;
  }

  private tryMoveFile(from: Scope, to: Scope, name: string) {
    try {
      moveFile(this.api.wf(), from, to, name);
      this.api.commit();
      this.flash(`Moved ${name} to ${scopeLabel(this.api.wf(), to)}.`);
    } catch (e) {
      this.flash((e as Error).message, true);
    }
    this.renderData();
  }

  private datasetView(c: Component, scope: Scope) {
    let text = c.content;
    try {
      text = c.content.trim() ? JSON.stringify(JSON.parse(c.content), null, 2) : "(empty)";
    } catch {
      /* show as stored */
    }
    const LIMIT = 20_000;
    return h("details", { class: "wf-dataset" },
      h("summary", { class: "small" }, h("code", {}, c.name), ` ${scope === GLOBAL ? "global" : "private"} · ${c.content.length} chars`),
      h("pre", { class: "pg-tool-result" }, text.length > LIMIT ? `${text.slice(0, LIMIT)}\n… (${text.length - LIMIT} more chars; edit it in Components)` : text));
  }

  // ---- Run ----------------------------------------------------------------------

  private renderRun() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const el = this.sections.run;
    const running = this.api.running();
    const untrusted = wf.untrusted
      ? h("div", { class: "warn stack" },
        h("p", {}, "This workflow was imported. Its scripts don't run until you allow them."),
        h("p", { class: "small" }, `Tools its scripts call: ${toolsUsed(wf).join(", ") || "none"}. Read the scripts in Components first.`),
        h("button", { type: "button", class: "primary", onclick: () => this.api.allowScripts() }, "Allow scripts"))
      : "";
    const buttons = h("div", { class: "row" },
      scope !== GLOBAL ? h("button", { type: "button", class: "primary", disabled: running || !!wf.untrusted, onclick: () => this.api.runStep(scope) }, "Run step") : "",
      h("button", { type: "button", disabled: running || !!wf.untrusted || !wf.steps.length, onclick: () => this.api.runAll() }, "Run workflow"),
      h("button", { type: "button", disabled: !running, onclick: () => this.api.stop() }, "Stop"));
    const auto = h("input", { type: "checkbox", checked: autoRuns(wf), disabled: !!wf.untrusted, onchange: () => this.api.setAutoRun(auto.checked) });
    const autoRun = h("label", { class: "small", title: "Steps, scripts and tools the chat or this workflow's scripts call go ahead without asking. Only for this workflow; deleting parts of it and adding modules still ask." },
      auto, " Auto-run: don't ask before tools in this workflow");
    const steps = scope === GLOBAL ? wf.steps : wf.steps.filter((s) => s.id === scope);
    el.replaceChildren(
      untrusted,
      buttons,
      autoRun,
      this.testsCard(wf, scope),
      h("p", { class: "small muted" }, `Run opens the step's start URL, then runs its entry script. Each step's return value is the next step's api.input. Browser tools act on the step's current tab; ${autoRuns(wf) ? "auto-run is on, so tools run without asking." : "tools set to “Ask first” ask here."}`),
      this.confirmBox,
      ...steps.map((s) => this.runCard(s)),
    );
  }

  /** The last test report, and the scope it was for. */
  private tests: { scope: Scope; report?: TestReport; error?: string } | null = null;

  /** Test results (from run_tests or the Run tests button) are shown in the Run tab. */
  showTests(scope: Scope, result: { report?: TestReport; error?: string }) {
    this.tests = { scope, ...result };
    if (this.tab === "run") this.render();
  }

  private testsCard(wf: Workflow, scope: Scope) {
    const scopes = scope === GLOBAL ? [GLOBAL, ...wf.steps.map((s) => s.id)] : [scope];
    const count = scopes.reduce((n, s) => n + scopeComponents(wf, s).filter((c) => c.kind === "script" && isTestName(c.name)).length, 0);
    const testing = this.api.testing();
    const run = h("button", {
      type: "button",
      disabled: testing || !count || !!wf.untrusted,
      title: count ? "Run the *.test.js files here. Calls to the LLM, tools and tabs are faked, and writes are thrown away, unless a test asks for real ones." : "No test files here: tests are script components named *.test.js",
      onclick: () => {
        this.tests = { scope };
        this.render();
        void this.api.runTests(scope).then(
          (report) => this.showTests(scope, { report }),
          (e: Error) => this.showTests(scope, { error: e.message }),
        );
      },
    }, testing ? "Testing…" : `Run tests (${count})`);
    const t = this.tests && this.tests.scope === scope ? this.tests : null;
    const report = t?.report;
    return h("section", { class: "card wf-tests stack" },
      h("div", { class: "row" }, h("strong", {}, "Tests"), h("span", { class: "pg-spacer" }),
        report ? h("span", { class: `small wf-status wf-status-${report.failed ? "error" : "ok"}` }, `${report.passed}/${report.total} passed`) : "",
        run),
      t?.error ? h("pre", { class: "small warn-text wf-run-error" }, t.error) : "",
      report
        ? h("ul", { class: "wf-test-list" }, ...report.results.map((r) =>
          h("li", { class: `wf-test wf-test-${r.status}` },
            h("span", { class: "small" }, `${r.status === "pass" ? "✓" : "✗"} `, h("code", {}, r.file), ` ${r.name}`, h("span", { class: "muted" }, ` · ${r.ms} ms`)),
            r.error ? h("pre", { class: "small warn-text wf-run-error" }, r.error) : "",
            r.appErrors?.length ? h("pre", { class: "small warn-text wf-run-error" }, r.appErrors.join("\n")) : "",
            r.logs?.length ? h("details", {}, h("summary", { class: "small" }, `Log (${r.logs.length})`), h("pre", { class: "wf-output" }, r.logs.join("\n"))) : "")))
        : !t && count ? h("p", { class: "small muted" }, `${count} test file${count === 1 ? "" : "s"}. The workflow chat runs them with run_tests.`) : "");
  }

  /** "Ask first" prompts for tools a step script calls. */
  readonly confirmBox = h("div", { class: "wf-confirms stack" });

  /** `who`: a step title, or { subject } for other callers (tests). */
  confirmTool(name: string, args: Record<string, unknown>, who: string | { subject: string }): Promise<boolean> {
    this.setTab("run");
    return new Promise((resolve) => {
      const box = h("div", { class: "warn stack" },
        h("p", { class: "small" }, typeof who === "string" ? `Step “${who}” wants to run ` : `${who.subject} `, h("code", {}, name)),
        h("pre", { class: "pg-tool-args" }, JSON.stringify(args, null, 2)),
        h("div", { class: "row" },
          h("button", { type: "button", class: "primary", onclick: () => answer(true) }, "Run"),
          h("button", { type: "button", onclick: () => answer(false) }, "Deny")));
      const answer = (ok: boolean) => {
        box.remove();
        resolve(ok);
      };
      this.confirmBox.append(box);
    });
  }

  private runCard(step: Step) {
    const r = step.lastRun;
    const live = this.api.logs(step.id);
    const logs = live.length ? live : (r?.logs ?? []);
    let output = "";
    try {
      output = r?.output === undefined ? "" : JSON.stringify(r.output, null, 2);
    } catch {
      output = String(r?.output);
    }
    return h("section", { class: "card wf-run" },
      h("div", { class: "row" }, h("strong", {}, step.title), h("span", { class: "pg-spacer" }),
        h("span", { class: `small wf-status wf-status-${r?.status ?? "none"}` }, r ? `${r.status} · ${(r.ms / 1000).toFixed(1)} s · ${new Date(r.startedAt).toLocaleTimeString()}` : "not run")),
      r?.error ? h("pre", { class: "small warn-text wf-run-error" }, r.error) : "",
      output && output !== "null" ? h("details", { open: true }, h("summary", { class: "small" }, "Output"), h("pre", { class: "wf-output" }, output.length > 20000 ? `${output.slice(0, 20000)}\n…` : output)) : "",
      logs.length ? h("details", { open: live.length > 0 }, h("summary", { class: "small" }, `Log (${logs.length})`), h("pre", { class: "wf-output" }, logs.join("\n"))) : "");
  }

  // ---- App ----------------------------------------------------------------------

  /** Show the app visible from `scope`; resolves "ok" once it loaded, or what went wrong. */
  async preview(scope: Scope): Promise<string> {
    const run = this.appRun?.run;
    if (run && scope !== run.step.id) return `The app of step "${run.step.title}" is running in the App tab; preview again when it finishes`;
    this.appScope = scope;
    this.tab = "app";
    this.render();
    const wf = this.api.wf();
    // Active module-bank libraries are preloaded in the app (THREE, pdfjsLib…).
    const [modules, absent] = await Promise.all([activeModulesWithCode(wf).catch(() => []), missingModules(wf).catch(() => [])]);
    const app = composeApp(wf, scope, modules, run ? run.step : null);
    if (!app) {
      this.appStatus.textContent = "No app here: add an html component named index.html.";
      return "No app: add an html component named index.html";
    }
    const errors: string[] = [];
    if (app.missing.length) errors.push(`Not found as components: ${app.missing.join(", ")}`);
    if (absent.length) errors.push(`Active modules missing from the module bank: ${absent.map((m) => m.name).join(", ")}`);
    this.appStatus.textContent = `${run ? `Step "${run.step.title}" is waiting for you` : `Showing ${app.entry} from ${scopeLabel(wf, scope)}`}${errors.length ? ` · ${errors[0]}` : ""}`;
    const frame = this.ensureFrame();
    const html = (this.appHtml = app.html);
    this.appSources = app.sources;
    this.appErrors = [];
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish("The app did not finish loading within 10 s"), 10_000);
      const finish = (s: string) => {
        clearTimeout(timer);
        // Errors the app reported while loading, each with its component and line.
        const all = [...(s === "ok" && this.appErrors.length ? [] : [s]), ...this.appErrors.map((e) => `App error: ${e}`), ...errors];
        resolve(all.length ? all.join("\n") : "ok");
      };
      this.appWaiters.push(finish);
      const post = () => frame.contentWindow?.postMessage({ type: "render", html }, "*");
      // A frame still loading gets it from its app-sandbox-ready message.
      if (frame.dataset.ready === "1") post();
    });
  }

  private ensureFrame(): HTMLIFrameElement {
    if (this.appFrame) return this.appFrame;
    const frame = (this.appFrame = h("iframe", { class: "wf-app-frame", title: "Workflow app preview", src: chrome.runtime.getURL("ui/app-sandbox.html") }));
    return frame;
  }

  // ---- App steps: the step's app runs here (side panel, or the whole page when "full") ------

  /** Show a running app step's app; it ends the step with events.done / fail / cancel. */
  async startAppRun(run: AppStepRun, events: AppRunEvents) {
    this.appRun = { run, events, full: false };
    this.resizeAppRun(run.size);
    const r = await this.preview(run.step.id);
    if (r.startsWith("No app")) events.fail(r);
  }

  resizeAppRun(size: AppStepRun["size"]) {
    const a = this.appRun;
    if (!a) return;
    const isFull = this.element.classList.contains("wf-app-full");
    if (size === "full" && !isFull) {
      this.element.classList.add("wf-app-full");
      a.full = true;
    } else if (size === "panel" && isFull && a.full) {
      this.element.classList.remove("wf-app-full");
      a.full = false;
    }
    if (this.tab === "app") this.renderApp();
  }

  /** The run ended (done, fail, cancel, Stop, or it moved to its own tab). */
  endAppRun() {
    const a = this.appRun;
    if (!a) return;
    this.appRun = null;
    if (a.full) this.element.classList.remove("wf-app-full");
    this.appFrame?.contentWindow?.postMessage({ type: "step-run", step: null }, "*");
    this.appStatus.textContent = `Step "${a.run.step.title}" ended.`;
    if (this.tab === "app") this.renderApp();
  }

  private renderApp() {
    const frame = this.ensureFrame();
    const wf = this.api.wf();
    const scope = this.appRun?.run.step.id ?? this.api.scope();
    const el = this.sections.app;
    const full = h("button", { type: "button", onclick: () => {
      this.element.classList.toggle("wf-app-full");
      full.textContent = this.element.classList.contains("wf-app-full") ? "Exit full size" : "Full size";
    } }, this.element.classList.contains("wf-app-full") ? "Exit full size" : "Full size");
    if (el.contains(frame)) {
      el.firstElementChild?.replaceWith(this.appBar(scope, full));
      return;
    }
    el.replaceChildren(this.appBar(scope, full), this.appStatus, frame);
    if (!frame.dataset.ready && composeApp(wf, scope)) frame.addEventListener("load", () => void this.preview(scope), { once: true });
  }

  private appBar(scope: Scope, full: HTMLElement) {
    const a = this.appRun;
    if (a) {
      return h("div", { class: "row wf-app-run" },
        h("strong", { class: "small" }, `Running: ${a.run.step.title}`),
        full,
        h("button", { type: "button", title: "Move this step's app to its own browser tab", onclick: () => a.events.resize("tab") }, "Open in new tab"),
        h("span", { class: "pg-spacer" }),
        h("button", { type: "button", class: "danger", title: "Stop this step without a result", onclick: () => a.events.cancel() }, "Cancel step"));
    }
    return h("div", { class: "row" },
      h("button", { type: "button", class: "primary", onclick: () => void this.preview(scope) }, "Render"),
      full,
      h("button", { type: "button", title: "Open this app full-window in its own browser tab; it keeps working with this workflow's data and the LLM", onclick: () => void this.api.openAppTab(scope).catch((e: Error) => this.flash(e.message, true)) }, "Open in new tab"),
      h("span", { class: "small muted" }, "Apps run sandboxed; window.workflowApi reaches datasets and the LLM."));
  }

  private onAppMessage(ev: MessageEvent) {
    if (!this.appFrame || ev.source !== this.appFrame.contentWindow) return;
    const m = ev.data as { type?: string; callId?: string; method?: string; args?: unknown[]; message?: string };
    if (m?.type === "app-sandbox-ready") {
      // The sandbox page (re)loaded: it shows nothing until it gets the app.
      this.appFrame.dataset.ready = "1";
      if (this.appHtml !== null) this.appFrame.contentWindow?.postMessage({ type: "render", html: this.appHtml }, "*");
    } else if (m?.type === "app-loaded") {
      // Give scripts that start on load a moment to fail.
      setTimeout(() => this.appWaiters.splice(0).forEach((f) => f("ok")), 300);
    } else if (m?.type === "app-error") {
      const located = locateAppError(ev.data as AppErrorReport, this.appSources);
      if (this.appErrors.length < 10 && !this.appErrors.includes(located)) this.appErrors.push(located);
      this.appStatus.textContent = `App error: ${located}`;
    } else if (m?.type === "step-done" || m?.type === "step-fail" || m?.type === "step-resize") {
      const a = this.appRun;
      const d = ev.data as { stepId?: string; output?: unknown; message?: string; size?: string };
      if (!a || (m.type !== "step-resize" && d.stepId !== a.run.step.id)) return;
      if (m.type === "step-done") a.events.done(d.output ?? null);
      else if (m.type === "step-fail") a.events.fail(String(d.message ?? ""));
      else a.events.resize(d.size === "full" || d.size === "tab" ? d.size : "panel");
    } else if (m?.type === "app-api" && m.callId) {
      const scope = this.appScope;
      const run = this.appRun?.run;
      // A running app step's app gets the step methods (tool, tabs…); a preview gets the app subset.
      const handle = run && run.step.id === scope ? run.handle : this.api.runtime.handler(scope, (line) => (this.appStatus.textContent = `log: ${line}`), { app: true });
      handle(String(m.method), Array.isArray(m.args) ? m.args : []).then(
        (result) => this.appFrame?.contentWindow?.postMessage({ type: "app-api-result", callId: m.callId, result: result ?? null }, "*"),
        (e: Error) => this.appFrame?.contentWindow?.postMessage({ type: "app-api-result", callId: m.callId, error: e.message }, "*"),
      );
    }
  }

  get currentTab() {
    return this.tab;
  }
}
