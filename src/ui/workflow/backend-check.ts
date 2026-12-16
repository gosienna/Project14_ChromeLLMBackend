// The backend check: after a workflow or block is imported (and from the canvas banner when a
// workflow names backends that can't run here), list each missing backend with what is wrong and
// a way to turn it on (host permission and the provider's switch from the click, an API key), or
// use a default instead: the workflow is rewritten (replaceBackend), so the pickers show what runs.
// Nothing here runs workflow code.

import { backendStatus, defaultFor, statusText, type BackendFacts, type BackendStatus } from "../../shared/backend-status";
import { keystoreStatus, setKey } from "../../shared/keystore";
import { getProviderModelLists } from "../../shared/provider-models";
import { allProviders, findProvider, getSettings, saveSettings, splitBackendId } from "../../shared/settings";
import { h } from "../dom";
import { backendLabel, type BackendOption } from "../llm-client";
import { backendUses, replaceBackend, type Workflow } from "./model";

/** What the check reads now: settings, keys, permissions, model lists; local ids from the page's backend options. */
export async function gatherFacts(options: BackendOption[]): Promise<BackendFacts> {
  const [settings, keystore, modelLists] = await Promise.all([getSettings(), keystoreStatus(), getProviderModelLists().catch(() => ({}))]);
  const permitted: string[] = [];
  await Promise.all(allProviders(settings).map(async (p) => {
    if (await chrome.permissions.contains({ origins: [p.hostPattern] }).catch(() => false)) permitted.push(p.id);
  }));
  return { settings, keystore, permitted, modelLists, localIds: options.map(([id]) => id).filter((id) => id.startsWith("local:")) };
}

export interface Missing {
  id: string;
  status: Exclude<BackendStatus, "ok">;
  /** Where the workflow uses it. */
  uses: string[];
}

/** Backend ids the workflow (or just `blocks`) uses that can't run here, with where they are used. */
export function missingBackends(wf: Workflow, facts: BackendFacts, blocks?: Set<string>): Missing[] {
  const byId = new Map<string, string[]>();
  for (const u of backendUses(wf, blocks)) byId.set(u.id, [...(byId.get(u.id) ?? []), u.where]);
  const out: Missing[] = [];
  for (const [id, uses] of byId) {
    const status = backendStatus(id, facts);
    if (status !== "ok") out.push({ id, status, uses });
  }
  return out;
}

export interface BackendCheckDeps {
  wf(): Workflow;
  commit(): void;
  /** The user's default backend id (for roles that lose theirs). */
  fallback(): string;
  options(): BackendOption[];
}

let open: Promise<void> | null = null;

/** Whether the dialog is showing (the page doesn't open a second one). */
export const checkOpen = () => open !== null;

/**
 * The dialog. `blocks`: only the ids those blocks use (a block import). Resolves when closed; the
 * workflow is then marked reviewed.
 */
