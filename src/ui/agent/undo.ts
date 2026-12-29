// Undo for a local agent's turns. A turn is kept as two versions of the app: as it is after the
// agent's last write, and the same without the agent's writes. Undoing merges the difference back,
// so what the user (or another page) changed during the turn or since stays.

import { mergeWorkflow, type Workflow } from "../workflow/model";
import { getWorkflow, saveMerged, undos, type UndoTurn } from "../workflow/store";

const KEEP = 10;

/** The writes of one turn. */
export class TurnRecord {
  private turn: UndoTurn | null = null;

  constructor(private label: string) {}

  /** The agent changed `before` into `after`. */
  wrote(before: Workflow, after: Workflow) {
    const t = this.turn;
    this.turn = {
      time: Date.now(),
      label: this.label,
      // What others changed between two writes of the agent belongs to both versions.
      before: structuredClone(t ? mergeWorkflow(t.after, t.before, before) : before),
      after: structuredClone(after),
    };
  }

  get result() {
    return this.turn;
  }
}

/** What undoing saves: the app without the turn. A page block the turn switched off stays off. */
export function undoTarget(t: UndoTurn): Workflow {
  const wf = structuredClone(t.before);
  for (const b of wf.blocks) {
    const now = t.after.blocks.find((x) => x.id === b.id);
    if (b.page?.enabled && !now?.page?.enabled) b.page = { ...b.page, enabled: false };
  }
  return wf;
}

export async function rememberTurn(id: string, t: UndoTurn): Promise<void> {
  const rec = await undos.get(id);
  await undos.put({ id, turns: [...(rec?.turns ?? []), t].slice(-KEEP) });
}

export const undoCount = async (id: string): Promise<number> => (await undos.get(id))?.turns.length ?? 0;

/** Undoes the last turn kept; its label, or null when there is none. */
export async function undoLast(id: string): Promise<string | null> {
  const rec = await undos.get(id);
  const t = rec?.turns.at(-1);
  if (!rec || !t || !(await getWorkflow(id))) return null;
  await saveMerged(t.after, undoTarget(t));
  await undos.put({ id, turns: rec.turns.slice(0, -1) });
  return t.label;
}
