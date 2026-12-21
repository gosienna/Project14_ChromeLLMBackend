// The canvas side panel: tabs for Chat, Components (block settings and the
// component editor), Data (the scope's I/O card; variables, live and editable, with their I/O and
// type; the block's run info; files: images previewed, other types listed for download; datasets
// read-only), Modules (module-bank libraries the workflow uses), Run (run / start / stop, live logs,
// last result, tests), App (the selected block's UI when it runs in the side panel: its frame or
// its I/O card, a preview, or where it runs instead) and Tools (the
// registry, same panel as the playground's). Its scope follows the canvas selection.

import { checkGeometry, effectiveMatches, MAX_PATTERNS, patternError, permissionOrigins } from "../../shared/page-blocks";
import { h } from "../dom";
import type { BackendOption } from "../llm-client";
import { backendSelect, rolePicker, rolesButton, type RolePickerDeps } from "./llm-roles";
import { ToolsPanel } from "../playground/tools-panel";
import type { TestReport } from "./testing";
import { ModulesTab } from "./modules-tab";
import { SkillsTab } from "./skills-tab";
import type { WorkflowChat } from "./chat";
import { deleteFile, fileNameFor, formatBytes, isImage, saveFile } from "./data-files";
import {
  BLOCK_LOCATIONS,
  RUN_LOCATIONS,
  BLOCK_UIS,
  isBlockLocation,
  LOCATION_LABEL,
  type BlockLocation,
  blockEntry,
  blockMode,
  blockUi,
  COMPONENT_KINDS,
  deleteComponent,
  GLOBAL,
  defineVar,
  deleteVar,
  hasUi,
  moveComponent,
  moveFile,
  moveVar,
  previewValue,
  renameComponent,
  renameFile,
  scopeComponents,
  autoRuns,
  isTestName,
  scopeFiles,
  scopeVars,
  setVar,
  VAR_TYPES,
  VARIABLE_KINDS,
  scopeLabel,
  validateContent,
  visibleComponents,
  visibleFiles,
  visibleVars,
  writeComponent,
  type BlockUi,
  type Component,
  type ComponentKind,
  type FileMeta,
  type Variable,
  type VariableKind,
  type VarIo,
  type VarType,
  type Scope,
  type Block,
  type Workflow,
  blockLocation,
} from "./model";
import { appEntryBlock, appIcon, isAppIcon } from "./app-meta";
import { toolsUsed } from "./portable";
import type { Runtime } from "./runtime";
import { getFileBlob } from "./store";
import { IoCard, type IoCardHost } from "./io-card";

