// My apps → Shared apps: the workflows in the built-in host repos (drive.config.json `hosts`), as
// apps to add with one click. Reading a repo someone shared takes drive.readonly, which Google asks
// for from the Connect click. Add pulls the file (it comes in `untrusted`, linked to its Drive file)
// and opens the same install review as any other add; Update pulls a newer version the same way.
// Drive calls happen here, in the extension page, as on the Drive page.

import { fileUrl, type DriveHost, type DriveState, type RepoEntry } from "../shared/drive";
import { h } from "./dom";
import * as lib from "./drive/library";
import { ask, conflictText, pullMessage } from "./drive/prompt";
import type { Workflow } from "./workflow/model";
import { reviewWorkflow } from "./workflow/review";

declare const __TEST__: boolean;

/** Test builds list no built-in repos; the e2e tests name theirs in `testBuiltInHosts`. */
async function sharedHosts(): Promise<Array<{ folderId: string; name: string }>> {
  if (!__TEST__) return lib.builtInHosts();
  const v = (await chrome.storage.local.get("testBuiltInHosts")).testBuiltInHosts;
  return Array.isArray(v) ? (v as Array<{ folderId: string; name: string }>) : [];
}

export interface SharedAppsOptions {
  /** The workflows here now, to show which shared apps are already added. */
  workflows(): Workflow[];
  /** Run an installed workflow as an app. */
  run(wf: Workflow): void;
  /** Open a workflow's canvas (Look at the code first). */
  edit(id: string): void;
  /** Something was added or changed (refresh the tiles). */
  changed(): void | Promise<void>;
}

const appName = (f: RepoEntry) => f.name.replace(/\.workflow\.json$/i, "");

