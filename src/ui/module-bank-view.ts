// The module bank view, shown in Settings → Tools → Modules: add libraries (presets, https URLs,
// uploaded .js files), edit their details and tools, test a tool in the sandbox, switch the code
// tool on, and choose which sites may call each module's tools. Nothing here runs outside the
// sandbox page. One view per page: moduleBankView() builds it once and keeps it live.

import { fmtTime, h } from "./dom";
import { addModuleFromFiles, addModuleFromUrls, addPreset } from "./module-bank";
import { MODULE_PRESETS } from "../shared/module-presets";
import { deleteModule, getModule, listModules, onModulesChange, updateModule } from "../shared/module-store";
import { codeToolDecl, grantLevel, moduleSize, sandboxLib, toolRunCode, validateTool, withGrant, type BankModule, type GrantLevel, type ModuleTool } from "../shared/modules";
import { Sandbox } from "../shared/sandbox";
import { getSites, updateSite, type SiteConfig } from "../shared/settings";
import { listWorkflows } from "./workflow/store";
import { formatBytes } from "./workflow/data-files";

const list = h("div", { class: "wf-list" });
const note = h("p", { class: "small", role: "status" });
const sandbox = new Sandbox();
/** Modules whose cards are expanded, by name. */
const open = new Set<string>();
/** The tool being edited per module ("" = a new tool). */
const editingTool = new Map<string, string>();

const flash = (text: string, error = false) => {
  note.textContent = text;
  note.classList.toggle("warn-text", error);
};

