// A workflow as an app (the My apps view): its icon and the block it opens. Pure.
//
// `Workflow.app` is optional and travels in exports: `icon` is a short emoji or text, `mainBlock`
// the id of the block My apps opens. Without it the app opens its first block in run order that
// has its own UI, else the first with inputs or outputs, else the first that has code. Page blocks
// run on web pages, never in My apps.

import { blockEntry, blockLocation, blockUi, runOrder, type Block, type Workflow } from "./model";

export interface AppMeta {
  icon?: string;
  mainBlock?: string;
}

/** An app icon: 1 to 4 characters (an emoji or two letters), no markup or spaces. */
export function isAppIcon(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const chars = Array.from(v);
  return chars.length >= 1 && chars.length <= 4 && !/[\s<>&"'`\\]/.test(v);
}

/** The icon to show: the workflow's own, else the first letter of its name. */
export function appIcon(wf: Pick<Workflow, "name"> & { app?: AppMeta }): string {
  if (wf.app?.icon && isAppIcon(wf.app.icon)) return wf.app.icon;
  const first = Array.from(wf.name.trim())[0];
  return first ? first.toUpperCase() : "·";
}

const hasIo = (b: Block) => (b.vars ?? []).some((v) => v.io === "input" || v.io === "output");

/** The block My apps opens, or null when the workflow has none it can run. */
export function appEntryBlock(wf: Workflow & { app?: AppMeta }): Block | null {
  let ordered: Block[];
  try {
    ordered = runOrder(wf);
  } catch {
    ordered = wf.blocks;
  }
  const candidates = ordered.filter((b) => blockLocation(wf, b) !== "page");
  const chosen = wf.app?.mainBlock ? candidates.find((b) => b.id === wf.app!.mainBlock) : undefined;
  return (
    chosen ??
    candidates.find((b) => blockEntry(b)?.kind === "html" && blockUi(b) === "custom") ??
    candidates.find(hasIo) ??
    candidates.find((b) => blockEntry(b)) ??
    null
  );
}
