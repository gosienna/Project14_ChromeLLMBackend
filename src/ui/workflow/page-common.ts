// Parts shared by the workflow tab (page.ts) and a block's own tab (block-view.ts): the I/O cards'
// host, the backend fallback, and the "Ask first" tool prompt shown over the page.

import { h } from "../dom";
import type { BackendOption } from "../llm-client";
import type { IoCardHost } from "./io-card";
import { resolveFile, setVar, type Workflow } from "./model";
import { getFileBlob } from "./store";

/** The backend the user last picked in the playground, else the first one set up. */
export function fallbackBackend(backends: BackendOption[]): string {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("playground.backend");
  } catch {
    /* storage unavailable */
  }
  // Never a provider that is switched off (the chat lists those too, to set them up).
  const on = backends.filter((o) => !o[3]);
  return on.some(([b]) => b === saved) ? saved! : (on[0]?.[0] ?? "local");
}

/** I/O cards edit variables and show files of the workflow `wf()` returns. */
export function cardHost(wf: () => Workflow, commit: () => void): IoCardHost {
  /** Object URLs of file bytes, by `${id}:${updatedAt}`. */
  const urls = new Map<string, string>();
  return {
    wf,
    set: (s, name, value) => {
      setVar(wf(), s, name, value);
      commit();
    },
    fileUrl: async (s, name) => {
      const found = resolveFile(wf(), s, name);
      if (!found) return null;
      const key = `${found.file.id}:${found.file.updatedAt}`;
      const have = urls.get(key);
      if (have) return have;
      const blob = await getFileBlob(wf().id, found.file.id);
      if (!blob) return null;
      const url = URL.createObjectURL(blob);
      urls.set(key, url);
      return url;
    },
  };
}

/** "Block … wants to run <tool>": Run / Deny, over the page. */
export function confirmModal(name: string, args: Record<string, unknown>, who: string): Promise<boolean> {
  return new Promise((resolve) => {
    const answer = (ok: boolean) => {
      overlay.remove();
      resolve(ok);
    };
    const overlay = h("div", { class: "wf-modal", role: "dialog", "aria-modal": "true", "aria-label": "Allow a tool" },
      h("div", { class: "card stack wf-modal-box" },
        h("p", {}, `Block “${who}” wants to run `, h("code", {}, name)),
        h("pre", { class: "pg-tool-args" }, JSON.stringify(args, null, 2)),
        h("div", { class: "row" },
          h("button", { type: "button", class: "primary", onclick: () => answer(true) }, "Run"),
          h("button", { type: "button", onclick: () => answer(false) }, "Deny"))));
    document.body.append(overlay);
  });
}

/**
 * The extension's own question when the workflow chat asks to switch a page block on. Everything it
 * states comes from the block (title, patterns, the sites Chrome will ask about); the assistant's
 * reason is shown as its words. "Allow" asks Chrome for access from that click.
 */
export function pageAccessModal(o: { title: string; matches: string[]; origins: string[]; reason?: string; byUser?: boolean }): Promise<"granted" | "no-access" | "declined"> {
  return new Promise((resolve) => {
    const answer = (r: "granted" | "no-access" | "declined") => {
      overlay.remove();
      resolve(r);
    };
    const allow = () => {
      allowBtn.disabled = true;
      // Called straight from the click: Chrome shows its permission prompt only for a user gesture.
      chrome.permissions.request({ origins: o.origins }).then((ok) => answer(ok ? "granted" : "no-access"), () => answer("no-access"));
    };
    const allowBtn = h("button", { type: "button", class: "primary", onclick: allow }, "Allow and switch on");
    const asks = o.byUser ? "This block runs on web pages and is off. Switch on " : "The app chat asks to switch on ";
    const overlay = h("div", { class: "wf-modal", role: "dialog", "aria-modal": "true", "aria-label": "Switch on a page block" },
      h("div", { class: "card stack wf-modal-box" },
        h("p", {}, h("strong", {}, "Switch on a page block?")),
        o.matches.length
          ? h("p", {}, asks, h("strong", {}, `“${o.title}”`), ". It would start by itself on pages matching:")
          : h("p", {}, asks, h("strong", {}, `“${o.title}”`), " on ", h("strong", { class: "warn-text" }, "every website"), " you visit (it has no URL patterns)."),
        o.matches.length ? h("ul", { class: "small" }, ...o.matches.map((m) => h("li", {}, h("code", {}, m)))) : "",
        o.reason ? h("p", { class: "small muted" }, "The assistant says: ", h("em", {}, `“${o.reason}”`)) : "",
        h("p", { class: "small" }, "On those pages it can read the content (never password fields), fill in and click, and show its own panel; what it adds goes when it stops. ", o.matches.length ? `Chrome will ask you for access to: ${o.origins.join(", ")}.` : "Chrome will ask you for access to all websites."),
        h("p", { class: "small muted" }, "Only you can switch on Active on pages. Chat can’t. You can turn it off anytime in the block’s settings."),
        h("div", { class: "row" },
          allowBtn,
          h("button", { type: "button", onclick: () => answer("declined") }, "Not now"))));
    document.body.append(overlay);
    allowBtn.focus();
  });
}