async function busy<T>(btn: HTMLButtonElement, label: string, run: () => Promise<T>): Promise<T | undefined> {
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try {
    return await run();
  } catch (e) {
    flash((e as Error).message, true);
    return undefined;
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

// ---- Add -----------------------------------------------------------------------------

function addForm(): HTMLElement {
  const name = h("input", { placeholder: "name (e.g. lodash)", "aria-label": "Module name" });
  const version = h("input", { placeholder: "version", "aria-label": "Version", size: 10 });
  const global = h("input", { placeholder: "global (e.g. _)", "aria-label": "Global the script defines", size: 14 });
  const description = h("input", { placeholder: "What it is for", "aria-label": "Description" });
  const usage = h("textarea", { rows: 2, placeholder: "Usage notes for the model (optional): the main calls, gotchas", "aria-label": "Usage notes" });
  const urls = h("textarea", { rows: 2, placeholder: "https://cdn.jsdelivr.net/npm/…/dist/….umd.js (one per line, in load order)", "aria-label": "Script URLs" });
  const files = h("input", { type: "file", accept: ".js,text/javascript,application/javascript", multiple: true, "aria-label": "Script files" });
  const meta = () => ({ name: name.value, version: version.value, global: global.value, description: description.value, usage: usage.value });
  const add = h("button", { type: "button", class: "primary", onclick: async () => {
    const chosen = [...(files.files ?? [])];
    const lines = urls.value.split(/\s+/).filter(Boolean);
    if (!name.value.trim()) return flash("Give the module a name", true);
    if (!chosen.length && !lines.length) return flash("Give script URLs or choose .js files", true);
    const m = await busy(add, chosen.length ? "Reading…" : "Downloading…", () => (chosen.length ? addModuleFromFiles(meta(), chosen) : addModuleFromUrls(meta(), lines)));
    if (!m) return;
    flash(`Added ${m.name} (${formatBytes(moduleSize(m))}).`);
    for (const el of [name, version, global, description, usage, urls]) el.value = "";
    files.value = "";
  } }, "Add to bank");
  return h("details", { class: "card" },
    h("summary", {}, h("strong", {}, "Add a library")),
    h("div", { class: "stack" },
      h("p", { class: "small muted" }, "Classic or UMD builds only (they define a global). ES modules (import/export) can't run in the sandbox and are refused. Downloads go straight from the CDN to this page, without cookies."),
      h("div", { class: "row" }, name, version, global),
      description, usage,
      h("label", { class: "small" }, "From URLs"), urls,
      h("label", { class: "small row" }, "…or upload", files),
      h("div", { class: "row" }, add)));
}

function presetsRow(bank: BankModule[]): HTMLElement | string {
  const have = new Set(bank.map((m) => m.name));
  const missing = MODULE_PRESETS.filter((p) => !have.has(p.name));
  if (!missing.length) return "";
  return h("div", { class: "card stack" },
    h("strong", {}, "Presets"),
    h("p", { class: "small muted" }, "Pinned builds from cdn.jsdelivr.net, with ready-made tools. Nothing downloads until you click."),
    ...missing.map((p) => {
      const btn = h("button", { type: "button", onclick: async () => {
        const m = await busy(btn, "Downloading…", () => addPreset(p.name));
        if (m) flash(`Added ${m.name} ${m.version}.`);
      } }, `Download ${p.name} ${p.version}`);
      return h("div", { class: "row" }, btn, h("span", { class: "small muted" }, `${p.description}${p.tools.length ? ` Tools: ${p.tools.map((t) => t.name).join(", ")}.` : ""}`));
    }));
}

// ---- One module ----------------------------------------------------------------------

function siteAccess(m: BankModule, sites: SiteConfig[]): HTMLElement {
  const hasTools = m.tools.length > 0 || !!m.codeTool;
  if (!hasTools) return h("p", { class: "small muted" }, "No tools, so web sites have nothing to call. Workflows can still use the library.");
  if (!sites.length) return h("p", { class: "small muted" }, "No sites are enabled yet (options → Sites).");
  const levelSel = (site: SiteConfig) => {
    const sel = h("select", { "aria-label": `Access for ${site.origin}`, onchange: async () => {
      const level = sel.value as GrantLevel;
      await updateSite(site.origin, (s) => {
        const modules = withGrant(s.modules, m.name, level);
        const next = { ...s };
        if (modules) next.modules = modules;
        else delete next.modules;
        return next;
      });
      flash(level === "off" ? `${site.origin} can no longer call ${m.name}'s tools.` : `${site.origin} may call ${m.name}'s ${level === "code" ? "tools and code tool" : "tools"}.`);
    } },
      h("option", { value: "off" }, "Off"),
      h("option", { value: "tools" }, "Tools"),
      ...(m.codeTool ? [h("option", { value: "code" }, "Tools + code tool")] : []));
    sel.value = grantLevel(site.modules, m.name);
    if (sel.value === "code" && !m.codeTool) sel.value = "tools";
    return h("div", { class: "row" }, h("code", { class: "small" }, site.origin), sel);
  };
  return h("div", { class: "stack" },
    h("p", { class: "small muted" }, "Which sites may call these tools through localLLM.moduleTools(). They run here, in the extension's sandbox; sites get only the results. The code tool lets the site's model run its own code against the library (still sandboxed, but it uses your CPU and GPU)."),
    ...sites.map(levelSel));
}

function toolEditor(m: BankModule, tool: ModuleTool | null): HTMLElement {
  const name = h("input", { value: tool?.name ?? "", placeholder: "tool_name", "aria-label": "Tool name" });
  const description = h("textarea", { rows: 2, "aria-label": "Tool description", placeholder: "What it does and returns (the model reads this)" }, tool?.description ?? "");
  const params = h("textarea", { rows: 5, class: "pg-code", "aria-label": "Parameters (JSON Schema)" }, JSON.stringify(tool?.parameters ?? { type: "object", properties: {}, required: [] }, null, 2));
  const code = h("textarea", { rows: 10, class: "pg-code", "aria-label": "Tool code", placeholder: "Async function body: args, lib, fromBase64, toBase64. return JSON, a canvas or a Blob." }, tool?.code ?? "");
  const testArgs = h("textarea", { rows: 2, class: "pg-code", "aria-label": "Test arguments (JSON)" }, "{}");
  const out = h("pre", { class: "wf-output small" });
  const read = (): ModuleTool => {
    let parameters: Record<string, unknown>;
    try {
      parameters = JSON.parse(params.value) as Record<string, unknown>;
    } catch {
      throw new Error("Parameters must be JSON");
    }
    const t = { name: name.value.trim(), description: description.value.trim(), parameters, code: code.value };
    const err = validateTool(t);
    if (err) throw new Error(err);
    return t;
  };
  const save = h("button", { type: "button", class: "primary", onclick: async () => {
    const ok = await busy(save, "Saving…", async () => {
      const t = read();
      await updateModule(m.name, (x) => ({ ...x, tools: [...x.tools.filter((y) => y.name !== tool?.name && y.name !== t.name), t] }));
      return true;
    });
    if (ok) {
      editingTool.delete(m.name);
      flash("Tool saved.");
      void render();
    }
  } }, "Save tool");
  const test = h("button", { type: "button", onclick: async () => {
    await busy(test, "Running…", async () => {
      const t = read();
      const args = JSON.parse(testArgs.value || "{}") as Record<string, unknown>;
      const full = await getModule(m.name);
      if (!full) throw new Error("The module is gone");
      const started = performance.now();
      const value = await sandbox.run(toolRunCode(full, t, args), args, { name: t.name, libs: [sandboxLib(full)], handle: async (method) => {
        throw new Error(`api.${method} is not available to module tools`);
      } });
      const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
      out.textContent = `${(performance.now() - started).toFixed(0)} ms\n${text.length > 20000 ? `${text.slice(0, 20000)}…` : text}`;
    }).catch(() => {});
  } }, "Test");
  return h("div", { class: "card stack mod-edit" },
    h("strong", {}, tool ? `Edit ${tool.name}` : "New tool"),
    name, description, h("label", { class: "small" }, "Parameters (JSON Schema)"), params, h("label", { class: "small" }, "Code"), code,
    h("div", { class: "row" }, save, h("button", { type: "button", onclick: () => {
      editingTool.delete(m.name);
      void render();
    } }, "Cancel")),
    h("label", { class: "small" }, "Test arguments (JSON)"), testArgs, h("div", { class: "row" }, test), out);
}

function details(m: BankModule): HTMLElement {
  const version = h("input", { value: m.version, "aria-label": "Version", size: 10 });
  const global = h("input", { value: m.global ?? "", "aria-label": "Global", size: 14 });
  const description = h("input", { value: m.description, "aria-label": "Description" });
  const usage = h("textarea", { rows: 3, "aria-label": "Usage notes" }, m.usage);
  const save = h("button", { type: "button", onclick: async () => {
    const ok = await busy(save, "Saving…", () => updateModule(m.name, (x) => {
      const next: BankModule = { ...x, version: version.value.trim(), description: description.value.trim(), usage: usage.value.trim() };
      if (global.value.trim()) next.global = global.value.trim();
      else delete next.global;
      return next;
    }));
    if (ok) flash("Saved.");
  } }, "Save details");
  return h("div", { class: "stack mod-edit" },
    h("div", { class: "row" }, h("label", { class: "small" }, "Version ", version), h("label", { class: "small" }, "Global ", global)),
    h("label", { class: "small" }, "Description"), description,
    h("label", { class: "small" }, "Usage notes (shown to models)"), usage,
    h("div", { class: "row" }, save));
}

function card(m: BankModule, sites: SiteConfig[], usedBy: string[]): HTMLElement {
  const expanded = open.has(m.name);
  const toggle = h("button", { type: "button", onclick: () => {
    if (expanded) open.delete(m.name);
    else open.add(m.name);
    void render();
  } }, expanded ? "Close" : "Open");
  const remove = h("button", { type: "button", class: "danger", onclick: async () => {
    // Two clicks, no modal dialog.
    if (remove.dataset.armed !== "1") {
      remove.dataset.armed = "1";
      const users = [...usedBy, ...sites.filter((s) => grantLevel(s.modules, m.name) !== "off").map((s) => s.origin)];
      remove.textContent = users.length ? `Used by ${users.length}: click again to remove` : "Click again to remove";
      remove.title = users.join("\n");
      setTimeout(() => {
        remove.dataset.armed = "";
        remove.textContent = "Remove";
      }, 4000);
      return;
    }
    await deleteModule(m.name);
    // Sites lose their grant with the module.
    for (const s of sites) if (grantLevel(s.modules, m.name) !== "off") await updateSite(s.origin, (x) => ({ ...x, modules: withGrant(x.modules, m.name, "off") }));
    flash(`Removed ${m.name}.`);
  } }, "Remove");
  const grantedSites = sites.filter((s) => grantLevel(s.modules, m.name) !== "off").length;
  const summary = h("p", { class: "small muted" },
    `${m.version ? `${m.version} · ` : ""}${formatBytes(moduleSize(m))} · ${m.files.length} file${m.files.length === 1 ? "" : "s"} · ${m.source}${m.global ? ` · global ${m.global}` : ""} · ${m.tools.length} tool${m.tools.length === 1 ? "" : "s"}${m.codeTool ? " + code tool" : ""} · ${usedBy.length} workflow${usedBy.length === 1 ? "" : "s"} · ${grantedSites} site${grantedSites === 1 ? "" : "s"}`);
  const head = h("div", { class: "row" }, h("h2", {}, m.name), h("span", { class: "pg-spacer" }), toggle, remove);
  if (!expanded) return h("article", { class: "card wf-card" }, head, m.description ? h("p", { class: "small" }, m.description) : "", summary);

  const editing = editingTool.get(m.name);
  const tools = h("div", { class: "stack" },
    h("strong", {}, "Tools"),
    ...m.tools.map((t) => h("div", { class: "row" },
      h("code", {}, t.name), h("span", { class: "small muted" }, t.description.slice(0, 140)), h("span", { class: "pg-spacer" }),
      h("button", { type: "button", class: "small", onclick: () => {
        editingTool.set(m.name, t.name);
        void render();
      } }, "Edit"),
      h("button", { type: "button", class: "small danger", onclick: async () => {
        await updateModule(m.name, (x) => ({ ...x, tools: x.tools.filter((y) => y.name !== t.name) })).catch((e: Error) => flash(e.message, true));
      } }, "Delete"))),
    editing !== undefined ? toolEditor(m, m.tools.find((t) => t.name === editing) ?? null) : h("div", { class: "row" }, h("button", { type: "button", onclick: () => {
      editingTool.set(m.name, "");
      void render();
    } }, "Add tool")),
    h("label", { class: "row small" },
      h("input", { type: "checkbox", checked: !!m.codeTool, onchange: async (e: Event) => {
        const on = (e.target as HTMLInputElement).checked;
        await updateModule(m.name, (x) => ({ ...x, codeTool: on || undefined })).catch((err: Error) => flash(err.message, true));
      } }),
      `Code tool ${codeToolDecl(m).name}: models write code that runs against the library (workflows; and sites you give "Tools + code tool")`),
  );
  return h("article", { class: "card wf-card stack" },
    head, summary,
    h("details", {}, h("summary", { class: "small" }, "Details"), details(m)),
    h("details", {}, h("summary", { class: "small" }, "Files"), h("ul", { class: "small" }, ...m.files.map((f) => h("li", {}, `${f.name} · ${formatBytes(f.size)} · sha256 ${f.sha256.slice(0, 16)}…${f.url ? ` · ${f.url}` : ""}`))), h("p", { class: "small muted" }, `Added ${fmtTime(m.addedAt)}, updated ${fmtTime(m.updatedAt)}`)),
    tools,
    h("details", { open: true }, h("summary", { class: "small" }, "Web sites"), siteAccess(m, sites)));
}

// ---- Page ----------------------------------------------------------------------------

let rendering: Promise<void> | null = null;

/** Redraw. Background refreshes (`force` false) skip it while the user types in a tool editor or a details form. */
async function render(force = true) {
  if (!force && document.activeElement?.closest(".mod-edit")) return;
  const [bank, sitesById, workflows] = await Promise.all([listModules(), getSites(), listWorkflows().catch(() => [])]);
  const sites = Object.values(sitesById).sort((a, b) => a.origin.localeCompare(b.origin));
  const usedBy = (name: string) => workflows.filter((w) => w.modules?.some((r) => r.name === name)).map((w) => w.name);
  presets.replaceChildren(presetsRow(bank));
  list.replaceChildren(...(bank.length ? bank.map((m) => card(m, sites, usedBy(m.name))) : [h("p", { class: "muted" }, "The module bank is empty. Download a preset or add a library.")]));
}

const presets = h("div", {});

let again = false;
const refresh = () => {
  if (rendering) {
    again = true;
    return;
  }
  rendering = render(false).catch((e) => flash(String(e), true)).finally(() => {
    rendering = null;
    if (again) {
      again = false;
      refresh();
    }
  });
};
let view: HTMLElement | null = null;

/** The module bank, built on first use; it refreshes itself when the bank or site grants change. */
export function moduleBankView(): HTMLElement {
  if (view) return view;
  view = h("div", { class: "stack module-bank" },
    h("p", { class: "muted small" },
      "A bank of JavaScript libraries (three.js, PDF.js, Chart.js…) you import into the extension. They do nothing until used: a workflow activates the ones it needs (its apps and scripts get the library, its chat the tools), and websites you allow can call a module's tools through localLLM.moduleTools(). All of it runs in the extension's sandbox page, with no access to your tabs, keys or settings."),
    note,
    presets,
    addForm(),
    list);
  onModulesChange(refresh);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && "sites" in changes) refresh();
  });
  refresh();
  return view;
}
