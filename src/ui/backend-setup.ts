// Setting up a backend that isn't ready, right where it is needed: the chat's picker, the install
// review, an app's view and the canvas's backend check. A provider that is off gets Turn on (its
// host permission from the click, then its switch in settings); one without a key gets a key field
// (the key goes to the keystore, as in Settings); anything else (a locked keystore, a local model
// that isn't downloaded, an unknown provider) points to Settings.

import type { BackendStatus } from "../shared/backend-status";
import { setKey } from "../shared/keystore";
import { findProvider, getSettings, saveSettings, splitBackendId, type Settings } from "../shared/settings";
import { h } from "./dom";

/**
 * The controls for backend `id` in `status`, or none when it is ready. `note` gets errors;
 * `done` runs after a change (settings and the keystore also fire storage.onChanged).
 */
export function setupControls(id: string, status: BackendStatus, settings: Settings, note: HTMLElement, done: () => void | Promise<void>): HTMLElement[] {
  const { provider } = splitBackendId(id);
  const p = findProvider(settings, provider);
  if (status === "off" || status === "no-permission") {
    if (!p) return [];
    return [h("button", { type: "button", class: "primary small", onclick: (e: Event) => {
      const btn = e.currentTarget as HTMLButtonElement;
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
        await done();
      }, (err: Error) => {
        note.textContent = err.message;
        btn.disabled = false;
      });
    } }, `Turn on ${p.name}`)];
  }
  if (status === "no-key") {
    const save = async () => {
      if (!key.value.trim()) return void (note.textContent = "Paste the API key first");
      try {
        await setKey(provider, key.value.trim());
        key.value = "";
        note.textContent = "";
        await done();
      } catch (err) {
        note.textContent = (err as Error).message;
      }
    };
    const key = h("input", { type: "password", placeholder: `${p?.name ?? provider} API key`, "aria-label": `API key for ${p?.name ?? provider}`, size: 22, autocomplete: "off",
      onkeydown: (e: Event) => {
        if ((e as KeyboardEvent).key === "Enter") void save();
      } }) as HTMLInputElement;
    return [key, h("button", { type: "button", class: "primary small", onclick: () => void save() }, "Save key")];
  }
  if (status === "keystore-locked" || status === "unknown-provider" || status === "local-missing" || status === "unknown-model") {
    return [h("button", { type: "button", class: "small", title: "Unlock keys, add providers, connect Ollama and download local models in Settings", onclick: () => void chrome.runtime.openOptionsPage() }, "Open Settings")];
  }
  return [];
}
