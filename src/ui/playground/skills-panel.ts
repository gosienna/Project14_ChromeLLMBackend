// The playground's Skills panel: every skill in the bank, each switched on by default. A skill
// that's on is listed in the system prompt and readable through skill_read; the switch is stored on
// the skill (`playground`), so it holds across chats. Editing happens in the Skills view.

import { listSkills, saveSkill } from "../../shared/skill-store";
import type { Skill } from "../../shared/skills";
import { h } from "../dom";
import { inPanel, showPanelView } from "../embed";

export class SkillsPanel {
  readonly summary = h("summary", {}, "Skills");
  readonly element = h("div", { class: "pg-skills stack" });
  readonly box = h("details", { class: "pg-skills-box" }, this.summary, this.element);

  constructor() {
    void this.render();
  }

  async render() {
    const skills = await listSkills().catch(() => [] as Skill[]);
    const on = skills.filter((s) => s.playground).length;
    this.summary.textContent = skills.length ? `Skills · ${on}/${skills.length} on` : "Skills";
    const setAll = async (value: boolean) => {
      for (const s of skills) if (s.playground !== value) await saveSkill({ ...s, playground: value });
    };
    const edit = () => (inPanel() ? showPanelView("skills") : void window.open("skills.html", "_blank"));
    this.element.replaceChildren(
      h("div", { class: "row" },
        h("strong", {}, `Skills · ${on} on`),
        h("span", { class: "pg-spacer" }),
        skills.length ? h("button", { type: "button", class: "pg-link small", onclick: () => void setAll(true) }, "All on") : "",
        skills.length ? h("button", { type: "button", class: "pg-link small", onclick: () => void setAll(false) }, "All off") : "",
        h("button", { type: "button", onclick: edit }, "Edit skills")),
      h("p", { class: "small muted" }, "Skills that are on are listed to the model, which reads one with skill_read when a task matches it. Switch off the ones this chat doesn't need: the list costs context."),
      skills.length
        ? h("ul", { class: "pg-tool-list" }, ...skills.map((s) => {
          const box = h("input", { type: "checkbox", checked: s.playground, "aria-label": `Use skill ${s.name}`, onchange: () => void saveSkill({ ...s, playground: box.checked }) });
          const scripts = s.files.filter((f) => /\.js$/i.test(f.path)).length;
          return h("li", { class: "pg-tool" },
            h("label", { class: "row" }, box, h("code", {}, s.name), scripts ? h("span", { class: "small muted" }, `${scripts} script${scripts === 1 ? "" : "s"}`) : ""),
            h("p", { class: "small muted pg-tool-desc" }, s.description));
        }))
        : h("p", { class: "small muted" }, "No skills yet. Add them in the Skills view, or ask the model to write one."),
    );
  }
}
