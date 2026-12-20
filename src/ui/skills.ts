// The Skills view (side panel tab, or a tab of its own): the skill bank. List, create, edit
// (description, Markdown body with a preview, files: `.js` scripts and text references), import a
// SKILL.md, a skill folder or a .skill.json, export, delete. Skills are used by the playground
// (switched on there by default) and by workflow blocks that the user adds them to.

import { deleteSkill, getSkill, listSkills, onSkillsChange, saveSkill } from "../shared/skill-store";
import { exportSkill, importSkillJson, isScript, newSkill, serializeSkillMd, skillFromFolder, skillFromMd, skillSize, validPath, type Skill, type SkillFile } from "../shared/skills";
import { h } from "./dom";
import "./embed";
import { modeTabs, workflowsTabs } from "./modes";
import { renderMarkdown } from "./markdown";
import { listWorkflows } from "./workflow/store";

const app = document.getElementById("app")!;
const list = h("div", { class: "wf-list" });
const note = h("p", { class: "small", role: "status" });
/** The skill being edited: its name, "" for a new one, null for none. */
let editing: string | null = null;

const flash = (text: string, error = false) => {
  note.textContent = text;
  note.classList.toggle("warn-text", error);
};

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Store an imported skill; a name already taken gets a numbered suffix. */
async function addImported(s: Skill, skipped: string[] = []) {
  const taken = new Set((await listSkills()).map((x) => x.name));
  let name = s.name;
  for (let i = 2; taken.has(name); i++) name = `${s.name.slice(0, 60)}-${i}`;
  if (!s.description.trim()) s.description = `Imported skill ${name}`;
  const saved = await saveSkill({ ...s, name }, true);
  const scripts = saved.files.filter((f) => isScript(f.path)).length;
  flash(`Imported "${saved.name}"${scripts ? ` with ${scripts} script${scripts === 1 ? "" : "s"} (they run only in a sandbox, and ask before each run)` : ""}.${skipped.length ? ` Skipped binary or invalid files: ${skipped.join(", ")}.` : ""}`);
}

const fileInput = h("input", { type: "file", accept: ".md,.json,text/markdown,application/json", hidden: true, onchange: async () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    if (/\.json$/i.test(file.name)) await addImported(importSkillJson(JSON.parse(text)));
    else await addImported(skillFromMd(text, file.name.replace(/\.md$/i, "")));
  } catch (e) {
    flash(`Import failed: ${(e as Error).message}`, true);
  }
} });

const folderInput = h("input", { type: "file", hidden: true, onchange: async () => {
  const files = [...(folderInput.files ?? [])];
  folderInput.value = "";
  if (!files.length) return;
  try {
    const read = await Promise.all(files.filter((f) => f.size <= 262_144).map(async (f) => ({ path: f.webkitRelativePath || f.name, content: await f.text() })));
    const big = files.filter((f) => f.size > 262_144).map((f) => f.webkitRelativePath || f.name);
    const { skill, skipped } = skillFromFolder(read);
    await addImported(skill, [...skipped, ...big]);
  } catch (e) {
    flash(`Import failed: ${(e as Error).message}`, true);
  }
} });
folderInput.setAttribute("webkitdirectory", "");

/** Workflows (and their blocks) that use a skill. */
async function usersOf(name: string): Promise<string[]> {
  const all = await listWorkflows().catch(() => []);
  return all.flatMap((wf) => wf.blocks.filter((b) => b.skills?.includes(name)).map((b) => `${wf.name} → ${b.title}`));
}

