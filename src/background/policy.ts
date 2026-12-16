// Model-gate policy: decides what a request from an origin may do given its consent state.
// Pure logic so the rules can be unit-tested; router.ts supplies the inputs.

import type { PageRequestKind, PageResponseKind } from "../shared/protocol";
import type { SiteConfig } from "../shared/settings";

export type Gate =
  | { action: "allow" }
  /** Show the consent dialog, then allow or deny. */
  | { action: "ask" }
  | { action: "deny"; name: "NotAllowedError"; message: string };

export interface GateInput {
  kind: PageRequestKind;
  site: SiteConfig | undefined;
  /** Browser gate: the origin holds a granted host permission. */
  permitted: boolean;
  /** An "Allow once" grant exists for this origin and tab. */
  onceGrant: boolean;
  /** Tab visibility as observed by the content script. */
  visible: boolean;
  /** module-call only: what the site was granted for the called tool's module (router lookup). */
  moduleTool?: { enabled: boolean; isCode: boolean; codeAllowed: boolean };
}

const deny = (message: string): Gate => ({ action: "deny", name: "NotAllowedError", message });

export function gate({ kind, site, permitted, onceGrant, visible, moduleTool }: GateInput): Gate {
  // Tool results answer a prompt that already passed this gate, like abort and destroy.
  if (kind === "abort" || kind === "destroy" || kind === "tool-result") return { action: "allow" };
  if (!permitted || !site) return deny("This site is not enabled for the local model");
  // Discovery calls never prompt; availability() reports consent state itself.
  // module-tools lists only what the user enabled for this site; the router answers it.
  if (kind === "availability" || kind === "params" || kind === "info" || kind === "models" || kind === "module-tools") return { action: "allow" };
  if (site.consent === "deny") return deny("The user denied this site access to the model");

  // Search spends the user's Tavily credits or opens a Google window, so it needs its own switch.
  // fetch-image downloads what search found, so it rides on the same switch.
  if ((kind === "search" || kind === "fetch-image") && site.webSearch !== true) return deny("Web search is not enabled for this site (extension options → Sites)");

  // Module tools run code in the extension's sandbox, so each module is switched on per site, and
  // its code tool (model-written code against the library) separately.
  if (kind === "module-call") {
    if (!moduleTool?.enabled) return deny("This module's tools are not enabled for this site (extension → Modules, or options → Sites)");
    if (moduleTool.isCode && !moduleTool.codeAllowed) return deny("This module's code tool is not enabled for this site");
  }

  const always = site.consent === "always";
  if (always) return { action: "allow" };
  if (!visible) return deny("Background tabs may not use the model without \"Always\" consent");
  if (onceGrant) return { action: "allow" };
  return kind === "create" ? { action: "ask" } : deny("No consent for this site; call LanguageModel.create() first");
}

/** What availability() reports before the backend is consulted, or null to ask the backend. */
export function consentAvailability(site: SiteConfig | undefined, permitted: boolean, onceGrant: boolean): "unavailable" | "downloadable" | null {
  if (!permitted || !site || site.consent === "deny") return "unavailable";
  if (site.consent === "always" || onceGrant) return null;
  return "downloadable";
}

/**
 * Pages get the model's answer, as the Prompt API defines it, plus a reasoning model's thinking
 * when the page opted in with create({ reasoning: true }). Raw request/response traces and tool
 * calls in progress (`tool-input`), live token counts (`usage`) and the tool-round countdown and
 * limit (`tool-round`, `tool-limit`) go to the extension's own UI and nowhere else.
 */
export function deliversTo(kind: PageResponseKind, toPlayground: boolean, wantsReasoning = false): boolean {
  if (toPlayground) return true;
  if (kind === "trace" || kind === "tool-input" || kind === "usage" || kind === "tool-round" || kind === "tool-limit") return false;
  return kind !== "reasoning" || wantsReasoning;
}
