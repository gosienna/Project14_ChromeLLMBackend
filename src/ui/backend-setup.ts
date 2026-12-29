// Setting up a backend that isn't ready, right where it is needed: the chat's picker, the install
// review, an app's view and the canvas's backend check. A provider that is off gets Turn on (its
// host permission from the click, then its switch in settings); one without a key gets a key field
// (the key goes to the keystore, as in Settings); anything else (a locked keystore, a local model
// that isn't downloaded, an unknown provider) points to Settings.

import type { BackendStatus } from "../shared/backend-status";
import { setKey } from "../shared/keystore";
import { findProvider, getSettings, saveSettings, splitBackendId, type Settings } from "../shared/settings";
import { h, send } from "./dom";

/**
 * Turn on local agents: Chrome's permission from the click, the switch, then a first check. Call it
 * straight from the click handler. Resolves false when the user refused the permission.
 */
export function turnOnAgents(): Promise<boolean> {
  return chrome.permissions.request({ permissions: ["nativeMessaging"] }).then(async (ok) => {
    if (!ok) return false;
    const s = await getSettings();
    s.agents = { enabled: true };
    await saveSettings(s);
    await send({ type: "agents:check" });
    return true;
  });
}

const STORE_ID = "chhoefopddonlgkjdgcgkdmiofkpjmof";

/** What installs the native helper via npm/npx. */
export const helperInstall = () =>
  chrome.runtime.id === STORE_ID
    ? "npx chrome-llm-agent-helper install"
    : `npx chrome-llm-agent-helper install --extension-id ${chrome.runtime.id}`;

/**
 * The controls for backend `id` in `status`, or none when it is ready. `note` gets errors;
 * `done` runs after a change (settings and the keystore also fire storage.onChanged).
 */
export function setupControls(id: string, status: BackendStatus, settings: Settings, note: HTMLElement, done: () => void | Promise<void>): HTMLElement[] {
  const { provider } = splitBackendId(id);
  const p = findProvider(settings, provider);
  if (status === "agents-off" || status === "helper-missing" || status.startsWith("agent-")) {
    const run = (work: () => Promise<unknown>) => (e: Event) => {
      const btn = e.currentTarget as HTMLButtonElement;
      btn.disabled = true;
      note.textContent = "Checking…";
      work().then(async (ok) => {
        note.textContent = ok === false ? "Permission not granted" : "";
        btn.disabled = false;
        await done();
      }, (err: Error) => {
        note.textContent = err.message;
        btn.disabled = false;
      });
    };
    if (status === "agents-off") return [h("button", { type: "button", class: "primary small", onclick: run(turnOnAgents) }, "Turn on local agents")];
    return [
      ...(status === "helper-missing" ? [h("span", { class: "small" }, "In a terminal: ", h("code", { class: "agent-cmd" }, helperInstall()))] : []),
      h("button", { type: "button", class: "small", onclick: run(() => send({ type: "agents:check" })) }, "Check again"),
    ];
  }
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