export interface PanelApi {
  wf(): Workflow;
  scope(): Scope;
  select(scope: Scope): void;
  /** Save and redraw the canvas (and the panel, unless an editor is open). */
  commit(): void;
  backends(): BackendOption[];
  fallbackBackend(): string;
  runtime: Runtime;
  /** Run a block (a live one starts), at `where` if given (it moves there if it runs elsewhere). */
  runBlock(id: string, where?: BlockLocation): void;
  /** Where a block runs now, if it runs: at a location of this page, or in another page. */
  where(id: string): { at: BlockLocation; elsewhere: boolean } | null;
  /** Bring the tab a block runs in to the front. */
  focusTab(id: string): void;
  /** Stop one block. */
  stopBlock(id: string): void;
  /** Show the block's UI in the App tab without running it. */
  previewBlock(id: string): Promise<string>;
  runAll(): void;
  /** Stop everything. */
  stop(): void;
  /** The I/O cards' host (shared with the canvas and the block's own tab). */
  card: IoCardHost;
  /** The App tab's slot changed (shown, hidden, another block): lay the frames out again. */
  placeFrames(): void;
  removeBlock(id: string): void;
  /** Download the block as a .block.json file (with the workflow's globals). */
  exportBlock(id: string): void;
  logs(blockId: string): string[];
  running(): boolean;
  allowScripts(): void;
  setAutoRun(on: boolean): void;
  /** The workflow's active modules changed. */
  modulesChanged(): void;
  /** A block's skills changed. */
  skillsChanged(): void;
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

type Tab = "chat" | "components" | "data" | "modules" | "skills" | "run" | "app" | "tools";
const TABS: Array<[Tab, string]> = [["chat", "Chat"], ["components", "Components"], ["data", "Data"], ["modules", "Modules"], ["skills", "Skills"], ["run", "Run"], ["app", "App"], ["tools", "Tools"]];


const LOCATION_DESC: Record<BlockLocation, string> = {
  canvas: "The canvas, under its node",
  panel: "The side panel (App tab)",
  tab: "A browser tab of its own",
  page: "Web pages it matches (a frame on the page)",
};

const KIND_HINT: Record<ComponentKind, string> = {
  script: "JavaScript: main.js is a headless block's code (the body of an async function with `api`); others are a UI's <script src>, or libraries for api.lib(name)",
  html: "HTML page; a block's index.html is its UI. <link rel=stylesheet href=style.css> and <script src=app.js> load components by name",
  css: "Stylesheet; global CSS applies to every block's UI",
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
  /** Where the selected block's frame is laid out (FrameLayer), in the App tab. */
  readonly appSlot = h("div", { class: "wf-app-slot" });
  private appStatus = h("p", { class: "small muted pg-text", role: "status" });
  /** The I/O card of the scope the Data tab shows. */
  private ioCard: IoCard | null = null;
  /** The I/O card the App tab shows for a block without its own UI. */
  private appCard: IoCard | null = null;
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
  private skillsTab: SkillsTab;

  constructor(private api: PanelApi, chat: WorkflowChat, tools: ToolsPanel) {
    this.modulesTab = new ModulesTab({ wf: () => api.wf(), commit: () => api.commit(), changed: () => api.modulesChanged(), flash: (t, e) => this.flash(t, e) });
    this.skillsTab = new SkillsTab({ wf: () => api.wf(), scope: () => api.scope(), select: (s) => api.select(s), commit: () => api.commit(), changed: () => api.skillsChanged() });
    this.sections = {
      chat: chat.element,
      components: h("div", { class: "wf-section stack" }),
      data: h("div", { class: "wf-section stack wf-data" }),
      modules: this.modulesTab.element,
      skills: this.skillsTab.element,
      run: h("div", { class: "wf-section stack" }),
      app: h("div", { class: "wf-section wf-app" }),
      tools: h("div", { class: "wf-section" }, tools.element),
    };
    this.element.append(this.resizer, h("div", { class: "row wf-panel-head" }, this.title, h("span", { class: "pg-spacer" }), this.wideBtn), this.tabBar, this.note, this.body);
    this.resizer.addEventListener("pointerdown", (e) => this.startResize(e));
    this.resizer.addEventListener("dblclick", () => this.setWidth(null));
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
      h("strong", {}, scope === GLOBAL ? "Workflow" : wf.blocks.find((s) => s.id === scope)?.title ?? "Block"),
      h("span", { class: "small muted" }, scope === GLOBAL ? " · global scope" : " · block (private scope)"));
    this.tabBar.replaceChildren(...TABS.map(([id, label]) => h("button", { type: "button", role: "tab", "aria-selected": String(id === this.tab), onclick: () => this.setTab(id) }, label)));
    if (this.tab === "components" && this.editing === null) this.renderComponents();
    // Typing in the I/O card: rebuilding the tab would move the field and drop the focus.
    const typing = !!this.ioCard?.element.contains(document.activeElement) && this.ioCard.scope === scope;
    if (this.tab === "data" && this.renamingId === null && this.editingVarId === null && !typing) this.renderData();
    if (this.tab === "modules") void this.modulesTab.render();
    if (this.tab === "skills") void this.skillsTab.render();
    if (this.tab === "run") this.renderRun();
    const typingApp = !!this.appCard?.element.contains(document.activeElement) && this.appCard.scope === scope;
    if (this.tab === "app" && !typingApp) this.renderApp();
    if (this.tab === "app" && typingApp) this.appCard?.update();
    // The data tab keeps its card when only values changed.
    if (this.tab === "data" && (this.renamingId !== null || this.editingVarId !== null || typing)) this.ioCard?.update();
    // Re-inserting the same section would drop focus and scroll position. The App section stays
    // in place (hidden when another tab shows): moving or detaching its iframe would reload the
    // app and lose what the user did in it, a running app block included.
    const want = this.sections[this.tab];
    const app = this.sections.app;
    if (app.parentElement !== this.body) this.body.append(app);
    for (const c of [...this.body.children]) if (c !== app && c !== want) c.remove();
    if (want !== app && want.parentElement !== this.body) this.body.insertBefore(want, app);
    app.hidden = want !== app;
    this.api.placeFrames();
  }

  /** The block whose UI the App tab shows (null on the global scope). */
  get appBlock(): string | null {
    return this.tab === "app" && this.api.scope() !== GLOBAL ? this.api.scope() : null;
  }

  /** Scope changed: close the editor. */
  scopeChanged() {
    this.editing = null;
    this.previewId = null;
    this.renamingId = null;
    this.editingVarId = null;
    this.render();
  }

  /** Show the Components tab with `name` (a component of the current scope) open in the editor. */
  openComponent(name: string) {
    this.editing = name;
    this.setTab("components");
    this.renderComponents();
    const ed = this.sections.components.querySelector<HTMLElement>(".wf-comp.editing");
    ed?.scrollIntoView({ block: "nearest" });
    ed?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
  }

  // ---- Components ---------------------------------------------------------------

  private backendSelect(value: string | undefined, inheritLabel: string, onchange: (v: string | undefined) => void) {
    return backendSelect(this.api.backends(), value, inheritLabel, onchange);
  }

  /** What the role pickers need: the workflow, the backend choices, and the page's commit. */
  private get roleDeps(): RolePickerDeps {
    return { wf: () => this.api.wf(), options: () => this.api.backends(), fallback: () => this.api.fallbackBackend(), commit: () => this.api.commit() };
  }

  private llmsField(scope: Scope) {
    return h("div", { class: "wf-field" }, h("span", { class: "small muted" }, scope === GLOBAL ? "LLM roles (blocks inherit them)" : "LLM roles"), rolePicker(this.roleDeps, scope));
  }