/** The section, or null when this build has no built-in repos or no Drive client. */
export async function sharedAppsSection(opts: SharedAppsOptions): Promise<{ el: HTMLElement; render(): Promise<void> } | null> {
  const builtIns = await sharedHosts();
  if (!builtIns.length || !lib.configured()) return null;

  const note = h("p", { class: "small", role: "status" });
  const body = h("div", { class: "stack" });
  const el = h("section", { class: "card apps-shared stack" }, h("h2", {}, "Shared apps"), note, body);
  /** Listings by folder id, so a re-render doesn't fetch again. */
  const listings = new Map<string, Promise<{ entries: RepoEntry[]; truncated: boolean }>>();

  const say = (text: string, error = false) => {
    note.replaceChildren(text);
    note.classList.toggle("warn-text", error);
  };
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** A click's action with its button disabled; errors go to the status line. */
  const act = (fn: () => Promise<void>) => async (e: Event) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    try {
      await fn();
    } catch (err) {
      say(message(err), true);
    } finally {
      btn.disabled = false;
    }
  };

  /** Bring the file in, then the install review (as the Add-a-workflow box does). */
  async function add(f: RepoEntry, host: DriveHost, mode: lib.PullMode = "auto"): Promise<void> {
    say(`Getting "${appName(f)}" from Google Drive…`);
    const r = await lib.pull(f, { where: "host", repo: host.name }, mode);
    if (r.status === "conflict") {
      ask(note, conflictText(r.workflow.name, r.remote.modifiedBy), [
        { label: "Replace my edits", run: () => add(f, host, "replace").catch((e) => say(message(e), true)) },
        { label: "Keep both", run: () => add(f, host, "keep-both").catch((e) => say(message(e), true)) },
      ], () => say("Nothing changed."));
      return;
    }
    await opts.changed();
    if (r.status === "up-to-date") {
      say(pullMessage(r));
      return;
    }
    const choice = await reviewWorkflow(r.workflow);
    await opts.changed();
    await render();
    if (choice === "installed") {
      say(`Installed "${r.workflow.name}".`);
      opts.run({ ...r.workflow, untrusted: undefined });
    } else if (choice === "inspect") {
      say(`Added "${r.workflow.name}". Its scripts run only after you click Allow scripts.`);
      opts.edit(r.workflow.id);
    } else if (choice === "removed") {
      say(`Removed "${r.workflow.name}".`);
    } else {
      say(`Added "${r.workflow.name}" to your apps. Review it there before it runs.`);
    }
  }

  function row(f: RepoEntry, host: DriveHost): HTMLElement {
    const linked = opts.workflows().find((w) => w.drive?.fileId === f.id);
    const upToDate = !!linked && !!f.md5 && linked.drive?.md5 === f.md5;
    const details = h("div", { class: "small drive-summary", hidden: true });
    const action = !linked
      ? h("button", { type: "button", class: "primary", onclick: act(() => add(f, host)) }, "Add")
      : upToDate
        ? h("span", { class: "small muted" }, "Added")
        : h("button", { type: "button", onclick: act(() => add(f, host)), title: "A newer version is in Drive" }, "Update");
    return h("li", { class: "drive-entry", "data-file": f.id },
      h("div", { class: "row" },
        h("strong", {}, appName(f)),
        f.path ? h("span", { class: "small muted" }, `in ${f.path}`) : "",
        h("span", { class: "pg-spacer" }),
        action),
      h("div", { class: "row small" },
        f.owner ? h("span", { class: "muted" }, `by ${f.owner}`) : "",
        h("button", { type: "button", class: "small-btn", onclick: act(async () => {
          if (details.hidden && !details.textContent) details.textContent = (await lib.summary(f)) || "No summary.";
          details.hidden = !details.hidden;
        }) }, "About"),
        h("button", { type: "button", class: "small-btn", onclick: () => void chrome.tabs.create({ url: fileUrl(f.id) }) }, "Drive ↗")),
      details);
  }

  function listing(host: DriveHost): HTMLElement {
    const box = h("ul", { class: "drive-entries" }, h("li", { class: "small muted" }, "Loading…"));
    let p = listings.get(host.folderId);
    if (!p) {
      p = lib.listRepo(host.folderId);
      listings.set(host.folderId, p);
      p.catch(() => listings.delete(host.folderId));
    }
    p.then(
      ({ entries, truncated }) => box.replaceChildren(
        ...(entries.length ? entries.map((f) => row(f, host)) : [h("li", { class: "small muted" }, "No apps here yet.")]),
        truncated ? h("li", { class: "small muted" }, "Only the first apps are shown.") : ""),
      (e) => box.replaceChildren(h("li", { class: "small warn-text" }, message(e))),
    );
    return box;
  }

  function hostBlock(host: DriveHost, state: DriveState): HTMLElement {
    const head = h("div", { class: "row" },
      h("h3", {}, host.name),
      h("span", { class: "pg-spacer" }),
      state.connected && state.readonly
        ? h("button", { type: "button", class: "small-btn", onclick: () => {
            listings.delete(host.folderId);
            void render();
          } }, "Refresh")
        : "");
    if (!state.connected || !state.readonly) {
      return h("div", { class: "stack apps-shared-host" }, head,
        h("p", { class: "small muted" }, "Apps shared with you in Google Drive. Sign in with your Google account to see them; you see only what was shared with that account."),
        h("div", { class: "row" }, h("button", { type: "button", class: "primary", onclick: act(async () => {
          // The identity permission and Google's consent both need this click.
          await lib.grantReadonly();
          say("Connected to Google Drive.");
        }) }, "Connect Google Drive")));
    }
    return h("div", { class: "stack apps-shared-host" }, head, listing(host));
  }

  async function render(): Promise<void> {
    const state = await lib.loadState();
    body.replaceChildren(...builtIns.map((b) => hostBlock({ ...b, addedAt: 0, builtIn: true }, state)));
  }

  lib.onStateChange(() => {
    listings.clear();
    void render();
  });
  await render();
  return { el, render };
}
