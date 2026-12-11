// Saving one workflow from a page while other pages may save it too: the workflow tab, a block
// running in its own tab (block-view.ts), the same workflow open twice. Each page keeps the version
// it last read or wrote (`base`); a save merges in one transaction (store.saveMerged), and a change
// announced by another page is merged in (pull), so what this page changed since `base` wins and
// the rest takes what the others wrote. The page's workflow object is updated in place.

import { adoptWorkflow, mergeWorkflow, type Workflow } from "./model";
import { getWorkflow, saveMerged } from "./store";

/** Saves wait for a pause in edits, but never longer than this after the first one. */
const SAVE_PAUSE_MS = 300;
const SAVE_MAX_WAIT_MS = 1500;

export interface SyncEvents {
  /** "Saving…", "Saved", or why it wasn't saved. */
  status(text: string, error: boolean): void;
  /** Another page's changes were merged into the workflow. */
  adopted(): void;
}

export class WorkflowSync {
  private base: Workflow;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the oldest unsaved edit happened (0: nothing pending). */
  private pendingSince = 0;
  /** Saves and pulls, one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly wf: Workflow,
    private on: SyncEvents,
  ) {
    this.base = structuredClone(wf);
  }

  get pending() {
    return this.pendingSince !== 0;
  }

  /** An edit happened: save after a short pause. */
  schedule() {
    clearTimeout(this.timer);
    this.on.status("Saving…", false);
    const now = Date.now();
    this.pendingSince ||= now;
    // Without the cap, edits arriving faster than the pause (a busy block, the model's tool calls)
    // would postpone the save indefinitely.
    this.timer = setTimeout(() => void this.flush(), Math.max(0, Math.min(SAVE_PAUSE_MS, this.pendingSince + SAVE_MAX_WAIT_MS - now)));
  }

  /** Save what is pending now. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    if (!this.pendingSince) return this.queue.then(() => {});
    this.pendingSince = 0;
    return this.enqueue(async () => {
      const snap = structuredClone(this.wf);
      try {
        const written = await saveMerged(this.base, snap);
        this.base = written;
        // Edits made while saving stay; what others wrote comes in.
        if (adoptWorkflow(this.wf, mergeWorkflow(snap, this.wf, written))) this.on.adopted();
        if (!this.pendingSince) this.on.status("Saved", false);
      } catch (e) {
        this.on.status(`Not saved: ${(e as Error).message}`, true);
      }
    });
  }

  /** Another page saved this workflow: merge its changes in. */
  pull(): Promise<void> {
    return this.enqueue(async () => {
      const stored = await getWorkflow(this.wf.id);
      if (!stored) return;
      const merged = mergeWorkflow(this.base, this.wf, stored);
      this.base = stored;
      if (adoptWorkflow(this.wf, merged)) this.on.adopted();
    });
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }
}
