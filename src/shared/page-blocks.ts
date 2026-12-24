// Page blocks: workflow blocks that run on web pages (location "page"). Pure parts shared by the
// workflow pages (store.ts writes the index), the service worker (registration and the router's
// one-time tokens), the overlay content script and the block's frame page:
// - URL match patterns (Chrome's syntax, http/https only) and matching;
// - surface geometry checks (where the block's frame sits on the page);
// - the index entry the worker reads (never code) and the messages around it;
// - one-time tokens binding a frame to the tab and block they were issued for;
// - the sanitizer's rules for HTML a block inserts into a page (the DOM walk is in the overlay).

import type { PageConfig, SurfaceGeometry } from "../ui/workflow/model";

// ---- URL patterns --------------------------------------------------------------------

const PATTERN = /^(https?|\*):\/\/(\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::(\d{1,5}|\*))?(\/.*)$/i;
export const MAX_PATTERNS = 20;
const MAX_PATTERN_LENGTH = 500;

/** Why `p` isn't a usable page pattern, or null when it is. */
export function patternError(p: unknown): string | null {
  if (typeof p !== "string" || !p.trim()) return "a pattern is a non-empty string";
  if (p.length > MAX_PATTERN_LENGTH) return `a pattern is at most ${MAX_PATTERN_LENGTH} characters`;
  if (!PATTERN.test(p)) return `"${p}" is not a URL pattern like https://example.com/* or https://*.example.com/orders/*`;
  return null;
}

const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

/** Does `url` match the pattern? Ports: none or * match any; the hash is ignored. */
export function matchPattern(pattern: string, url: string): boolean {
  const m = PATTERN.exec(pattern);
  if (!m) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const [, scheme, host, port, path] = m;
  const proto = u.protocol.slice(0, -1);
  if (proto !== "http" && proto !== "https") return false;
  if (scheme !== "*" && scheme.toLowerCase() !== proto) return false;
  const h = host.toLowerCase();
  const uh = u.hostname.toLowerCase();
  if (h !== "*") {
    if (h.startsWith("*.")) {
      const base = h.slice(2);
      if (uh !== base && !uh.endsWith(`.${base}`)) return false;
    } else if (uh !== h) return false;
  }
  if (port && port !== "*" && (u.port || (proto === "https" ? "443" : "80")) !== port) return false;
  const re = new RegExp(`^${path.split("*").map(escape).join(".*")}$`);
  return re.test(u.pathname + u.search);
}

/** A page block without URL patterns runs on every website (http and https). */
export const ALL_SITES: readonly string[] = ["https://*/*", "http://*/*"];

/** The patterns a page block actually uses: its own, or every website when it has none. */
export const effectiveMatches = (matches: readonly string[]): string[] => (matches.length ? [...matches] : [...ALL_SITES]);

/** For people: the patterns, or "every website". */
export const describeMatches = (matches: readonly string[]): string => (matches.length ? matches.join(", ") : "every website");

export const pageMatches = (cfg: PageConfig | undefined, url: string): boolean => !!cfg && effectiveMatches(cfg.matches).some((p) => matchPattern(p, url));

/** The host permissions a set of patterns needs (scheme and host; the path doesn't count). */
export function permissionOrigins(patterns: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of patterns) {
    const m = PATTERN.exec(p);
    if (!m) continue;
    const schemes = m[1] === "*" ? ["http", "https"] : [m[1].toLowerCase()];
    for (const s of schemes) out.add(`${s}://${m[2].toLowerCase()}/*`);
  }
  return [...out].sort();
}

/** Content-script match patterns for patterns (Chrome ignores ports in them; the router matches exactly). */
export function scriptMatches(patterns: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of patterns) {
    const m = PATTERN.exec(p);
    if (m) out.add(`${m[1].toLowerCase()}://${m[2].toLowerCase()}${m[4]}`);
  }
  return [...out].sort();
}

