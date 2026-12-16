// The canvas side panel's Skills tab: which skill-bank skills a block uses. A block starts with
// none; the user ticks them here (the chat can't). A block's skills are listed in its chat's
// system prompt (read with skill_read) and given in full to its api.llm() calls. Exports carry the
// names only; a name missing from the bank is flagged.

import { listSkills } from "../../shared/skill-store";
import { skillScripts, type Skill } from "../../shared/skills";
import { h } from "../dom";
import { inPanel, showPanelView } from "../embed";
import { blockSkills, GLOBAL, setBlockSkill, type Scope, type Workflow } from "./model";

export interface SkillsTabApi {
  wf(): Workflow;
  scope(): Scope;
  select(scope: Scope): void;
  commit(): void;
  /** A block's skills changed (its chat's prompt and tools). */
  changed(): void;
}

export class SkillsTab {
  readonly element = h("div", { class: "wf-section stack wf-skills" });

  constructor(private api: SkillsTabApi) {}

  async render() {
    const wf = this.api.wf();
    const scope = this.api.scope();
    const bank = await listSkills().catch(() => [] as Skill[]);
    const have = new Set(bank.map((s) => s.name));
    const manage = h("button", { type: "button", class: "pg-link small", onclick: () => (inPanel() ? showPanelView("skills") : void window.open("skills.html", "_blank")) }, "Edit skills ↗");

    if (scope === GLOBAL) {
      const used = wf.blocks.filter((b) => blockSkills(b).length);
      this.element.replaceChildren(
        h("p", { class: "small muted" }, "Skills belong to blocks. Select a block to choose its skills: none are on until you add them. A block's chat lists them to the model, and its api.llm() calls get them as instructions."),
        h("div", { class: "row" }, manage),
        used.length
          ? h("div", { class: "stack" }, ...used.map((b) => h("div", { class: "row" },
            h("button", { type: "button", class: "pg-link", onclick: () => this.api.select(b.id) }, b.title),
            h("span", { class: "small muted" }, blockSkills(b).map((n) => (have.has(n) ? n : `${n} (missing)`)).join(", ")))))
          : h("p", { class: "small muted" }, "No block uses a skill yet."));
      return;
    }

    const block = wf.blocks.find((b) => b.id === scope);
    if (!block) return this.element.replaceChildren();
    const mine = blockSkills(block);
    const missing = mine.filter((n) => !have.has(n));
    const row = (s: Skill) => {
      const scripts = skillScripts(s).length;
      return h("div", { class: "card stack wf-module" },
        h("label", { class: "row" },
          h("input", { type: "checkbox", checked: mine.includes(s.name), "aria-label": `Use skill ${s.name} in this block`, onchange: (e: Event) => this.toggle(block.id, s.name, (e.target as HTMLInputElement).checked) }),
          h("strong", {}, s.name),
          scripts ? h("span", { class: "small muted" }, `${scripts} script${scripts === 1 ? "" : "s"}`) : ""),
        h("p", { class: "small" }, s.description));
    };
    this.element.replaceChildren(
      h("p", { class: "small muted" }, `Skills of “${block.title}”: its chat lists them to the model (skill_read, skill_run_script), and its api.llm() calls get their instructions. ${mine.length ? `${mine.length} on.` : "None on."}`),
      h("div", { class: "row" }, manage),
      missing.length
        ? h("div", { class: "card stack" },
          h("strong", { class: "warn-text" }, "Used by this block but not in your skill bank"),
          ...missing.map((n) => h("div", { class: "row" }, h("code", {}, n), h("span", { class: "pg-spacer" }),
            h("button", { type: "button", class: "pg-link small", onclick: () => this.toggle(block.id, n, false) }, "Remove"))))
        : "",
      bank.length ? h("div", { class: "stack" }, ...bank.map(row)) : h("p", { class: "muted small" }, "The skill bank is empty: add skills in the Skills view."),
    );
  }

  private toggle(blockId: string, name: string, on: boolean) {
    const block = this.api.wf().blocks.find((b) => b.id === blockId);
    if (!block) return;
    setBlockSkill(block, name, on);
    this.api.commit();
    this.api.changed();
    void this.render();
  }
}
