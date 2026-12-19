// The UI of workspace folders (folder-sync.ts): Build's "Workspace folders" section (link, reconnect,
// settings, unlink), the confirmation that links one (the extension's own words; it counts as Allow
// scripts for every app in the folder), an app's folder tag, and Save to workspace.

import { fmtTime, h } from "../dom";
import type { Workflow } from "./model";
import { linkWorkspace, listWorkspaces, unlinkedApps, onWorkspaceStatus, pickWorkspace, reconnectWorkspace, saveToWorkspace, setWorkspaceSettings, unlinkWorkspace, workspaceStatus } from "./folder-sync";
import type { WorkspaceRecord } from "./store";

type Flash = (text: string, error?: boolean) => void;

/**
 * The confirmation: what linking means, named by the folder. Resolves null on Cancel, else whether
 * to write the user's other apps into it (a checkbox, on by default, when there are any).
 */
function confirmLink(name: string, apps: number, mine: Workflow[]): Promise<{ exportApps: boolean } | null> {
  return new Promise((resolve) => {
    const answer = (ok: boolean) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      resolve(ok ? { exportApps: !!mine.length && exportBox.checked } : null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") answer(false); };
    document.addEventListener("keydown", onKey);
    const exportBox = h("input", { type: "checkbox", checked: true }) as HTMLInputElement;
    const names = mine.slice(0, 6).map((w) => w.name).join(", ") + (mine.length > 6 ? `, and ${mine.length - 6} more` : "");
    const allow = h("button", { type: "button", class: "primary", onclick: () => answer(true) }, "Allow & link");
    const overlay = h("div", { class: "wf-modal", role: "dialog", "aria-modal": "true", "aria-label": "Link a workspace folder" },
      h("div", { class: "card stack wf-modal-box" },
        h("strong", {}, `Run code from the folder "${name}"?`),
        h("p", { class: "small" },
          "Every app in it, including apps added to it later, will run whatever is in its folder without asking again. ",
          "Use it for folders you or your own coding agent write."),
        mine.length
          ? h("label", { class: "small" }, exportBox, ` Also save my ${mine.length} app${mine.length === 1 ? "" : "s"} into this folder (${names}), each as its own subfolder kept in step`)
          : null,
        h("p", { class: "small muted" },
          apps ? `It has ${apps} app${apps === 1 ? "" : "s"} now. ` : mine.length ? "" : "It has no apps yet: a starter app will be added. ",
          "It gets an AGENTS.md (how apps are laid out, for you or a coding agent) if it has none. The extension keeps the apps and their files in step both ways while one of its pages is open, and writes what happened in each app's .runs/ folder. Blocks still run in their sandbox, and tools still ask before they act unless you turn on auto-run."),
        h("div", { class: "row" }, allow, h("button", { type: "button", onclick: () => answer(false) }, "Cancel"))));
    document.body.append(overlay);
    allow.focus();
  });
}

/** Link a folder: the picker, then the confirmation (from a click). */
export async function linkFlow(flash: Flash): Promise<void> {
  try {
    const picked = await pickWorkspace();
    if (!picked) return;
    if ("already" in picked) return flash(`"${picked.already}" is already linked.`);
    const choice = await confirmLink(picked.root.name, picked.apps, await unlinkedApps());
    if (!choice) return flash("Nothing linked.");
    const ws = await linkWorkspace(picked.root, choice);
    flash(`Linked "${ws.name}"${ws.exported ? ` and saved ${ws.exported} app${ws.exported === 1 ? "" : "s"} into it` : ""}. Its apps show up in this list; edit their files and they change here.`);
  } catch (e) {
    flash(`Couldn't link the folder: ${(e as Error).message}`, true);
  }
}

const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 5 ? "just now" : s < 60 ? `${s}s ago` : fmtTime(t);
};

