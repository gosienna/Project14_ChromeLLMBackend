// Skills: reusable instructions for the LLM, in the style of Agent Skills. A skill is a name, a
// description, a Markdown body (its SKILL.md without the frontmatter) and bundled files: `.js`
// files are scripts (run only in the tool sandbox page, ui/tool-sandbox.html, through the
// skill_run_script tool), anything else is a text resource the model can read. Pure: types,
// validation, SKILL.md parsing, folder import and the text the model gets. Stored by skill-store.ts.

export interface SkillFile {
  /** Relative path inside the skill, e.g. `scripts/extract.js` or `references/api.md`. */
  path: string;
  content: string;
}

export interface Skill {
  name: string;
  description: string;
  /** The instructions: SKILL.md's Markdown after the frontmatter. */
  body: string;
  files: SkillFile[];
  /** Offered in the playground (on by default; the playground's Skills panel switches it). */
  playground: boolean;
  updatedAt: number;
}

export const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const SKILL_LIMITS = { description: 1024, body: 65_536, files: 50, total: 262_144, skills: 200, path: 200, perBlock: 20 };

export const isScript = (path: string): boolean => /\.js$/i.test(path);
export const skillScripts = (s: Skill): string[] => s.files.filter((f) => isScript(f.path)).map((f) => f.path);

/** A relative path with no `..`, no leading `/`, no backslashes. */
export function validPath(path: string): boolean {
  if (!path || path.length > SKILL_LIMITS.path || path.startsWith("/") || path.includes("\\")) return false;
  const parts = path.split("/");
  return parts.every((p) => p && p !== "." && p !== "..") && path.toUpperCase() !== "SKILL.MD";
}

export const skillSize = (s: Pick<Skill, "body" | "files" | "description">): number =>
  s.description.length + s.body.length + s.files.reduce((n, f) => n + f.path.length + f.content.length, 0);

/** A reason `s` is invalid, or null. `others`: the rest of the bank, for the name and count checks (new skills). */
export function validateSkill(s: Partial<Skill>, others?: Skill[]): string | null {
  if (typeof s.name !== "string" || !SKILL_NAME.test(s.name)) return "Name must be lowercase letters, digits and -, at most 64, not starting or ending with -";
  if (typeof s.description !== "string" || !s.description.trim()) return "A skill needs a description: it is how the model decides to use it";
  if (s.description.length > SKILL_LIMITS.description) return `Description is too long (max ${SKILL_LIMITS.description} characters)`;
  if (typeof s.body !== "string") return "Body must be text";
  if (s.body.length > SKILL_LIMITS.body) return "Body is too long (max 64 KB)";
  if (!Array.isArray(s.files)) return "files must be a list";
  if (s.files.length > SKILL_LIMITS.files) return `Too many files (max ${SKILL_LIMITS.files})`;
  const seen = new Set<string>();
  for (const f of s.files) {
    if (!f || typeof f.path !== "string" || typeof f.content !== "string") return "Each file needs a path and text content";
    if (!validPath(f.path)) return `Invalid file path "${f.path}" (relative, no "..", not SKILL.md)`;
    if (seen.has(f.path)) return `Duplicate file "${f.path}"`;
    seen.add(f.path);
  }
  if (skillSize(s as Skill) > SKILL_LIMITS.total) return "The skill is too large (max 256 KB)";
  if (others) {
    if (others.some((o) => o.name === s.name)) return `A skill named "${s.name}" already exists`;
    if (others.length >= SKILL_LIMITS.skills) return `The skill bank is full (${SKILL_LIMITS.skills} skills)`;
  }
  return null;
}

/** A new skill record with defaults. */
export function newSkill(p: Partial<Skill> & { name: string }): Skill {
  return { description: "", body: "", files: [], playground: true, updatedAt: Date.now(), ...p };
}

// ---- SKILL.md -------------------------------------------------------------------

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    try {
      return t.startsWith('"') ? JSON.parse(t) : t.slice(1, -1).replace(/''/g, "'");
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
}

/**
 * name, description and body from a SKILL.md. Reads the simple YAML that skills use: `key: value`
 * lines, quoted values, and `>` / `|` block scalars. Other keys are ignored.
 */
export function parseSkillMd(text: string): { name?: string; description?: string; body: string } {
  const src = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  if (!m) return { body: src.trim() };
  const lines = m[1].split("\n");
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*):(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2].trim();
    if (rest === ">" || rest === "|" || rest === ">-" || rest === "|-") {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1] === "")) block.push(lines[++i].trim());
      out[key] = rest.startsWith(">") ? block.join(" ").replace(/\s+/g, " ").trim() : block.join("\n").trim();
    } else out[key] = unquote(rest);
  }
  return { name: out.name, description: out.description, body: src.slice(m[0].length).trim() };
}

const yamlValue = (v: string) => (/^[\w .,()/-]*$/.test(v) && !/^\s|\s$/.test(v) && v !== "" ? v : JSON.stringify(v));

export function serializeSkillMd(s: Pick<Skill, "name" | "description" | "body">): string {
  return `---\nname: ${yamlValue(s.name)}\ndescription: ${yamlValue(s.description)}\n---\n\n${s.body.trim()}\n`;
}