/**
 * Is `url` this extension's page at `path` (e.g. "/ui/page-block.html")? Compared by id and path:
 * a resource with use_dynamic_url has two URLs (getURL gives the dynamic one, a frame may report
 * the static one), so prefixes don't work. The caller also checks sender.id.
 */
export function isExtensionPage(url: string | undefined, path: string, extId: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "chrome-extension:" && u.pathname === path && (u.host === extId || /^[0-9a-f-]{36}$/.test(u.host));
  } catch {
    return false;
  }
}

// ---- Geometry --------------------------------------------------------------------------

const LENGTH = /^(0|-?\d{1,5}(\.\d{1,3})?(px|%|vh|vw))$/;
const SIDES = new Set(["after", "before", "inline", "overlay"]);
export const DEFAULT_SURFACE: Required<Pick<SurfaceGeometry, "place">> = { place: { right: "16px", bottom: "16px", width: "360px", height: "480px" } };

/** A checked copy of surface geometry (from a block, the LLM or an import); throws on a bad field. */
export function checkGeometry(x: unknown, at = "surface"): SurfaceGeometry {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error(`${at} must be an object`);
  const g = x as Record<string, unknown>;
  const out: SurfaceGeometry = {};
  for (const k of Object.keys(g)) if (!["place", "anchor", "drag", "z", "hidden"].includes(k)) throw new Error(`${at}.${k} is not a surface field (place, anchor, drag, z, hidden)`);
  if (g.place !== undefined) {
    if (!g.place || typeof g.place !== "object") throw new Error(`${at}.place must be an object`);
    const place: NonNullable<SurfaceGeometry["place"]> = {};
    for (const [k, v] of Object.entries(g.place as Record<string, unknown>)) {
      if (!["top", "right", "bottom", "left", "width", "height"].includes(k)) throw new Error(`${at}.place.${k} is not top, right, bottom, left, width or height`);
      const s = typeof v === "number" ? `${v}px` : v;
      if (typeof s !== "string" || !LENGTH.test(s)) throw new Error(`${at}.place.${k} must be a length like 16px, 50%, 80vh`);
      place[k as keyof typeof place] = s;
    }
    out.place = place;
  }
  if (g.anchor !== undefined) {
    const a = g.anchor as Record<string, unknown>;
    if (!a || typeof a !== "object" || typeof a.selector !== "string" || !a.selector.trim() || a.selector.length > 500) throw new Error(`${at}.anchor needs a selector`);
    if (a.side !== undefined && !SIDES.has(a.side as string)) throw new Error(`${at}.anchor.side is after, before, inline or overlay`);
    if (a.offset !== undefined && (typeof a.offset !== "number" || !Number.isFinite(a.offset) || Math.abs(a.offset) > 2000)) throw new Error(`${at}.anchor.offset is a number of px`);
    out.anchor = { selector: a.selector, ...(a.side ? { side: a.side as "after" } : {}), ...(a.offset !== undefined ? { offset: a.offset as number } : {}) };
  }
  if (g.drag !== undefined) {
    if (typeof g.drag !== "boolean") throw new Error(`${at}.drag is true or false`);
    out.drag = g.drag;
  }
  if (g.z !== undefined) {
    if (!Number.isInteger(g.z) || (g.z as number) < 0 || (g.z as number) > 1000) throw new Error(`${at}.z is an integer from 0 to 1000`);
    out.z = g.z as number;
  }
  if (g.hidden !== undefined) {
    if (typeof g.hidden !== "boolean") throw new Error(`${at}.hidden is true or false`);
    out.hidden = g.hidden;
  }
  return out;
}