  private renderComponents() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const el = this.sections.components;
    const settings = scope === GLOBAL ? this.workflowSettings(wf) : this.blockSettings(wf, wf.blocks.find((s) => s.id === scope)!);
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
    const name = h("input", { value: wf.name, "aria-label": "App name", onchange: () => {
      wf.name = name.value.trim() || "Untitled app";
      this.api.commit();
    } });
    const desc = h("textarea", { rows: 2, placeholder: "What this app does", "aria-label": "Description", onchange: () => {
      wf.description = desc.value;
      this.api.commit();
    } });
    desc.value = wf.description;
    // My apps: the tile's icon and the block Run opens.
    const setApp = (patch: Partial<NonNullable<Workflow["app"]>>) => {
      const next = { ...wf.app, ...patch };
      for (const k of Object.keys(next) as Array<keyof typeof next>) if (!next[k]) delete next[k];
      if (Object.keys(next).length) wf.app = next;
      else delete wf.app;
      this.api.commit();
    };
    const icon = h("input", { value: wf.app?.icon ?? "", placeholder: appIcon(wf), maxlength: 16, size: 4, "aria-label": "App icon", onchange: () => {
      const v = icon.value.trim();
      if (v && !isAppIcon(v)) {
        icon.value = wf.app?.icon ?? "";
        icon.setCustomValidity("1 to 4 characters, such as an emoji");
        icon.reportValidity();
        return;
      }
      icon.setCustomValidity("");
      setApp({ icon: v || undefined });
    } }) as HTMLInputElement;
    const auto = appEntryBlock({ ...wf, app: undefined });
    const opens = h("select", { "aria-label": "My apps opens", onchange: () => setApp({ mainBlock: opens.value || undefined }) },
      h("option", { value: "", selected: !wf.app?.mainBlock }, `Automatic (${auto?.title ?? "nothing to run"})`),
      ...wf.blocks.filter((b) => blockLocation(wf, b) !== "page").map((b) => h("option", { value: b.id, selected: wf.app?.mainBlock === b.id }, b.title)));
    return h("div", { class: "stack wf-settings" },
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Name"), name),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Description"), desc),
      h("div", { class: "row" },
        h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "App icon"), icon),
        h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "My apps opens"), opens)),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Default backend"),
        this.backendSelect(wf.defaultBackend, `Default (${this.api.fallbackBackend()})`, (v) => {
          if (v) wf.defaultBackend = v;
          else delete wf.defaultBackend;
          this.api.commit();
        })),
      this.llmsField(GLOBAL),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Run blocks in (unless a block says otherwise)"),
        this.locationSelect(wf.blockLocation ?? "panel", null, (v) => {
          if (v && v !== "panel") wf.blockLocation = v;
          else delete wf.blockLocation;
          this.api.commit();
        })));
  }

  /** Canvas / side panel / its own tab; `inherit` adds a "Default" choice (value ""). */
  private locationSelect(value: BlockLocation | undefined, inherit: string | null, onchange: (v: BlockLocation | undefined) => void, withPage = false) {
    const sel = h("select", { "aria-label": "Runs in", onchange: () => onchange(isBlockLocation(sel.value) ? sel.value : undefined) },
      ...(inherit !== null ? [h("option", { value: "", selected: !value }, inherit)] : []),
      ...(withPage ? BLOCK_LOCATIONS : RUN_LOCATIONS).map((loc) => h("option", { value: loc, selected: value === loc }, LOCATION_DESC[loc])));
    return sel;
  }

  private blockSettings(wf: Workflow, block: Block) {
    const title = h("input", { value: block.title, "aria-label": "Block title", onchange: () => {
      block.title = title.value.trim() || block.title;
      this.api.commit();
    } });
    const instruction = h("textarea", { rows: 3, placeholder: "What this block does, e.g. show the time in another city", "aria-label": "Instruction", onchange: () => {
      block.instruction = instruction.value;
      this.api.commit();
    } });
    instruction.value = block.instruction;
    const mode = h("select", { "aria-label": "Mode", onchange: () => {
      if (mode.value === "live") block.mode = "live";
      else delete block.mode;
      this.api.commit();
    } }, h("option", { value: "once", selected: blockMode(block) === "once" }, "Once: runs to an output, in run order"), h("option", { value: "live", selected: blockMode(block) === "live" }, "Live: keeps running until stopped (listeners)"));
    const ui = h("select", { "aria-label": "Shows", disabled: !hasUi(block), onchange: () => {
      block.ui = ui.value as BlockUi;
      this.api.commit();
    } }, ...BLOCK_UIS.map((u) => h("option", { value: u, selected: blockUi(block) === u }, u === "card" ? "Its inputs and outputs (a card)" : "Its own UI (index.html)")));
    const location = this.locationSelect(block.location, `Default (${LOCATION_LABEL[wf.blockLocation ?? "panel"].toLowerCase()})`, (v) => {
      if (v) block.location = v;
      else delete block.location;
      if (v === "page" && !block.page) block.page = { matches: [] };
      this.api.commit();
    }, true);
    const url = h("input", { type: "url", value: block.startUrl ?? "", placeholder: "https://… (optional)", "aria-label": "Start URL", onchange: () => {
      const v = url.value.trim();
      if (!v) delete block.startUrl;
      else if (/^https?:\/\//i.test(v)) block.startUrl = v;
      else return this.flash("The start URL must begin with http:// or https://", true);
      this.api.commit();
    } });
    const close = h("input", { type: "checkbox", checked: !!block.closeTabsAfter, onchange: () => {
      block.closeTabsAfter = close.checked;
      this.api.commit();
    } });
    const del = h("button", { type: "button", class: "danger small", onclick: () => {
      if (del.dataset.armed !== "1") {
        del.dataset.armed = "1";
        del.textContent = "Click again to delete the block";
        return;
      }
      this.api.removeBlock(block.id);
    } }, "Delete block");
    const entry = blockEntry(block);
    return h("div", { class: "stack wf-settings" },
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Title"), title),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Instruction"), instruction),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Runs"), mode),
      h("p", { class: "small muted" }, entry
        ? `It runs its ${entry.name}${entry.kind === "html" ? " (a UI)" : " (code)"}. `
        : "Nothing to run yet: add a private main.js (code, the body of an async function with api) or index.html (a UI). ",
        "Its inputs and outputs are its variables with io input / output (Data tab)."),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Backend for api.llm() and chat"),
        this.backendSelect(block.backend, `Inherit (${wf.defaultBackend ?? this.api.fallbackBackend()})`, (v) => {
          if (v) block.backend = v;
          else delete block.backend;
          this.api.commit();
        })),
      this.llmsField(block.id),
      h("div", { class: "row" },
        h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Runs in"), location),
        h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Shows"), ui)),
      block.location === "page" ? this.pageSettings(block) : "",
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Start URL (opened in a new tab first)"), url),
      h("label", { class: "small" }, close, " Close the tabs this block opens when it finishes"),
      h("div", { class: "row" },
        h("button", { type: "button", class: "small", title: "Download this block, with the app's global components and variables, as a .block.json file", onclick: () => this.api.exportBlock(block.id) }, "Export block"),
        del));
  }

  /**
   * A page block's settings: the URL patterns it starts on, how it starts, where its frame sits,
   * and the user's own switch (with the host access the sites need). Only the user switches it on.
   */
  private pageSettings(block: Block) {
    const page = (block.page ??= { matches: [] });
    const patterns = h("textarea", { rows: 3, placeholder: "Empty: every website\nor patterns such as https://example.com/*", "aria-label": "Page URL patterns", onchange: () => {
      const list = patterns.value.split("\n").map((s) => s.trim()).filter(Boolean);
      const bad = list.map(patternError).find((e) => e);
      if (bad) return this.flash(bad, true);
      if (list.length > MAX_PATTERNS) return this.flash(`At most ${MAX_PATTERNS} patterns`, true);
      const next = [...new Set(list)];
      // Other pages than the ones the user switched it on for: off again until they say so.
      if (next.join("\n") !== page.matches.join("\n")) delete page.enabled;
      page.matches = next;
      this.api.commit();
    } });
    patterns.value = page.matches.join("\n");
    const start = h("select", { "aria-label": "Starts", onchange: () => {
      if (start.value === "auto") page.start = "auto";
      else delete page.start;
      this.api.commit();
    } }, h("option", { value: "button", selected: page.start !== "auto" }, "A launcher on the page; starts when clicked"), h("option", { value: "auto", selected: page.start === "auto" }, "Starts as the page loads"));
    const surface = h("textarea", { rows: 2, placeholder: '{ "place": { "right": "16px", "bottom": "16px", "width": "360px", "height": "480px" } }', "aria-label": "Surface geometry", onchange: () => {
      const text = surface.value.trim();
      try {
        if (!text) delete page.surface;
        else page.surface = checkGeometry(JSON.parse(text));
      } catch (e) {
        return this.flash(`Surface: ${(e as Error).message}`, true);
      }
      this.api.commit();
    } });
    surface.value = page.surface ? JSON.stringify(page.surface) : "";
    const access = h("p", { class: "small muted", role: "status" });
    const origins = () => permissionOrigins(effectiveMatches(page.matches));
    const grant = async () => {
      const ok = await chrome.permissions.request({ origins: origins() }).catch(() => false);
      if (!ok) this.flash("Access to those sites was not granted: the block can't start there", true);
      void showAccess();
      return ok;
    };
    const active = h("input", { type: "checkbox", checked: !!page.enabled, onchange: async () => {
      if (active.checked) {
        // Asked from this click; the block starts only where it has access.
        if (!(await grant())) {
          active.checked = false;
          return;
        }
        page.enabled = true;
      } else delete page.enabled;
      this.api.commit();
    } });
    const grantBtn = h("button", { type: "button", class: "small", onclick: () => void grant() }, "Grant access");
    const showAccess = async () => {
      const have = await Promise.all(origins().map((o) => chrome.permissions.contains({ origins: [o] }).catch(() => false)));
      const missing = origins().filter((_, i) => !have[i]);
      const where = page.matches.length ? "matching pages" : "every website";
      access.textContent = missing.length ? `No access yet to: ${page.matches.length ? missing.join(", ") : "every website"}` : page.enabled ? `Active: it starts on ${where} (reload a page that is open).` : `Access granted. Switch it on to start it on ${where}.`;
      grantBtn.hidden = !missing.length;
    };
    void showAccess();
    return h("fieldset", { class: "wf-page-settings stack" },
      h("legend", { class: "small" }, "On web pages"),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "URL patterns, one per line (empty: every website)"), patterns),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Starts"), start),
      h("label", { class: "wf-field" }, h("span", { class: "small muted" }, "Where its frame sits (JSON; empty: bottom-right, 360 × 480)"), surface),
      h("label", { class: "small" }, active, " Active on pages (only you can switch this on; the chat can't)"),
      h("div", { class: "row" }, access, grantBtn),
      h("p", { class: "small muted" }, "It runs in a transparent frame on the page: its index.html draws everything, api.page reads and changes the page. The extension's small badge (drag, minimize, stop) stays on top."));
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
    return h("li", { class: `wf-comp${this.editing === c.name ? " editing" : ""}` },
      h("div", { class: "row" },
        h("code", {}, c.name),
        h("span", { class: `wf-chip wf-chip-${c.kind}` }, c.kind),
        h("span", { class: "small muted" }, `${c.content.length} chars`),
        h("span", { class: "pg-spacer" }),
        h("button", { type: "button", class: "pg-link small", onclick: () => this.edit(this.editing === c.name ? null : c.name) }, this.editing === c.name ? "Close" : "Edit"),
        otherScope !== null
          ? h("button", { type: "button", class: "pg-link small", title: "Move to the global scope, shared by every block", onclick: () => this.tryMove(scope, GLOBAL, c.name) }, "Make global")
          : this.makePrivateSelect(c),
        del),
      this.editing === c.name ? this.editor(c) : "");
  }

  private makePrivateSelect(c: Component) {
    const wf = this.api.wf();
    if (!wf.blocks.length) return "";
    const sel = h("select", { class: "small", "aria-label": `Move ${c.name} to a block`, onchange: () => {
      if (sel.value) this.tryMove(GLOBAL, sel.value, c.name);
    } }, h("option", { value: "" }, "Make private…"), ...wf.blocks.map((s) => h("option", { value: s.id }, s.title)));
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
    const name = h("input", { value: c?.name ?? "", placeholder: "e.g. main.js, index.html, app.js, style.css, articles", "aria-label": "Component name" });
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
        writeComponent(wf, scope, newName, k, content.value);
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
    if (!this.ioCard || this.ioCard.scope !== scope) this.ioCard = new IoCard(this.api.card, scope);
    else this.ioCard.update();
    el.replaceChildren(
      this.ioCard.empty ? "" : h("section", { class: "card stack" }, h("h3", {}, "Inputs and outputs"), h("p", { class: "small muted" }, "As the block shows them where it runs, when it has no UI of its own."), this.ioCard.element),
      ...this.variablesSection(),
      h("div", { class: "row" },
        h("h3", {}, scope === GLOBAL ? "Global files" : "Private files"),
        h("span", { class: "small muted" }, own.length ? `${own.length} · ${formatBytes(own.reduce((n, f) => n + f.size, 0))}` : ""),
        h("span", { class: "pg-spacer" }),
        picker,
        h("button", { type: "button", onclick: () => picker.click() }, "Upload files")),
      h("p", { class: "small muted" }, "Images, audio, PDFs or any other data, up to 25 MB each. Blocks save them with api.files.save() and read them with api.files. Exports ask whether to include them."),
      previewed ? this.filePreview(previewed.file, previewed.scope) : "",
      own.length ? h("ul", { class: "wf-file-grid" }, ...own.map((f) => this.fileCard(f, scope))) : h("p", { class: "small muted" }, "No files yet."),
      inherited.length ? h("details", { class: "wf-inherited", open: true },
        h("summary", { class: "small muted" }, `Also visible here: ${inherited.length} global`),
        h("ul", { class: "wf-file-grid" }, ...inherited.map((v) => this.fileCard(v.file, v.scope)))) : "",
      h("h3", {}, "Datasets"),
      datasets.length
        ? h("div", { class: "stack" }, ...datasets.map((v) => this.datasetView(v.component, v.scope)))
        : h("p", { class: "small muted" }, "No datasets. Blocks write them with api.data.set()."),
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
      h("p", { class: "small muted" }, "Named values the app uses and you can watch: URLs, ids, counters, status. A block's inputs (io input: you set them, here or on the block's card) and outputs (io output: the block writes them) are variables. Dynamic ones reset when their block runs (global ones when the whole app runs); persistent ones keep their value. Blocks use api.vars (api.in / api.out), live ones react with api.vars.watch."),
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
        v.io ? h("span", { class: `wf-io wf-io-${v.io}`, title: v.io === "input" ? "An input of its block" : "An output of its block" }, v.io) : "",
        v.type ? h("span", { class: "small muted" }, v.type) : "",
        h("span", { class: `wf-chip wf-var-${v.kind}`, title: v.kind === "dynamic" ? "Resets to its initial value when its block (or, for global ones, the app) runs" : "Keeps its value across runs" }, v.kind),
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
    const name = h("input", { placeholder: "e.g. timezone, text, suggestions, status", "aria-label": "Variable name" });
    const io = h("select", { "aria-label": "Input or output" }, h("option", { value: "" }, "Not I/O"), h("option", { value: "input" }, "Input"), h("option", { value: "output" }, "Output"));
    const type = h("select", { "aria-label": "Type" }, h("option", { value: "" }, "any (JSON)"), ...VAR_TYPES.filter((t) => t !== "json").map((t) => h("option", { value: t }, t)));
    const kind = h("select", { "aria-label": "Variable kind" }, ...VARIABLE_KINDS.map((k) => h("option", { value: k, selected: k === "dynamic" }, k)));
    const options = h("input", { placeholder: "Choices, comma-separated", "aria-label": "Choices", hidden: true });
    const initial = h("input", { placeholder: "Initial value (JSON or text), default null", "aria-label": "Initial value" });
    const description = h("input", { placeholder: "What it is (optional)", "aria-label": "Variable description" });
    const error = h("p", { class: "small warn-text", role: "alert" });
    // Inputs keep their value by default; select needs its choices.
    io.addEventListener("change", () => (kind.value = io.value === "input" ? "persistent" : "dynamic"));
    type.addEventListener("change", () => (options.hidden = type.value !== "select"));
    const close = () => {
      this.editingVarId = null;
      this.renderData();
    };
    const add = () => {
      try {
        const t = type.value as VarType | "";
        const raw = SidePanel.parseValue(initial.value);
        // A text variable's initial value is the text as typed.
        const init = (t === "text" || t === "longtext" || t === "select" || t === "image") && initial.value.trim() ? initial.value : raw;
        defineVar(this.api.wf(), this.api.scope(), name.value.trim(), {
          kind: kind.value as VariableKind,
          initial: init,
          description: description.value.trim(),
          ...(io.value ? { io: io.value as VarIo } : {}),
          ...(t ? { type: t } : {}),
          ...(t === "select" ? { options: options.value.split(",").map((o) => o.trim()).filter(Boolean) } : {}),
        });
      } catch (e) {
        error.textContent = (e as Error).message;
        return;
      }
      this.editingVarId = null;
      this.api.commit();
      this.renderData();
    };
    return h("div", { class: "wf-editor stack" },
      h("div", { class: "row" }, name, io, type, kind),
      options,
      initial,
      description,
      error,
      h("div", { class: "row" },
        h("button", { type: "button", class: "primary", onclick: add }, "Add"),
        h("button", { type: "button", onclick: close }, "Cancel")));
  }

  private moveVarSelect(v: Variable) {
    const wf = this.api.wf();
    if (!wf.blocks.length) return "";
    const sel = h("select", { class: "small", "aria-label": `Move ${v.name} to a block`, onchange: () => {
      if (sel.value) this.tryMoveVar(GLOBAL, sel.value, v.name);
    } }, h("option", { value: "" }, "Make private…"), ...wf.blocks.map((s) => h("option", { value: s.id }, s.title)));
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

  /** Read-only: the block's last input, output and status, and the current tab; for the workflow, each block's status. */
  private runInfo() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const current = this.api.runtime.ctx.current;
    const row = (name: string, value: string) => h("li", { class: "wf-var wf-var-info", "data-info": name }, h("div", { class: "row" }, h("code", {}, name)), h("pre", { class: "wf-var-value" }, value));
    let rows: HTMLElement[];
    if (scope === GLOBAL) {
      rows = wf.blocks.map((s) => row(s.title, s.lastRun ? `${s.lastRun.status} · ${(s.lastRun.ms / 1000).toFixed(1)} s · ${new Date(s.lastRun.startedAt).toLocaleTimeString()}` : "not run"));
    } else {
      const r = wf.blocks.find((s) => s.id === scope)?.lastRun;
      rows = [
        row("status", r ? `${r.status} · ${(r.ms / 1000).toFixed(1)} s · ${new Date(r.startedAt).toLocaleTimeString()}${r.error ? ` · ${r.error.split("\n")[0]}` : ""}` : "not run"),
        row("input", r && "input" in r ? previewValue(r.input, 200) : "—"),
        row("output", r && r.output !== undefined ? previewValue(r.output, 200) : "—"),
      ];
    }
    rows.push(row("current tab", current == null ? "none" : String(current)));
    return h("details", { class: "wf-run-info", open: true },
      h("summary", { class: "small muted" }, scope === GLOBAL ? "Run info (read-only): blocks" : "Run info (read-only): last run"),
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
        scope === GLOBAL ? this.moveFileSelect(f) : h("button", { type: "button", class: "pg-link small", title: "Move to the global scope, shared by every block", onclick: () => this.tryMoveFile(scope, GLOBAL, f.name) }, "Make global"),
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
    if (!wf.blocks.length) return "";
    const sel = h("select", { class: "small", "aria-label": `Move ${f.name} to a block`, onchange: () => {
      if (sel.value) this.tryMoveFile(GLOBAL, sel.value, f.name);
    } }, h("option", { value: "" }, "Make private…"), ...wf.blocks.map((s) => h("option", { value: s.id }, s.title)));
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
        h("p", {}, "This app was imported. Its scripts don't run until you allow them."),
        h("p", { class: "small" }, `Tools its scripts call: ${toolsUsed(wf).join(", ") || "none"}. Read the scripts in Components first.`),
        h("button", { type: "button", class: "primary", onclick: () => this.api.allowScripts() }, "Allow scripts"))
      : "";
    const block = scope === GLOBAL ? undefined : wf.blocks.find((b) => b.id === scope);
    const live = this.api.runtime.live;
    const blockLive = !!block && (!!this.api.runtime.runner.get(block.id)?.running || !!this.api.where(block.id)?.elsewhere);
    const buttons = h("div", { class: "row" },
      block
        ? blockLive
          ? h("button", { type: "button", class: "danger", onclick: () => this.api.stopBlock(block.id) }, "Stop block")
          : h("button", { type: "button", class: "primary", disabled: (running && blockMode(block) === "once") || !!wf.untrusted, onclick: () => this.api.runBlock(block.id) }, blockMode(block) === "live" ? "Start block" : "Run block")
        : "",
      h("button", { type: "button", disabled: running || !!wf.untrusted || !wf.blocks.length, onclick: () => this.api.runAll() }, "Run app"),
      h("button", { type: "button", disabled: !running && !live.length, title: "Stop the run and every live block", onclick: () => this.api.stop() }, live.length ? `Stop all (${live.length} live)` : "Stop"));
    const auto = h("input", { type: "checkbox", checked: autoRuns(wf), disabled: !!wf.untrusted, onchange: () => this.api.setAutoRun(auto.checked) });
    const autoRun = h("label", { class: "small", title: "Blocks, scripts and every tool the chat or this app's scripts call go ahead without asking, deletes and module adds included. Only for this app." },
      auto, " Auto-run: don't ask before tools in this app");
    const blocks = scope === GLOBAL ? wf.blocks : wf.blocks.filter((s) => s.id === scope);
    el.replaceChildren(
      untrusted,
      buttons,
      autoRun,
      this.testsCard(wf, scope),
      h("p", { class: "small muted" }, `Run app starts the live blocks, then runs the once blocks in order: each one's output (api.done, or main.js's return value) is the next one's api.input. Live blocks keep running until stopped. Browser tools act on the block's current tab; ${autoRuns(wf) ? "auto-run is on, so tools run without asking." : "tools set to “Ask first” ask here."}`),
      this.confirmBox,
      ...blocks.map((s) => this.runCard(s)),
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
    const scopes = scope === GLOBAL ? [GLOBAL, ...wf.blocks.map((s) => s.id)] : [scope];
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
        : !t && count ? h("p", { class: "small muted" }, `${count} test file${count === 1 ? "" : "s"}. The app chat runs them with run_tests.`) : "");
  }

  /** "Ask first" prompts for tools a block calls. */
  readonly confirmBox = h("div", { class: "wf-confirms stack" });

  /** `who`: a block title, or { subject } for other callers (tests). */
  confirmTool(name: string, args: Record<string, unknown>, who: string | { subject: string }): Promise<boolean> {
    this.setTab("run");
    return new Promise((resolve) => {
      const box = h("div", { class: "warn stack" },
        h("p", { class: "small" }, typeof who === "string" ? `Block “${who}” wants to run ` : `${who.subject} `, h("code", {}, name)),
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

  private runCard(block: Block) {
    const r = block.lastRun;
    const running = this.api.runtime.runner.get(block.id);
    const live = this.api.logs(block.id);
    const logs = live.length ? live : (r?.logs ?? []);
    let output = "";
    try {
      output = r?.output === undefined ? "" : JSON.stringify(r.output, null, 2);
    } catch {
      output = String(r?.output);
    }
    return h("section", { class: "card wf-run" },
      h("div", { class: "row" }, h("strong", {}, block.title), h("span", { class: `wf-badge wf-mode-${blockMode(block)}` }, blockMode(block)), h("span", { class: "pg-spacer" }),
        running?.running
          ? h("span", { class: `small wf-status wf-status-${running.mode === "live" ? "live" : "running"}` }, running.mode === "live" ? "live" : "running…")
          : h("span", { class: `small wf-status wf-status-${r?.status ?? "none"}` }, r ? `${r.status} · ${(r.ms / 1000).toFixed(1)} s · ${new Date(r.startedAt).toLocaleTimeString()}` : "not run")),
      running?.errors.length ? h("pre", { class: "small warn-text wf-run-error" }, running.errors.slice(-3).join("\n")) : "",
      r?.error ? h("pre", { class: "small warn-text wf-run-error" }, r.error) : "",
      output && output !== "null" ? h("details", { open: true }, h("summary", { class: "small" }, "Output"), h("pre", { class: "wf-output" }, output.length > 20000 ? `${output.slice(0, 20000)}\n…` : output)) : "",
      logs.length ? h("details", { open: live.length > 0 }, h("summary", { class: "small" }, `Log (${logs.length})`), h("pre", { class: "wf-output" }, logs.join("\n"))) : "");
  }

  // ---- App: the selected block's UI ------------------------------------------------------

  /** Show the App tab (a preview or a run is about to be laid over its slot). */
  showApp() {
    if (this.tab !== "app") this.setTab("app");
  }

  /** A status line for the App tab (what is shown, or what went wrong). */
  appMessage(text: string) {
    this.appStatus.textContent = text;
  }

  private renderApp() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const el = this.sections.app;
    const block = scope === GLOBAL ? undefined : wf.blocks.find((b) => b.id === scope);
    const frame = block ? this.api.runtime.runner.get(block.id) : undefined;
    const where = block ? this.api.where(block.id) : null;
    // Running, but shown elsewhere: on the canvas, or in another page (its own tab).
    const away = !!block && !!where && (where.elsewhere || where.at !== "panel");
    const full = h("button", { type: "button", onclick: () => {
      this.element.classList.toggle("wf-app-full");
      full.textContent = this.element.classList.contains("wf-app-full") ? "Exit full size" : "Full size";
      this.api.placeFrames();
    } }, this.element.classList.contains("wf-app-full") ? "Exit full size" : "Full size");
    let bar: HTMLElement;
    if (!block) bar = h("p", { class: "small muted" }, "Select a block to see its UI.");
    else if (away) {
      bar = h("div", { class: "row wf-app-run" },
        h("strong", { class: "small" }, where!.elsewhere ? `Running in its own tab: ${block.title}` : `Running on the canvas: ${block.title}`),
        h("span", { class: "pg-spacer" }),
        where!.elsewhere ? h("button", { type: "button", onclick: () => this.api.focusTab(block.id) }, "Focus tab") : "",
        h("button", { type: "button", title: where!.elsewhere ? "Stop it in its tab and run it here (it restarts)" : "Show it here (it keeps running)", onclick: () => this.api.runBlock(block.id, "panel") }, "Show here"),
        h("button", { type: "button", class: "danger", onclick: () => this.api.stopBlock(block.id) }, "Stop"));
    } else if (frame?.running) {
      bar = h("div", { class: "row wf-app-run" },
        h("strong", { class: "small" }, `${frame.mode === "live" ? "Live" : "Running"}: ${block.title}`),
        full,
        h("span", { class: "pg-spacer" }),
        h("button", { type: "button", title: "Show it under its node on the canvas (it keeps running)", onclick: () => this.api.runBlock(block.id, "canvas") }, "To canvas"),
        h("button", { type: "button", title: "Run it in a tab of its own (it restarts there)", onclick: () => this.api.runBlock(block.id, "tab") }, "To its tab"),
        rolesButton(this.roleDeps, block.id, "app"),
        h("button", { type: "button", class: "danger", title: "Stop this block", onclick: () => this.api.stopBlock(block.id) }, "Stop"));
    } else {
      const runnable = !!blockEntry(block) && !wf.untrusted;
      bar = h("div", { class: "row" },
        h("button", { type: "button", class: "primary", disabled: !hasUi(block), title: hasUi(block) ? "Show its index.html without running it" : "This block has no UI (index.html)", onclick: () => void this.api.previewBlock(block.id) }, "Preview"),
        h("button", { type: "button", disabled: !runnable, title: "Run it here, in the side panel", onclick: () => this.api.runBlock(block.id, "panel") }, blockMode(block) === "live" ? "Start here" : "Run here"),
        h("button", { type: "button", disabled: !runnable, title: "Run it in a tab of its own", onclick: () => this.api.runBlock(block.id, "tab") }, "In its tab"),
        full,
        h("span", { class: "pg-spacer" }),
        rolesButton(this.roleDeps, block.id, "app"));
    }
    const errors = frame?.errors.length && !away ? h("pre", { class: "small warn-text wf-run-error" }, frame.errors.slice(-3).join("\n")) : "";
    // The block's own UI (a frame laid over the slot), or its I/O card.
    const showFrame = !away && !!frame && frame.kind === "html" && (blockUi(block!) === "custom" || !frame.running);
    const showCard = !!block && !away && !showFrame && blockUi(block) === "card";
    if (showCard && (!this.appCard || this.appCard.scope !== block!.id)) this.appCard = new IoCard(this.api.card, block!.id);
    else if (showCard) this.appCard!.update();
    if (!block || away) this.appStatus.textContent = "";
    else if (!frame) this.appStatus.textContent = hasUi(block) && blockUi(block) === "custom" ? "Not shown: Preview it, or Run it." : blockEntry(block) ? (showCard && !this.appCard!.empty ? "" : "No inputs or outputs yet: give it variables with io input / output (Data tab).") : "Nothing to run yet.";
    else if (!frame.running) this.appStatus.textContent = `Preview of ${block.title}: api.done, tools and tabs are off until it runs.`;
    else this.appStatus.textContent = "";
    this.appSlot.hidden = !showFrame;
    el.replaceChildren(bar, this.appStatus, errors, showCard && !this.appCard!.empty ? this.appCard!.element : "", this.appSlot);
  }

  get currentTab() {
    return this.tab;
  }
}
