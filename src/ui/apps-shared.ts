// My apps' Drive source: the workflows in the built-in host repos (drive.config.json `hosts`),
// listed next to the apps on this computer. Reading a repo someone shared takes drive.readonly,
// which Google asks for from the Sign in click (the account chip). Get pulls the file (it comes in
// `untrusted`, linked to its Drive file) and opens the same install review as any other add;
// Update pulls a newer version the same way. Drive calls happen here, in the extension page.

import type { DriveHost, RepoEntry } from "../shared/drive";
import * as lib from "./drive/library";
import { ask, conflictText, pullMessage } from "./drive/prompt";
import type { Workflow } from "./workflow/model";
import { reviewWorkflow, type ReviewChoice } from "./workflow/review";

declare const __TEST__: boolean;

/** Test builds list no built-in repos; the e2e tests name theirs in `testBuiltInHosts`. */
async function sharedHosts(): Promise<DriveHost[]> {
  const list: Array<{ folderId: string; name: string }> = __TEST__
    ? (((await chrome.storage.local.get("testBuiltInHosts")).testBuiltInHosts as Array<{ folderId: string; name: string }> | undefined) ?? [])
    : lib.builtInHosts();
  return (Array.isArray(list) ? list : []).map((b) => ({ ...b, addedAt: 0, builtIn: true }));
}

export interface DriveApp {
  entry: RepoEntry;
  host: DriveHost;
  /** The workflow here that came from this file, if any. */
  linked?: Workflow;
  /** The linked workflow is the file's current version. */
  upToDate: boolean;
}

export interface DriveApps {
  /**
   * unconfigured: no OAuth client in this build; none: no built-in repos; out: not signed in (or
   * without read access to shared folders); ok: listed.
   */
  state: "unconfigured" | "none" | "out" | "ok";
  apps: DriveApp[];
  /** Repos that couldn't be listed, with why. */
  errors: string[];
  truncated: boolean;
}

export const appName = (f: RepoEntry) => f.name.replace(/\.workflow\.json$/i, "");

/** Listings by folder id, so a re-render doesn't fetch again; cleared by `forgetListings`. */
const listings = new Map<string, Promise<{ entries: RepoEntry[]; truncated: boolean }>>();

export function forgetListings(): void {
  listings.clear();
}

/** The built-in repos' apps, each with the local workflow that came from it. */
export async function driveApps(workflows: Workflow[]): Promise<DriveApps> {
  if (!lib.configured()) return { state: "unconfigured", apps: [], errors: [], truncated: false };
  const hosts = await sharedHosts();
  if (!hosts.length) return { state: "none", apps: [], errors: [], truncated: false };
  const state = await lib.loadState();
  if (!state.connected || !state.readonly) return { state: "out", apps: [], errors: [], truncated: false };
  const apps: DriveApp[] = [];
  const errors: string[] = [];
  let truncated = false;
  await Promise.all(hosts.map(async (host) => {
    let p = listings.get(host.folderId);
    if (!p) {
      p = lib.listRepo(host.folderId);
      listings.set(host.folderId, p);
      p.catch(() => listings.delete(host.folderId));
    }
    try {
      const r = await p;
      truncated ||= r.truncated;
      for (const entry of r.entries) {
        const linked = workflows.find((w) => w.drive?.fileId === entry.id);
        apps.push({ entry, host, linked, upToDate: !!linked && !!entry.md5 && linked.drive?.md5 === entry.md5 });
      }
    } catch (e) {
      errors.push(`${host.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }));
  apps.sort((a, b) => appName(a.entry).localeCompare(appName(b.entry)));
  return { state: "ok", apps, errors, truncated };
}

export interface GetOptions {
  /** Where progress and the conflict question go. */
  note: HTMLElement;
  say(text: string, error?: boolean): void;
  /** Run an installed workflow as an app. */
  run(wf: Workflow): void;
  /** Open a workflow's canvas (Look at the code first). */
  edit(id: string): void;
  /** Something was added or changed (refresh the tiles). */
  changed(): void | Promise<void>;
}

/** Get (or Update) a Drive app: pull the file, then the install review; Install & open runs it. */
export async function getDriveApp(app: DriveApp, opts: GetOptions, mode: lib.PullMode = "auto"): Promise<ReviewChoice | null> {
  const f = app.entry;
  const fail = (e: unknown) => opts.say(e instanceof Error ? e.message : String(e), true);
  opts.say(`Getting "${appName(f)}" from Google Drive…`);
  const r = await lib.pull(f, { where: "host", repo: app.host.name }, mode);
  if (r.status === "conflict") {
    ask(opts.note, conflictText(r.workflow.name, r.remote.modifiedBy), [
      { label: "Replace my edits", run: () => void getDriveApp(app, opts, "replace").catch(fail) },
      { label: "Keep both", run: () => void getDriveApp(app, opts, "keep-both").catch(fail) },
    ], () => opts.say("Nothing changed."));
    return null;
  }
  await opts.changed();
  if (r.status === "up-to-date") {
    opts.say(pullMessage(r));
    return null;
  }
  // An update of an app that was already installed stays installed only if the review says so.
  const choice = await reviewWorkflow(r.workflow);
  await opts.changed();
  if (choice === "installed") {
    opts.say(`Installed "${r.workflow.name}".`);
    opts.run({ ...r.workflow, untrusted: undefined });
  } else if (choice === "inspect") {
    opts.say(`Added "${r.workflow.name}". Its scripts run only after you click Allow scripts.`);
    opts.edit(r.workflow.id);
  } else if (choice === "removed") {
    opts.say(`Removed "${r.workflow.name}".`);
  } else {
    opts.say(`Added "${r.workflow.name}" to your apps. Review it there before it runs.`);
  }
  return choice;
}
