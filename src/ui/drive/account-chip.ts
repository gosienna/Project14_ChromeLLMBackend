// The Google account chip: whether this browser is signed in to Google Drive for the extension,
// as whom, and the one button that changes it. Shown on My apps, Build → Drive and Settings, so
// all three say the same thing. Only the account's own name or email (Drive's `about` call) is
// shown; the token stays in Chrome's identity cache.

import { h } from "../dom";
import * as lib from "./library";

export interface ChipOptions {
  /**
   * "readonly": signing in also allows reading folders shared with the account (the built-in
   * Shared apps repo), and the chip counts as signed in only with that. "file": the app files the
   * extension made in the user's own Drive (Build → Drive's private folder).
   */
  access: "readonly" | "file";
  /** After a sign-in or sign-out from the chip. */
  changed?(): void;
}

type ChipState = "hidden" | "out" | "checking" | "in" | "expired";

/** The chip, kept current with the library's state; null when this build has no OAuth client. */
export function driveAccountChip(opts: ChipOptions): { el: HTMLElement; refresh(): Promise<void> } | null {
  if (!lib.configured()) return null;
  const dot = h("span", { class: "drive-chip-dot", "aria-hidden": "true" });
  const text = h("span", { class: "drive-chip-text" });
  const button = h("button", { type: "button", class: "small-btn" }) as HTMLButtonElement;
  const error = h("span", { class: "small warn-text drive-chip-error", role: "status" });
  const el = h("div", { class: "drive-chip", "data-state": "checking" }, dot, text, button, error);
  let generation = 0;

  const show = (state: ChipState, label: string, action: string, run: () => Promise<unknown>) => {
    el.dataset.state = state;
    text.textContent = label;
    button.textContent = action;
    button.hidden = !action;
    button.onclick = async () => {
      button.disabled = true;
      error.textContent = "";
      try {
        await run();
        opts.changed?.();
      } catch (e) {
        error.textContent = e instanceof Error ? e.message : String(e);
      } finally {
        button.disabled = false;
        void refresh();
      }
    };
  };

  // Sign-in asks for the identity permission and Google's consent: both need this click.
  const signIn = () => (opts.access === "readonly" ? lib.grantReadonly() : lib.connect());

  async function refresh(): Promise<void> {
    const mine = ++generation;
    const state = await lib.loadState();
    const signedIn = !!state.connected && (opts.access === "file" || !!state.readonly);
    if (!signedIn) {
      show("out", "Not signed in to Google Drive", "Sign in", signIn);
      return;
    }
    show("checking", "Signed in to Google Drive", "", async () => {});
    try {
      const a = await lib.account();
      if (mine !== generation) return;
      show("in", `Signed in as ${a.email ?? a.name ?? "your Google account"}`, "Sign out", () => lib.disconnect());
    } catch {
      // The token is gone (revoked, expired, Chrome signed out): the library still says connected.
      if (mine !== generation) return;
      show("expired", "Google sign-in expired", "Sign in again", signIn);
    }
  }

  lib.onStateChange(() => void refresh());
  void refresh();
  return { el, refresh };
}