/** A checked page config (block_update, imports); throws with what is wrong. */
export function checkPageConfig(x: unknown, at = "page"): PageConfig {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error(`${at} must be an object`);
  const c = x as Record<string, unknown>;
  if (!Array.isArray(c.matches) || c.matches.length > MAX_PATTERNS) throw new Error(`${at}.matches is a list of at most ${MAX_PATTERNS} URL patterns`);
  for (const p of c.matches) {
    const err = patternError(p);
    if (err) throw new Error(`${at}.matches: ${err}`);
  }
  if (c.start !== undefined && c.start !== "auto" && c.start !== "button") throw new Error(`${at}.start is "auto" or "button"`);
  return {
    matches: [...new Set(c.matches as string[])],
    ...(c.start ? { start: c.start as "auto" | "button" } : {}),
    ...(c.surface !== undefined ? { surface: checkGeometry(c.surface, `${at}.surface`) } : {}),
  };
}

// ---- The index the worker reads -------------------------------------------------------------

/** One page block, as the worker and the overlay see it: no code, no variables. */
export interface PageBlockEntry {
  wf: string;
  block: string;
  title: string;
  matches: string[];
  start: "auto" | "button";
  surface?: SurfaceGeometry;
}

export const PAGE_INDEX_KEY = "pageBlocks";

/** The stored index, checked (anything malformed is dropped). */
export function parseIndex(x: unknown): PageBlockEntry[] {
  if (!Array.isArray(x)) return [];
  const out: PageBlockEntry[] = [];
  for (const e of x) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    if (typeof r.wf !== "string" || typeof r.block !== "string" || typeof r.title !== "string" || !Array.isArray(r.matches)) continue;
    const matches = r.matches.filter((p): p is string => patternError(p) === null);
    if (!matches.length) continue;
    let surface: SurfaceGeometry | undefined;
    try {
      surface = r.surface === undefined ? undefined : checkGeometry(r.surface);
    } catch {
      surface = undefined;
    }
    out.push({ wf: r.wf, block: r.block, title: r.title.slice(0, 200), matches, start: r.start === "auto" ? "auto" : "button", ...(surface ? { surface } : {}) });
  }
  return out;
}

/** Every pattern the index uses. */
export const indexPatterns = (index: readonly PageBlockEntry[]): string[] => [...new Set(index.flatMap((e) => e.matches))].sort();

// ---- One-time tokens -------------------------------------------------------------------------

export const TOKEN_TTL_MS = 2 * 60_000;

export interface TokenGrant {
  tabId: number;
  wf: string;
  block: string;
  url: string;
  expires: number;
}

/**
 * Tokens the router issues to the overlay on a tab (one per matching block) and the block's frame
 * redeems once, from the same tab. State is a plain object, so it can live in storage.session.
 */
export class TokenBook {
  constructor(
    public state: Record<string, TokenGrant> = {},
    private now: () => number = Date.now,
  ) {}

  issue(grant: Omit<TokenGrant, "expires">, token: string): string {
    this.prune();
    this.state[token] = { ...grant, expires: this.now() + TOKEN_TTL_MS };
    return token;
  }

  /** The grant for `token` if it was issued for `tabId` and hasn't expired; it can't be used again. */
  redeem(token: unknown, tabId: number | undefined): TokenGrant | null {
    this.prune();
    if (typeof token !== "string" || !Object.hasOwn(this.state, token)) return null;
    const g = this.state[token];
    delete this.state[token];
    if (tabId === undefined || g.tabId !== tabId) return null;
    return g;
  }

  /** A tab closed or navigated: its unredeemed tokens go. */
  dropTab(tabId: number) {
    for (const [t, g] of Object.entries(this.state)) if (g.tabId === tabId) delete this.state[t];
  }

  private prune() {
    const t = this.now();
    for (const [k, g] of Object.entries(this.state)) if (g.expires <= t) delete this.state[k];
  }
}

// ---- Messages ----------------------------------------------------------------------------------

export type PageBlockMessage =
  | { type: "page-blocks:query" }
  | { type: "page-blocks:redeem"; token: string }
  /** The user's ✕ on a block's badge (or Turn off in the side panel): switch it off for every page. */
  | { type: "page-blocks:off"; wf: string; block: string };

export interface QueryReply {
  blocks: Array<PageBlockEntry & { token: string }>;
}