function card(s: Skill) {
  const scripts = s.files.filter((f) => isScript(f.path)).length;
  const refs = s.files.length - scripts;
  const confirmBox = h("div", { class: "row small", hidden: true });
  const del = async () => {
    const users = await usersOf(s.name);
    confirmBox.hidden = false;
    confirmBox.replaceChildren(
      h("span", { class: "warn-text" }, users.length ? `Used by ${users.join(", ")}. Delete anyway?` : `Delete “${s.name}”?`),
      h("button", { type: "button", class: "danger", onclick: async () => {
        await deleteSkill(s.name);
        flash(`Deleted "${s.name}".`);
      } }, "Delete"),
      h("button", { type: "button", onclick: () => (confirmBox.hidden = true) }, "Cancel"));
  };
  return h("article", { class: "card wf-card stack", "data-skill": s.name },
    h("div", { class: "row" },
      h("h2", {}, s.name),
      h("span", { class: "pg-spacer" }),
      h("label", { class: "small", title: "Offered in the playground (switch it there too)" },
        h("input", { type: "checkbox", checked: s.playground, onchange: (e: Event) => void saveSkill({ ...s, playground: (e.target as HTMLInputElement).checked }) }), " Playground")),
    h("p", { class: "small" }, s.description),
    h("p", { class: "small muted" }, [
      scripts ? `${scripts} script${scripts === 1 ? "" : "s"}` : "",
      refs ? `${refs} file${refs === 1 ? "" : "s"}` : "",
      `${Math.ceil(skillSize(s) / 1024)} KB`,
    ].filter(Boolean).join(" · ")),
    h("div", { class: "row" },
      h("button", { type: "button", class: "primary", onclick: () => {
        editing = s.name;
        void render();
      } }, "Edit"),
      h("button", { type: "button", onclick: () => download(`${s.name}.skill.json`, JSON.stringify(exportSkill(s), null, 2), "application/json") }, "Export"),
      h("button", { type: "button", title: "The instructions only, without files", onclick: () => download(`${s.name}.SKILL.md`, serializeSkillMd(s), "text/markdown") }, "SKILL.md"),
      h("button", { type: "button", class: "danger", onclick: () => void del() }, "Delete")),
    confirmBox);
}