/** Build's section: each linked workspace, its state, and what can be done with it. */
export function workspacesSection(flash: Flash, changed: () => void): HTMLElement {
  const list = h("div", { class: "stack" });
  const el = h("section", { class: "card stack wf-workspaces" },
    h("div", { class: "row" },
      h("strong", {}, "Workspace folders"),
      h("span", { class: "pg-spacer" }),
      h("button", { type: "button", title: "Pick a folder on this computer: each subfolder with an app.json is an app, kept in step with its files", onclick: () => void linkFlow(flash).then(render).then(changed) }, "Link workspace folder…")),
    h("p", { class: "small muted" }, "Build apps in your editor or with a coding agent: link a folder, and its apps and their files stay in step both ways. Run results, errors and tests are written to each app's .runs/ folder."),
    list);

  const row = (ws: WorkspaceRecord) => {
    const st = workspaceStatus(ws.id);
    const apps = st ? Object.values(st.apps) : [];
    const errors = apps.filter((a) => a.error);
    const state = !st
      ? h("span", { class: "small muted" }, "waiting for a page to sync it…")
      : st.state === "reconnect"
        ? h("span", { class: "small warn-text" }, st.message ?? "Needs your OK again")
        : st.state === "error"
          ? h("span", { class: "small warn-text" }, st.message ?? `${errors.length} app${errors.length === 1 ? "" : "s"} not read: ${errors.map((a) => a.dir).join(", ")} (see .runs/sync.json)`)
          : h("span", { class: "small muted" }, `${apps.length} app${apps.length === 1 ? "" : "s"} · synced ${ago(st.at)}`);
    const toggle = (label: string, key: keyof WorkspaceRecord["settings"], title: string) =>
      h("label", { class: "small", title },
        h("input", { type: "checkbox", checked: ws.settings[key], onchange: (e: Event) => void setWorkspaceSettings(ws.id, { [key]: (e.target as HTMLInputElement).checked }) }),
        ` ${label}`);
    return h("div", { class: "row wf-workspace" },
      h("span", {}, "📁 ", h("strong", {}, ws.name)),
      state,
      h("span", { class: "pg-spacer" }),
      toggle("Restart running blocks on change", "hotReload", "When a block's files change on disk, a block running in an open app page starts again with the new code"),
      toggle("Run tests on change", "runTestsOnChange", "When an app's files change on disk and its page is open, its tests run (calls stay faked) and the report goes to .runs/tests.md"),
      st?.state === "reconnect" || !st
        ? h("button", { type: "button", onclick: async () => flash((await reconnectWorkspace(ws.id)) ? `Reconnected "${ws.name}".` : "Chrome didn't allow it.", false) }, "Reconnect")
        : null,
      h("button", { type: "button", class: "danger", title: "Stop keeping its apps in step. The apps and the folder stay as they are.", onclick: async () => {
        await unlinkWorkspace(ws.id);
        flash(`Unlinked "${ws.name}". Its apps stay here; its files stay on disk.`);
        await render();
        changed();
      } }, "Unlink"));
  };

  async function render() {
    const all = await listWorkspaces();
    list.replaceChildren(...all.map(row));
  }
  onWorkspaceStatus(() => void render());
  // "synced 12s ago" keeps moving.
  setInterval(() => void render(), 10_000);
  void render();
  return el;
}

/** An app's folder, for its card and its canvas header: where it is kept, or that it went missing. */
export function folderTag(wf: Workflow, names: Map<string, string>): HTMLElement | null {
  const f = wf.folder;
  if (!f) return null;
  const where = `${names.get(f.workspace) ?? "workspace"}/${f.dir}`;
  if (f.missing) return h("span", { class: "wf-tag warn-text", title: `Its folder ${where} was deleted or moved out of the workspace: it is no longer kept in step` }, "Folder missing");
  const st = workspaceStatus(f.workspace);
  const err = st?.apps[wf.id]?.error;
  if (err) return h("span", { class: "wf-tag warn-text", title: err }, `📁 ${where} · not read`);
  return h("span", { class: "wf-tag", title: st ? `Kept in step with ${where} · synced ${ago(st.at)}` : `Kept in step with ${where} while a page syncs it` }, `📁 ${where}`);
}

/** Workspace names by id. */
export async function workspaceNames(): Promise<Map<string, string>> {
  return new Map((await listWorkspaces()).map((w) => [w.id, w.name]));
}

/** "Save to workspace": write the app as a new folder of a linked workspace (asks which, if several). */
export async function saveToWorkspaceFlow(wf: Workflow, flash: Flash): Promise<void> {
  const all = await listWorkspaces();
  if (!all.length) return flash("Link a workspace folder first (Build → Workspace folders).");
  const ws = all.length === 1 ? all[0] : await chooseWorkspace(wf.name, all);
  if (!ws) return;
  try {
    flash(`Saved "${wf.name}" to ${await saveToWorkspace(wf.id, ws.id)}.`);
  } catch (e) {
    flash((e as Error).message, true);
  }
}

function chooseWorkspace(app: string, all: WorkspaceRecord[]): Promise<WorkspaceRecord | null> {
  return new Promise((resolve) => {
    const answer = (ws: WorkspaceRecord | null) => {
      overlay.remove();
      resolve(ws);
    };
    const overlay = h("div", { class: "wf-modal", role: "dialog", "aria-modal": "true", "aria-label": "Choose a workspace folder" },
      h("div", { class: "card stack wf-modal-box" },
        h("strong", {}, `Save "${app}" to which workspace folder?`),
        h("div", { class: "row" }, ...all.map((ws) => h("button", { type: "button", onclick: () => answer(ws) }, `📁 ${ws.name}`)), h("button", { type: "button", onclick: () => answer(null) }, "Cancel"))));
    document.body.append(overlay);
  });
}