export interface RedeemReply {
  ok: boolean;
  wf?: string;
  block?: string;
  tabId?: number;
  url?: string;
  error?: string;
}

/** A page-blocks message to the worker, checked strictly (extra fields refused). */
export function parsePageBlockMessage(x: unknown): PageBlockMessage | null {
  if (!x || typeof x !== "object") return null;
  const m = x as Record<string, unknown>;
  const keys = Object.keys(m).sort().join(",");
  if (m.type === "page-blocks:query" && keys === "type") return { type: "page-blocks:query" };
  if (m.type === "page-blocks:redeem" && keys === "token,type" && typeof m.token === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(m.token)) return { type: "page-blocks:redeem", token: m.token };
  const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
  if (m.type === "page-blocks:off" && keys === "block,type,wf" && id(m.wf) && id(m.block)) return { type: "page-blocks:off", wf: m.wf, block: m.block };
  return null;
}

// ---- The sanitizer's rules ------------------------------------------------------------------------

/** Elements a block may insert. Anything else is dropped with its content (script, style…) or unwrapped. */
export const ALLOWED_TAGS = new Set([
  "a", "abbr", "b", "blockquote", "br", "button", "caption", "code", "dd", "del", "details", "div", "dl", "dt", "em",
  "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins", "kbd", "label", "li", "mark",
  "ol", "p", "pre", "q", "s", "samp", "small", "span", "strong", "sub", "summary", "sup", "table", "tbody", "td",
  "tfoot", "th", "thead", "time", "tr", "u", "ul",
]);
/** Dropped together with everything inside them. */
export const DROPPED_TAGS = new Set(["script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "template", "noscript", "link", "meta", "base", "form", "input", "textarea", "select", "option", "svg", "math", "audio", "video", "source", "track", "canvas", "portal", "slot"]);

const ATTRS = new Set(["class", "title", "lang", "dir", "role", "colspan", "rowspan", "alt", "width", "height", "open", "datetime", "cite", "href", "src", "style", "type", "disabled", "tabindex"]);

/**
 * The value to keep for attribute `name` on `tag`, or null to drop it. No event handlers, no
 * script or data URLs, no form targets; `data-*` and `aria-*` stay (blocks find their nodes by them).
 */
export function cleanAttr(tag: string, name: string, value: string): string | null {
  const n = name.toLowerCase();
  if (n.startsWith("on")) return null;
  if (n.startsWith("data-") || n.startsWith("aria-")) return /^[a-z0-9_.:-]+$/.test(n) && value.length <= 2000 ? value : null;
  // Text the user edits in place (a label beside the page's data): plain text only, nothing pasted as HTML.
  if (n === "contenteditable") return value.toLowerCase() === "plaintext-only" ? "plaintext-only" : null;
  if (!ATTRS.has(n)) return null;
  if (n === "href" || n === "src" || n === "cite") {
    const v = value.trim();
    if (!/^https?:\/\//i.test(v) && !(n === "href" && /^#[\w-]*$/.test(v))) return null;
    if (n === "src" && tag !== "img") return null;
    return v;
  }
  if (n === "style") {
    // Inline styles can't run script in Chrome, but url() can load from anywhere and expression()/behaviour are old IE vectors.
    if (/url\s*\(|expression\s*\(|javascript:|behavior|@import/i.test(value)) return null;
    return value.slice(0, 2000);
  }
  if (n === "type") return tag === "button" ? (value === "button" ? "button" : null) : null;
  return value.slice(0, 500);
}

/** CSS a block adds to a page: no imports or remote loads. */
export function cleanCss(css: string): string {
  if (css.length > 50_000) throw new Error("api.page.css takes at most 50 000 characters");
  if (/@import|url\s*\(|expression\s*\(|javascript:|behavior\s*:/i.test(css)) throw new Error("api.page.css can't use @import or url(): style with colors, sizes and layout only");
  return css;
}