/** A name a skill could have, from a folder or file name. */
export function slugName(raw: string): string {
  return raw.toLowerCase().replace(/\.[a-z]+$/, "").replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 64).replace(/-$/, "");
}

/** Whether `text` (decoded from a file) looks like text rather than binary. */
export const looksLikeText = (text: string): boolean => !/[\u0000�]/.test(text.slice(0, 8192));

/**
 * A skill from an uploaded folder: `files` with paths relative to the upload (the first segment is
 * the folder's own name when it is shared by all). Needs a SKILL.md; binary files are skipped and listed.
 */
export function skillFromFolder(files: Array<{ path: string; content: string }>): { skill: Skill; skipped: string[] } {
  const parts = files.map((f) => f.path.replace(/\\/g, "/").split("/").filter(Boolean));
  const root = parts.length && parts.every((p) => p.length > 1 && p[0] === parts[0][0]) ? parts[0][0] : "";
  const rel = files.map((f, i) => ({ path: (root ? parts[i].slice(1) : parts[i]).join("/"), content: f.content }));
  const md = rel.find((f) => f.path.toUpperCase() === "SKILL.MD");
  if (!md) throw new Error("The folder has no SKILL.md at its top level");
  const meta = parseSkillMd(md.content);
  const skipped: string[] = [];
  const kept: SkillFile[] = [];
  for (const f of rel) {
    if (f === md) continue;
    if (f.path.split("/").some((p) => p.startsWith("."))) continue;
    if (!looksLikeText(f.content) || !validPath(f.path)) skipped.push(f.path);
    else kept.push({ path: f.path, content: f.content });
  }
  const name = meta.name && SKILL_NAME.test(meta.name) ? meta.name : slugName(meta.name || root || "skill");
  return { skill: newSkill({ name, description: meta.description ?? "", body: meta.body, files: kept }), skipped };
}

/** A skill from a single SKILL.md (no files). `fallbackName` when the frontmatter has none. */
export function skillFromMd(text: string, fallbackName = "skill"): Skill {
  const meta = parseSkillMd(text);
  const name = meta.name && SKILL_NAME.test(meta.name) ? meta.name : slugName(meta.name || fallbackName);
  return newSkill({ name, description: meta.description ?? "", body: meta.body });
}

// ---- .skill.json ----------------------------------------------------------------

export interface SkillExport {
  format: "skill";
  version: 1;
  name: string;
  description: string;
  body: string;
  files: SkillFile[];
}

export function exportSkill(s: Skill): SkillExport {
  return { format: "skill", version: 1, name: s.name, description: s.description, body: s.body, files: s.files.map((f) => ({ path: f.path, content: f.content })) };
}

export function importSkillJson(raw: unknown): Skill {
  const v = raw as Partial<SkillExport>;
  if (!v || typeof v !== "object" || v.format !== "skill") throw new Error("Not a .skill.json file");
  const files = Array.isArray(v.files) ? v.files.map((f) => ({ path: String(f?.path ?? ""), content: String(f?.content ?? "") })) : [];
  const s = newSkill({ name: String(v.name ?? ""), description: String(v.description ?? ""), body: String(v.body ?? ""), files });
  const err = validateSkill(s);
  if (err) throw new Error(err);
  return s;
}

// ---- What the model gets ------------------------------------------------------------

/** The system-prompt list of skills (names and descriptions only); "" when there are none. */
export function skillIndex(skills: Skill[]): string {
  if (!skills.length) return "";
  const lines = skills.map((s) => {
    const scripts = skillScripts(s);
    const other = s.files.length - scripts.length;
    const extra = [scripts.length ? `scripts: ${scripts.join(", ")}` : "", other ? `${other} reference file${other === 1 ? "" : "s"}` : ""].filter(Boolean).join("; ");
    return `- ${s.name}: ${s.description.replace(/\s+/g, " ").trim()}${extra ? ` [${extra}]` : ""}`;
  });
  return `Skills available. When a task matches a skill, call skill_read with its name first and follow its instructions; skill_read with a file reads that file, and skill_run_script runs a skill's script.\n${lines.join("\n")}`;
}

/** The skills' full instructions, for api.llm() (no tools there). Cut at `cap` characters. */
export function inlineSkills(skills: Skill[], cap = 32_000): string {
  if (!skills.length) return "";
  let text = `Follow these skills when they apply.\n\n${skills.map((s) => `## Skill: ${s.name}\n${s.description}\n\n${s.body.trim()}`).join("\n\n")}`;
  if (text.length > cap) text = `${text.slice(0, cap)}\n…[skills truncated, ${text.length} characters in all]`;
  return text;
}

/** Skill names a block or export refers to, validated (bad entries are an error). */
export function skillRefs(v: unknown, at = "skills"): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > SKILL_LIMITS.perBlock) throw new Error(`${at} must be a list of at most ${SKILL_LIMITS.perBlock} skill names`);
  const out: string[] = [];
  for (const n of v) {
    if (typeof n !== "string" || !SKILL_NAME.test(n)) throw new Error(`${at}: "${String(n)}" is not a skill name`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}