/** The editor for `s`, or for a new skill when null. */
function editor(s: Skill | null): HTMLElement {
  const isNew = !s;
  const draft: Skill = s ? structuredClone(s) : newSkill({ name: "", body: "# Instructions\n\nDescribe, step by step, how to do the task.\n" });
  const error = h("p", { class: "small warn-text", role: "alert" });
  const name = h("input", { value: draft.name, placeholder: "my-skill", disabled: !isNew, "aria-label": "Skill name" });
  const description = h("textarea", { rows: 3, "aria-label": "Description", placeholder: "What the skill does and when to use it: the model sees this in its list of skills" });
  description.value = draft.description;
  const body = h("textarea", { rows: 14, class: "pg-code", spellcheck: false, "aria-label": "Instructions (Markdown)" });
  body.value = draft.body;
  const preview = h("div", { class: "card md skill-preview", hidden: true });
  const previewBtn = h("button", { type: "button", class: "pg-link small", onclick: () => {
    preview.hidden = !preview.hidden;
    body.hidden = !preview.hidden;
    if (!preview.hidden) preview.innerHTML = renderMarkdown(body.value);
    previewBtn.textContent = preview.hidden ? "Preview" : "Edit";
  } }, "Preview");

  const files = h("div", { class: "stack" });
  const renderFiles = () => {
    files.replaceChildren(
      ...draft.files.map((f: SkillFile, i) => {
        const content = h("textarea", { rows: 8, class: "pg-code", spellcheck: false, "aria-label": `Content of ${f.path}`, oninput: () => (f.content = content.value) });
        content.value = f.content;
        const path = h("input", { value: f.path, "aria-label": "File path", oninput: () => {
          f.path = path.value.trim();
          kind.textContent = isScript(f.path) ? "script · runs in a sandbox (skill_run_script), asks first" : "text file the model can read";
        } });
        const kind = h("span", { class: "small muted" }, isScript(f.path) ? "script · runs in a sandbox (skill_run_script), asks first" : "text file the model can read");
        return h("details", { class: "card stack skill-file", open: !f.content },
          h("summary", {}, h("code", {}, f.path || "(new file)"), " ", kind),
          h("div", { class: "row" }, h("label", { class: "small" }, "Path ", path), h("span", { class: "pg-spacer" }),
            h("button", { type: "button", class: "pg-link small", onclick: () => {
              draft.files.splice(i, 1);
              renderFiles();
            } }, "Remove")),
          content);
      }),
      h("div", { class: "row" },
        h("button", { type: "button", class: "small", onclick: () => {
          draft.files.push({ path: `scripts/script${draft.files.length + 1}.js`, content: "// args: the arguments the model passed. api.callTool(name, args) runs another enabled tool.\nreturn { echo: args };" });
          renderFiles();
        } }, "Add script"),
        h("button", { type: "button", class: "small", onclick: () => {
          draft.files.push({ path: `references/notes${draft.files.length + 1}.md`, content: "" });
          renderFiles();
        } }, "Add text file")));
  };
  renderFiles();

  const save = async () => {
    const bad = draft.files.find((f) => !validPath(f.path));
    if (bad) {
      error.textContent = `Invalid file path "${bad.path}"`;
      return;
    }
    const next: Skill = { ...draft, name: isNew ? name.value.trim() : draft.name, description: description.value.trim(), body: body.value };
    try {
      await saveSkill(next, isNew);
      editing = null;
      flash(`Saved "${next.name}". Chats use it from their next message.`);
      await render();
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };

  return h("section", { class: "card stack skill-editor" },
    h("h2", {}, isNew ? "New skill" : `Edit ${draft.name}`),
    h("label", { class: "small stack" }, "Name (lowercase letters, digits and -; can't be changed later)", name),
    h("label", { class: "small stack" }, "Description", description),
    h("div", { class: "row" }, h("span", { class: "small" }, "Instructions (SKILL.md body, Markdown)"), h("span", { class: "pg-spacer" }), previewBtn),
    body,
    preview,
    h("strong", { class: "small" }, "Files"),
    h("p", { class: "small muted" }, "Scripts (.js) are the body of an async function with `args` and `api.callTool(name, args)`; they run only in the extension's sandbox page, without extension or page access. Other files are text the model reads with skill_read."),
    files,
    error,
    h("div", { class: "row" },
      h("button", { type: "button", class: "primary", onclick: () => void save() }, isNew ? "Create" : "Save"),
      h("button", { type: "button", onclick: () => {
        editing = null;
        void render();
      } }, "Cancel")));
}

async function render() {
  const all = await listSkills();
  const current = editing === "" ? null : editing ? (await getSkill(editing)) ?? null : null;
  if (editing && !current) editing = null;
  list.replaceChildren(
    ...(editing !== null ? [editor(current)] : []),
    ...(all.length ? all.filter((s) => s.name !== editing).map(card) : editing === null ? [h("p", { class: "muted" }, "No skills yet. Create one, import a SKILL.md or a skill folder, or ask the model in the playground to write one.")] : []),
  );
}

app.append(
  h("header", { class: "stack" },
    h("div", { class: "row" }, modeTabs("workflows"), h("span", { class: "pg-spacer" }), h("a", { href: "options.html", class: "small panel-hide" }, "Settings")),
    h("h1", {}, "Build"),
    workflowsTabs("skills"),
    h("p", { class: "muted small" },
      "A skill is a set of instructions for a kind of task, with optional scripts and reference files. The chat (Advanced → Skills) lists every skill that's on to the model, which reads one when a task matches it. In an app, a block uses only the skills you add in its Skills tab, in its chat and its api.llm() calls."),
    h("div", { class: "row" },
      h("button", { type: "button", class: "primary", onclick: () => {
        editing = "";
        void render();
      } }, "New skill"),
      h("button", { type: "button", onclick: () => fileInput.click() }, "Import SKILL.md or .skill.json…"),
      h("button", { type: "button", onclick: () => folderInput.click() }, "Import folder…"),
      fileInput, folderInput),
    note),
  list,
);

// Don't rebuild the list under an open editor.
onSkillsChange(() => editing === null && void render());
render().catch((e) => flash(String(e), true));
