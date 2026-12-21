// What the install review shows about a workflow before its scripts may run: what it contains and
// what it would use. Pure: read from the workflow alone (the review adds backend readiness).

import { ALL_SITES, effectiveMatches } from "../../shared/page-blocks";
import { allFiles, totalFileBytes, type Workflow } from "./model";
import { backendsUsed, toolsUsed } from "./portable";

export interface InstallSummary {
  blocks: number;
  /** Script and HTML components: the code the file's author wrote. */
  scripts: number;
  /** Blocks that call the LLM (api.llm). */
  usesLlm: boolean;
  /** Backend ids it names ("default" is not one: blocks without a backend use the user's). */
  backends: string[];
  /** Extension tools its code calls by name. */
  tools: string[];
  /** Page blocks: they start on web pages, once the user switches each one on. */
  pageBlocks: Array<{ title: string; sites: string[]; everySite: boolean }>;
  /** Module-bank libraries it uses (references only: code isn't in the file). */
  modules: string[];
  /** Binary files that came with it. */
  files: { count: number; bytes: number };
}

export function installSummary(wf: Workflow): InstallSummary {
  const components = [...wf.globals, ...wf.blocks.flatMap((b) => b.components)];
  return {
    blocks: wf.blocks.length,
    scripts: components.filter((c) => c.kind === "script" || c.kind === "html").length,
    usesLlm: components.some((c) => /api\.llm\(/.test(c.content)),
    backends: backendsUsed(wf),
    tools: toolsUsed(wf),
    pageBlocks: wf.blocks.filter((b) => b.location === "page").map((b) => {
      const sites = effectiveMatches(b.page?.matches ?? []);
      return { title: b.title, sites, everySite: ALL_SITES.every((p) => sites.includes(p)) };
    }),
    modules: (wf.modules ?? []).map((m) => (m.version ? `${m.name} ${m.version}` : m.name)),
    files: { count: allFiles(wf).length, bytes: totalFileBytes(wf) },
  };
}
