// The canvas side panel's Modules tab: which module-bank libraries this workflow uses. Active
// modules are preloaded in the workflow's apps, block scripts get api.module(name), and their tools
// go to the chat and api.tool(). Presets can be downloaded from here; the full bank (uploads, tool
// editing, site access) is in Settings → Tools → Modules.

import { h } from "../dom";
import { addModuleFromUrls, addPreset } from "../module-bank";
import { MODULE_PRESETS } from "../../shared/module-presets";
import { listModules } from "../../shared/module-store";
import { moduleRef, moduleSize, moduleToolDecls, type BankModule } from "../../shared/modules";
import { formatBytes } from "./data-files";
import { activeModules, setModuleActive, type Workflow } from "./model";

export interface ModulesTabApi {
  wf(): Workflow;
  commit(): void;
  /** Active modules changed (chat tools). */
  changed(): void;
  flash(text: string, error?: boolean): void;
}

export class ModulesTab {
  readonly element = h("div", { class: "wf-section stack wf-modules" });
  private busy = new Set<string>();

  constructor(private api: ModulesTabApi) {}

  async render() {
    const wf = this.api.wf();
    const bank = await listModules().catch(() => [] as BankModule[]);
    const active = activeModules(wf);
    const have = new Set(bank.map((m) => m.name));
    const missing = (wf.modules ?? []).filter((r) => !have.has(r.name));
    const presets = MODULE_PRESETS.filter((p) => !have.has(p.name));

    const row = (m: BankModule) => {
      const on = active.includes(m.name);
      const tools = moduleToolDecls(m, { code: true }).map((t) => t.name);
      return h("div", { class: "card stack wf-module" },
        h("label", { class: "row" },
          h("input", { type: "checkbox", checked: on, onchange: (e: Event) => this.toggle(m, (e.target as HTMLInputElement).checked) }),
          h("strong", {}, m.name), h("span", { class: "small muted" }, `${m.version ? `${m.version} · ` : ""}${formatBytes(moduleSize(m))}${m.global ? ` · global ${m.global}` : ""}`)),
        m.description ? h("p", { class: "small" }, m.description) : "",
        tools.length ? h("p", { class: "small muted" }, `Tools: ${tools.join(", ")}`) : "");
    };

    this.element.replaceChildren(
      h("p", { class: "small muted" },
        "Libraries from the extension's module bank. A module you tick here is preloaded in this workflow's apps as a global, block scripts load it with api.module(name), and its tools are offered to the chat and to api.tool(). The code stays in the bank; exports carry only the name and download URL."),
      h("div", { class: "row" }, h("a", { href: "options.html#modules", target: "_blank", class: "small" }, "Manage modules in Settings → Tools ↗")),
      missing.length
        ? h("div", { class: "card stack" },
          h("strong", { class: "warn-text" }, "Used by this workflow but not in your bank"),
          ...missing.map((r) => h("div", { class: "row" },
            h("span", {}, `${r.name}${r.version ? ` ${r.version}` : ""}`),
            h("span", { class: "small muted" }, r.urls?.join(", ") ?? "uploaded: add it in Settings → Tools → Modules"),
            r.urls?.length ? h("button", { type: "button", class: "small", disabled: this.busy.has(r.name), onclick: () => this.download(r.name, () => addModuleFromUrls({ name: r.name, version: r.version }, r.urls!)) }, this.busy.has(r.name) ? "Downloading…" : "Download") : "")))
        : "",
      bank.length ? h("div", { class: "stack" }, ...bank.map(row)) : h("p", { class: "muted small" }, "The module bank is empty."),
      presets.length
        ? h("div", { class: "stack" },
          h("strong", { class: "small" }, "Add a preset"),
          ...presets.map((p) => h("div", { class: "row" },
            h("button", { type: "button", class: "small", disabled: this.busy.has(p.name), onclick: () => this.download(p.name, () => addPreset(p.name)) }, this.busy.has(p.name) ? "Downloading…" : `Download ${p.name}`),
            h("span", { class: "small muted" }, p.description))))
        : "",
    );
  }

  private toggle(m: BankModule, on: boolean) {
    setModuleActive(this.api.wf(), moduleRef(m), on);
    this.api.commit();
    this.api.changed();
    void this.render();
  }

  /** Download into the bank, then activate here. */
  private async download(name: string, run: () => Promise<BankModule>) {
    this.busy.add(name);
    void this.render();
    try {
      const m = await run();
      setModuleActive(this.api.wf(), moduleRef(m), true);
      this.api.commit();
      this.api.changed();
      this.api.flash(`Added ${m.name} to the module bank and activated it here.`);
    } catch (e) {
      this.api.flash((e as Error).message, true);
    } finally {
      this.busy.delete(name);
      void this.render();
    }
  }
}