export function backendCheckModal(deps: BackendCheckDeps, blocks?: Set<string>): Promise<void> {
  if (open) return open;
  open = new Promise<void>((resolve) => {
    let facts: BackendFacts | null = null;
    /** Ids seen in this dialog: a row stays (as Ready) once its backend is turned on. */
    const shown = new Map<string, string[]>();
    const list = h("div", { class: "stack wf-bc-list" });
    const restBtn = h("button", { type: "button", onclick: () => void useDefaultsForRest() }, "Use defaults for the rest");
    const close = () => {
      chrome.storage.onChanged.removeListener(onStorage);
      chrome.permissions.onAdded.removeListener(onPerm);
      overlay.remove();
      const wf = deps.wf();
      if (!wf.backendsReviewed) {
        wf.backendsReviewed = true;
        deps.commit();
      }
      open = null;
      resolve();
    };
    const useDefault = (id: string) => {
      if (!facts) return;
      replaceBackend(deps.wf(), id, defaultFor(id, facts), deps.fallback(), blocks);
      shown.delete(id);
      deps.commit();
      void refresh();
    };
    const useDefaultsForRest = async () => {
      await refresh();
      if (!facts) return;
      for (const m of missingBackends(deps.wf(), facts, blocks)) replaceBackend(deps.wf(), m.id, defaultFor(m.id, facts), deps.fallback(), blocks);
      deps.commit();
      close();
    };
    const replacement = (id: string) => {
      const to = facts ? defaultFor(id, facts) : undefined;
      return to ? backendLabel(deps.options(), to) : `your default (${backendLabel(deps.options(), deps.fallback())})`;
    };
    const row = (id: string, uses: string[], status: BackendStatus) => {
      const { provider } = splitBackendId(id);
      const note = h("span", { class: "small pg-note", role: "status" });
      const actions: HTMLElement[] = [];
      const settings = facts!.settings;
      if (status === "off" || status === "no-permission") {
        actions.push(h("button", { type: "button", class: "primary small", onclick: (e: Event) => {
          const btn = e.currentTarget as HTMLButtonElement;
          const p = findProvider(settings, provider);
          if (!p) return;
          btn.disabled = true;
          // Straight from the click: Chrome shows its permission prompt only for a user gesture.
          chrome.permissions.request({ origins: [p.hostPattern] }).then(async (ok) => {
            if (!ok) {
              note.textContent = "Permission not granted";
              btn.disabled = false;
              return;
            }
            const s = await getSettings();
            s.providers[provider] = { ...(s.providers[provider] ?? { model: p.defaultModel, monthlyTokenCap: 2_000_000, monthlyTokenUnlimited: true }), enabled: true };
            await saveSettings(s);
            await refresh();
          }, (err: Error) => {
            note.textContent = err.message;
            btn.disabled = false;
          });
        } }, `Turn on ${findProvider(settings, provider)?.name ?? provider}`));
      } else if (status === "no-key") {
        const key = h("input", { type: "password", placeholder: "API key", "aria-label": `API key for ${provider}`, size: 18 });
        actions.push(key, h("button", { type: "button", class: "primary small", onclick: async () => {
          if (!key.value.trim()) return;
          try {
            await setKey(provider, key.value.trim());
            await refresh();
          } catch (err) {
            note.textContent = (err as Error).message;
          }
        } }, "Save key"));
      } else if (status === "keystore-locked" || status === "unknown-provider" || status === "local-missing") {
        actions.push(h("button", { type: "button", class: "small", title: "Unlock keys, add providers, connect Ollama and download local models in Settings", onclick: () => void chrome.runtime.openOptionsPage() }, "Open Settings"));
      }
      if (status !== "ok") actions.push(h("button", { type: "button", class: "small", title: "Rewrite the workflow to use this instead", onclick: () => useDefault(id) }, `Use ${replacement(id)}`));
      return h("div", { class: `card stack wf-bc-row${status === "ok" ? " ready" : ""}`, "data-backend": id },
        h("div", { class: "row" }, h("code", {}, id), h("span", { class: `small ${status === "ok" ? "ok-text" : "warn-text"}` }, status === "ok" ? "✓ Ready" : statusText(id, status, facts!))),
        h("div", { class: "small muted" }, `Used by: ${uses.join("; ")}`),
        actions.length ? h("div", { class: "row" }, ...actions) : "",
        note);
    };
    const refresh = async () => {
      facts = await gatherFacts(deps.options());
      for (const m of missingBackends(deps.wf(), facts, blocks)) shown.set(m.id, m.uses);
      const usesNow = new Map<string, string[]>();
      for (const u of backendUses(deps.wf(), blocks)) usesNow.set(u.id, [...(usesNow.get(u.id) ?? []), u.where]);
      const rows = [...shown].filter(([id]) => usesNow.has(id)).map(([id]) => row(id, usesNow.get(id)!, backendStatus(id, facts!)));
      const left = rows.filter((r) => !r.classList.contains("ready")).length;
      list.replaceChildren(...(rows.length ? rows : [h("p", { class: "small" }, "Every backend this workflow uses is ready.")]));
      restBtn.hidden = left === 0;
    };
    const onStorage = (_c: unknown, area: string) => area === "local" && void refresh();
    const onPerm = () => void refresh();
    chrome.storage.onChanged.addListener(onStorage);
    chrome.permissions.onAdded.addListener(onPerm);
    const overlay = h("div", { class: "wf-modal", role: "dialog", "aria-modal": "true", "aria-label": "LLM backends this workflow needs" },
      h("div", { class: "card stack wf-modal-box wf-bc" },
        h("strong", {}, "LLM backends this workflow needs"),
        h("p", { class: "small muted" }, "It was made with backends that aren't ready here. Turn them on, or use a default instead: the workflow is changed to use it, and you can pick another one later in its settings or LLMs ▾."),
        list,
        h("div", { class: "row" }, restBtn, h("span", { class: "pg-spacer" }), h("button", { type: "button", onclick: close }, "Close"))));
    document.body.append(overlay);
    void refresh();
  });
  return open;
}
