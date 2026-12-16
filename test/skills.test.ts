import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { getSkill, listSkills, saveSkill } from "../src/shared/skill-store";
import { exportSkill, importSkillJson, inlineSkills, newSkill, parseSkillMd, serializeSkillMd, skillFromFolder, skillIndex, skillRefs, validateSkill, type Skill } from "../src/shared/skills";
import { findBuiltin, type ToolContext } from "../src/ui/tools/builtin";
import { declarations, listTools, seedBuiltins } from "../src/ui/tools/registry";
import { addBlock, emptyWorkflow, mergeWorkflow, setBlockSkill } from "../src/ui/workflow/model";
import { exportBlock, exportWorkflow, importBlock, importWorkflow } from "../src/ui/workflow/portable";

const pdf = (): Skill => newSkill({
  name: "pdf-forms",
  description: "Fill in PDF forms",
  body: "# Steps\n1. Read the form.",
  files: [{ path: "scripts/fields.js", content: "return args.x;" }, { path: "references/notes.md", content: "notes" }],
});

describe("skill model", () => {
  it("validates names, sizes and paths", () => {
    expect(validateSkill(pdf())).toBeNull();
    expect(validateSkill({ ...pdf(), name: "Bad Name" })).toMatch(/Name/);
    expect(validateSkill({ ...pdf(), name: "-x" })).toMatch(/Name/);
    expect(validateSkill({ ...pdf(), description: " " })).toMatch(/description/);
    expect(validateSkill({ ...pdf(), files: [{ path: "../x.js", content: "" }] })).toMatch(/path/);
    expect(validateSkill({ ...pdf(), files: [{ path: "SKILL.md", content: "" }] })).toMatch(/path/);
    expect(validateSkill({ ...pdf(), files: [{ path: "a", content: "" }, { path: "a", content: "" }] })).toMatch(/Duplicate/);
    expect(validateSkill({ ...pdf(), body: "x".repeat(70_000) })).toMatch(/too long/);
    expect(validateSkill(pdf(), [pdf()])).toMatch(/already exists/);
  });

  it("round-trips SKILL.md, with quoted and folded frontmatter", () => {
    const s = pdf();
    const md = serializeSkillMd({ ...s, description: "Fill: forms, \"quoted\"" });
    expect(parseSkillMd(md)).toEqual({ name: "pdf-forms", description: "Fill: forms, \"quoted\"", body: s.body });
    expect(parseSkillMd("---\nname: x\ndescription: >\n  one\n  two\nlicense: MIT\n---\nBody")).toEqual({ name: "x", description: "one two", body: "Body" });
    expect(parseSkillMd("Just text").body).toBe("Just text");
  });

  it("builds a skill from a folder, skipping binaries and dotfiles", () => {
    const { skill, skipped } = skillFromFolder([
      { path: "my-skill/SKILL.md", content: "---\nname: my-skill\ndescription: Does it\n---\nDo it." },
      { path: "my-skill/scripts/run.js", content: "return 1;" },
      { path: "my-skill/assets/logo.png", content: "\u0000PNG" },
      { path: "my-skill/.DS_Store", content: "x" },
    ]);
    expect(skill).toMatchObject({ name: "my-skill", description: "Does it", body: "Do it.", files: [{ path: "scripts/run.js", content: "return 1;" }] });
    expect(skipped).toEqual(["assets/logo.png"]);
    expect(() => skillFromFolder([{ path: "x/readme.md", content: "" }])).toThrow(/SKILL\.md/);
  });

  it("exports and imports .skill.json", () => {
    const back = importSkillJson(JSON.parse(JSON.stringify(exportSkill(pdf()))));
    expect(back).toMatchObject({ name: "pdf-forms", files: pdf().files, playground: true });
    expect(() => importSkillJson({ format: "other" })).toThrow();
  });

  it("lists skills for the prompt and inlines them for api.llm with a cap", () => {
    expect(skillIndex([])).toBe("");
    const index = skillIndex([pdf()]);
    expect(index).toContain("skill_read");
    expect(index).toContain("- pdf-forms: Fill in PDF forms [scripts: scripts/fields.js; 1 reference file]");
    expect(index).not.toContain("Read the form");
    expect(inlineSkills([pdf()])).toContain("1. Read the form.");
    const big = inlineSkills([{ ...pdf(), body: "y".repeat(50_000) }], 1000);
    expect(big.length).toBeLessThan(1100);
    expect(big).toMatch(/truncated/);
  });

  it("validates skill references", () => {
    expect(skillRefs(["a", "a", "b-c"])).toEqual(["a", "b-c"]);
    expect(() => skillRefs(["Bad"])).toThrow();
    expect(() => skillRefs("a")).toThrow();
  });
});

