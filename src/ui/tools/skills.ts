// Skill tools: read the skills active in this chat (the playground's switched-on skills, or a
// workflow block's own), run a skill's script in the tool sandbox, and create or edit skills in
// the bank. The page supplies which skills are active and how scripts run (ToolContext.skills).

import { saveSkill, updateSkill } from "../../shared/skill-store";
import { isScript, newSkill, skillScripts, type Skill, type SkillFile } from "../../shared/skills";
import type { BuiltinTool, ToolContext } from "./builtin";

type Args = Record<string, unknown>;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const FILES = {
  type: "array",
  description: "Files of the skill: scripts (.js, async function bodies with `args` and `api.callTool`) and text references",
  items: obj({ path: { type: "string", description: "Relative path, e.g. scripts/parse.js or references/notes.md" }, content: { type: "string" } }, ["path", "content"]),
};

function ctxSkills(ctx: ToolContext): NonNullable<ToolContext["skills"]> {
  if (!ctx.skills) throw new Error("Skills aren't available here");
  return ctx.skills;
}

async function activeSkill(ctx: ToolContext, name: unknown): Promise<Skill> {
  const active = await ctxSkills(ctx).active();
  const s = active.find((x) => x.name === name);
  if (!s) {
    const names = active.map((x) => x.name);
    throw new Error(`Skill "${String(name)}" isn't available in this chat${names.length ? `; available: ${names.join(", ")}` : " (no skills are on)"}`);
  }
  return s;
}

function filesArg(v: unknown, at: string): SkillFile[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${at} must be a list of { path, content }`);
  return v.map((f) => ({ path: String((f as SkillFile)?.path ?? ""), content: String((f as SkillFile)?.content ?? "") }));
}

const summary = (s: Skill) => ({ name: s.name, description: s.description, files: s.files.map((f) => f.path), scripts: skillScripts(s) });

export const SKILL_TOOLS: BuiltinTool[] = [
  {
    name: "skill_read",
    group: "skills",
    confirm: false,
    defaultEnabled: true,
    description: "Read a skill listed in the system prompt: its instructions and the list of its files, or, with file, one of its files. Read a skill before following it.",
    inputSchema: obj({ name: { type: "string", description: "Skill name" }, file: { type: "string", description: "A file of the skill to read (optional)" } }, ["name"]),
    run: async (args: Args, ctx) => {
      const s = await activeSkill(ctx, args.name);
      if (args.file !== undefined && args.file !== "") {
        const f = s.files.find((x) => x.path === args.file);
        if (!f) throw new Error(`Skill "${s.name}" has no file "${String(args.file)}"; files: ${s.files.map((x) => x.path).join(", ") || "none"}`);
        return f.content;
      }
      return { name: s.name, description: s.description, instructions: s.body, files: s.files.map((f) => f.path), scripts: skillScripts(s) };
    },
  },
  {
    name: "skill_run_script",
    group: "skills",
    confirm: true,
    defaultEnabled: true,
    description: "Run a script (.js file) of a skill listed in the system prompt, in a sandbox, with the given args. Returns what the script returns. Its instructions say when and how.",
    inputSchema: obj({ name: { type: "string", description: "Skill name" }, file: { type: "string", description: "Script path, e.g. scripts/parse.js" }, args: { type: "object", description: "Arguments the script reads as `args`" } }, ["name", "file"]),
    run: async (args: Args, ctx) => {
      const s = await activeSkill(ctx, args.name);
      const f = s.files.find((x) => x.path === args.file);
      if (!f || !isScript(f.path)) throw new Error(`Skill "${s.name}" has no script "${String(args.file)}"; scripts: ${skillScripts(s).join(", ") || "none"}`);
      const a = args.args && typeof args.args === "object" && !Array.isArray(args.args) ? (args.args as Args) : {};
      return ctxSkills(ctx).runScript(f.content, a, `${s.name}/${f.path}`);
    },
  },
  {
    name: "skill_create",
    group: "skills",
    confirm: true,
    defaultEnabled: true,
    description: "Create a skill in the skill bank: instructions the model follows for a kind of task, plus optional scripts and reference files. The user turns it on for a chat or a workflow block.",
    inputSchema: obj({
      name: { type: "string", description: "lowercase-with-dashes, max 64" },
      description: { type: "string", description: "What it does and when to use it (shown to the model in the list of skills)" },
      body: { type: "string", description: "The instructions, in Markdown" },
      files: FILES,
    }, ["name", "description", "body"]),
    run: async (args: Args) => {
      const s = newSkill({ name: String(args.name ?? ""), description: String(args.description ?? ""), body: String(args.body ?? ""), files: filesArg(args.files, "files") });
      const saved = await saveSkill(s, true);
      return { created: summary(saved), note: "In the playground it is on from the next message; in a workflow the user adds it to a block in the Skills tab." };
    },
  },
  {
    name: "skill_update",
    group: "skills",
    confirm: true,
    defaultEnabled: true,
    description: "Edit a skill in the skill bank: description, body, files to add or replace (put) and file paths to delete (remove). A skill can't be renamed.",
    inputSchema: obj({
      name: { type: "string", description: "Skill to edit" },
      description: { type: "string" },
      body: { type: "string" },
      put: FILES,
      remove: { type: "array", items: { type: "string" }, description: "File paths to delete" },
    }, ["name"]),
    run: async (args: Args) => {
      const put = filesArg(args.put, "put");
      const remove = Array.isArray(args.remove) ? args.remove.map(String) : [];
      const saved = await updateSkill(String(args.name ?? ""), (s) => {
        if (typeof args.description === "string") s.description = args.description;
        if (typeof args.body === "string") s.body = args.body;
        const drop = new Set([...remove, ...put.map((f) => f.path)]);
        s.files = [...s.files.filter((f) => !drop.has(f.path)), ...put];
        return s;
      });
      return { updated: summary(saved) };
    },
  },
];