describe("skill store and tools", () => {
  const ctx = (active: Skill[]): ToolContext => ({
    webSearch: async () => null,
    registry: {} as ToolContext["registry"],
    skills: { active: async () => active, runScript: async (code, args, name) => ({ code, args, name }) },
  });
  const run = (name: string, args: Record<string, unknown>, c: ToolContext) => findBuiltin(name)!.run(args, c);

  it("stores skills and refuses duplicates and renames", async () => {
    await saveSkill(pdf(), true);
    await expect(saveSkill(pdf(), true)).rejects.toThrow(/exists/);
    expect((await listSkills()).map((s) => s.name)).toContain("pdf-forms");
  });

  it("reads and runs only skills active in the chat", async () => {
    const s = (await getSkill("pdf-forms"))!;
    await expect(run("skill_read", { name: "pdf-forms" }, ctx([]))).rejects.toThrow(/isn't available/);
    expect(await run("skill_read", { name: "pdf-forms" }, ctx([s]))).toMatchObject({ instructions: s.body, scripts: ["scripts/fields.js"] });
    expect(await run("skill_read", { name: "pdf-forms", file: "references/notes.md" }, ctx([s]))).toBe("notes");
    expect(await run("skill_run_script", { name: "pdf-forms", file: "scripts/fields.js", args: { x: 1 } }, ctx([s]))).toEqual({ code: "return args.x;", args: { x: 1 }, name: "pdf-forms/scripts/fields.js" });
    await expect(run("skill_run_script", { name: "pdf-forms", file: "references/notes.md" }, ctx([s]))).rejects.toThrow(/no script/);
  });

  it("lets the model create and update skills", async () => {
    await run("skill_create", { name: "haiku", description: "Write haiku", body: "5-7-5" }, ctx([]));
    await run("skill_update", { name: "haiku", body: "Five, seven, five", put: [{ path: "references/examples.md", content: "…" }] }, ctx([]));
    expect(await getSkill("haiku")).toMatchObject({ body: "Five, seven, five", files: [{ path: "references/examples.md" }], playground: true });
    await run("skill_update", { name: "haiku", remove: ["references/examples.md"] }, ctx([]));
    expect((await getSkill("haiku"))!.files).toEqual([]);
  });

  it("offers skill_read and skill_run_script only when the chat has skills", async () => {
    await seedBuiltins();
    let tools = await listTools();
    const names = (o?: { any: boolean; scripts: boolean }) => declarations(tools, o ? { skills: o } : {}).map((d) => d.name);
    expect(names()).not.toContain("skill_read");
    expect(names()).toContain("skill_create");
    expect(names({ any: true, scripts: false })).toContain("skill_read");
    expect(names({ any: true, scripts: false })).not.toContain("skill_run_script");
    expect(names({ any: true, scripts: true })).toContain("skill_run_script");
    tools = tools.map((t) => (t.group === "skills" ? { ...t, enabled: false } : t));
    expect(names({ any: true, scripts: true }).some((n) => n.startsWith("skill_"))).toBe(false);
  });
});

describe("block skills", () => {
  it("are off by default, merge per block and travel as names", () => {
    const wf = emptyWorkflow("w");
    const b = addBlock(wf, { title: "B" });
    expect(b.skills).toBeUndefined();
    const base = structuredClone(wf);
    const local = structuredClone(wf);
    setBlockSkill(local.blocks[0], "pdf-forms", true);
    const stored = structuredClone(wf);
    stored.blocks[0].title = "Renamed";
    const merged = mergeWorkflow(base, local, stored);
    expect(merged.blocks[0]).toMatchObject({ title: "Renamed", skills: ["pdf-forms"] });
    setBlockSkill(local.blocks[0], "pdf-forms", false);
    expect(local.blocks[0].skills).toBeUndefined();

    setBlockSkill(wf.blocks[0], "pdf-forms", true);
    const file = exportWorkflow(wf);
    expect(file.summary).toContain("Skills (add them to your skill bank; not included): pdf-forms");
    expect(importWorkflow(JSON.stringify(file)).blocks[0].skills).toEqual(["pdf-forms"]);
    expect(importBlock(JSON.stringify(exportBlock(wf, wf.blocks[0].id))).blocks[0].skills).toEqual(["pdf-forms"]);
    const bad = structuredClone(file);
    (bad.workflow.blocks[0] as { skills?: unknown }).skills = ["Not A Name"];
    expect(() => importWorkflow(JSON.stringify(bad))).toThrow(/skill/);
  });
});
