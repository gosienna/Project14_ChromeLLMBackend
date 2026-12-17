// Page blocks in the service worker (shared/page-blocks.ts has the pure parts):
// - Registration: the overlay content script (page-overlay.js, isolated world) is registered for the
//   URL patterns of the user's page blocks that have a host permission, read from the index the
//   workflow pages write (titles, patterns, surfaces; never code). Open matching tabs get it too.
// - Tokens: the overlay asks which blocks run on its page; the answer is matched against the URL
//   Chrome reports for the sender (never a URL from the message), with a one-time token per block.
//   The block's frame (ui/page-block.html, framed by the overlay) redeems the token from the same
//   tab. A site that frames ui/page-block.html itself has no token and gets nothing.

import { getWorkflow, saveMerged, syncPageIndex } from "../ui/workflow/store";
import { indexPatterns, isExtensionPage, PAGE_INDEX_KEY, pageMatches, parseIndex, parsePageBlockMessage, permissionOrigins, scriptMatches, TokenBook, type PageBlockEntry, type QueryReply, type RedeemReply, type TokenGrant } from "../shared/page-blocks";

const SCRIPT_ID = "pb-overlay";
const OVERLAY_JS = "page-overlay.js";
const TOKENS_KEY = "pageBlockTokens";

async function readIndex(): Promise<PageBlockEntry[]> {
  return parseIndex((await chrome.storage.local.get(PAGE_INDEX_KEY))[PAGE_INDEX_KEY]);
}

const granted = (pattern: string) => chrome.permissions.contains({ origins: permissionOrigins([pattern]) }).catch(() => false);

let chain: Promise<unknown> = Promise.resolve();

/** Register the overlay for exactly the patterns of active page blocks with a host permission. Serialized. */
export function syncPageBlockScripts(): Promise<string[]> {
  const run = chain.then(doSync, doSync);
  chain = run.catch(() => {});
  return run;
}

async function doSync(): Promise<string[]> {
  const patterns = indexPatterns(await readIndex());
  const ok = await Promise.all(patterns.map(granted));
  const matches = scriptMatches(patterns.filter((_, i) => ok[i]));
  const [existing] = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (!matches.length) {
    if (existing) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    return [];
  }
  const script: chrome.scripting.RegisteredContentScript = { id: SCRIPT_ID, js: [OVERLAY_JS], matches, runAt: "document_idle", allFrames: false, persistAcrossSessions: true, world: "ISOLATED" };
  const before = new Set(existing?.matches ?? []);
  if (!existing) await chrome.scripting.registerContentScripts([script]);
  else if (JSON.stringify([...before].sort()) !== JSON.stringify(matches)) await chrome.scripting.updateContentScripts([script]);
  // Tabs already open on newly covered pages get the overlay now (it ignores a second injection).
  const added = matches.filter((m) => !before.has(m));
  if (added.length) {
    const tabs = await chrome.tabs.query({ url: added }).catch(() => []);
    for (const t of tabs) if (t.id !== undefined) void chrome.scripting.executeScript({ target: { tabId: t.id }, files: [OVERLAY_JS] }).catch(() => {});
  }
  return matches;
}

// ---- Tokens -----------------------------------------------------------------------

async function tokenBook(): Promise<TokenBook> {
  const state = (await chrome.storage.session.get(TOKENS_KEY))[TOKENS_KEY] as Record<string, TokenGrant> | undefined;
  return new TokenBook(state ?? {});
}

const saveTokens = (book: TokenBook) => chrome.storage.session.set({ [TOKENS_KEY]: book.state });

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let tokenChain: Promise<unknown> = Promise.resolve();
/** Token reads and writes one at a time (the worker may get several messages at once). */
function withTokens<T>(fn: (book: TokenBook) => T | Promise<T>): Promise<T> {
  const run = tokenChain.then(async () => {
    const book = await tokenBook();
    const out = await fn(book);
    await saveTokens(book);
    return out;
  });
  tokenChain = run.catch(() => {});
  return run;
}

/** The page blocks for the overlay on a tab, each with a fresh one-time token. */
async function query(sender: chrome.runtime.MessageSender): Promise<QueryReply> {
  const tabId = sender.tab?.id;
  const url = sender.url;
  // The overlay runs in a page's top frame; anything else (an extension page, a subframe) gets nothing.
  if (tabId === undefined || sender.frameId !== 0 || !url || !/^https?:/i.test(url)) return { blocks: [] };
  const entries = (await readIndex()).filter((e) => pageMatches({ matches: e.matches }, url));
  if (!entries.length) return { blocks: [] };
  return withTokens((book) => ({ blocks: entries.map((e) => ({ ...e, token: book.issue({ tabId, wf: e.wf, block: e.block, url }, newToken()) })) }));
}

/** The block's frame redeems its token: only ui/page-block.html, framed in the tab it was issued for. */
async function redeem(sender: chrome.runtime.MessageSender, token: string): Promise<RedeemReply> {
  if (!isExtensionPage(sender.url, "/ui/page-block.html", chrome.runtime.id) || sender.frameId === 0 || sender.tab?.id === undefined) return { ok: false, error: "Not a page-block frame" };
  const grant = await withTokens((book) => book.redeem(token, sender.tab!.id));
  if (!grant) return { ok: false, error: "This block's start link expired or isn't for this tab: reload the page" };
  // Still an active page block for that page?
  const entry = (await readIndex()).find((e) => e.wf === grant.wf && e.block === grant.block);
  if (!entry || !pageMatches({ matches: entry.matches }, grant.url)) return { ok: false, error: "This block no longer runs on this page" };
  return { ok: true, wf: grant.wf, block: grant.block, tabId: grant.tabId, url: grant.url };
}

/**
 * Switch a page block off (the user's ✕ on its badge, or Turn off in the side panel), so it no
 * longer starts on reloads or new URLs anywhere until they switch it on again in its settings.
 * Off is the safe direction; still, the overlay may only switch off a block that runs on the page
 * it is on (matched against the URL Chrome reports), and extension pages any block.
 */
async function switchOff(sender: chrome.runtime.MessageSender, wf: string, block: string): Promise<{ ok: boolean; error?: string }> {
  const fromExtension = !!sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`);
  const fromOverlay = !fromExtension && sender.tab?.id !== undefined && sender.frameId === 0 && !!sender.url && /^https?:/i.test(sender.url);
  if (!fromExtension && !fromOverlay) return { ok: false, error: "Not allowed" };
  if (fromOverlay) {
    const entry = (await readIndex()).find((e) => e.wf === wf && e.block === block);
    if (!entry || !pageMatches({ matches: entry.matches }, sender.url!)) return { ok: false, error: "That block doesn't run on this page" };
  }
  const base = await getWorkflow(wf);
  const b = base?.blocks.find((x) => x.id === block);
  if (!base || !b) return { ok: false, error: "No such block" };
  if (b.page?.enabled) {
    const local = structuredClone(base);
    delete local.blocks.find((x) => x.id === block)!.page!.enabled;
    await saveMerged(base, local);
  }
  // The index (and so the overlay's registration and matching) drops it before we answer.
  await syncPageIndex();
  return { ok: true };
}

// ---- Wiring ---------------------------------------------------------------------------

export function installPageBlocks() {
  chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return;
    const msg = parsePageBlockMessage(raw);
    if (!msg) return;
    const p = msg.type === "page-blocks:query" ? query(sender) : msg.type === "page-blocks:off" ? switchOff(sender, msg.wf, msg.block) : redeem(sender, msg.token);
    p.then(sendResponse, (e) => sendResponse(msg.type === "page-blocks:query" ? { blocks: [] } : { ok: false, error: String(e?.message ?? e) }));
    return true;
  });
  chrome.tabs.onRemoved.addListener((tabId) => void withTokens((book) => book.dropTab(tabId)));
  chrome.runtime.onInstalled.addListener(() => void syncPageBlockScripts());
  chrome.runtime.onStartup.addListener(() => void syncPageBlockScripts());
  chrome.permissions.onAdded.addListener(() => void syncPageBlockScripts());
  chrome.permissions.onRemoved.addListener(() => void syncPageBlockScripts());
  let timer: ReturnType<typeof setTimeout> | undefined;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(PAGE_INDEX_KEY in changes)) return;
    clearTimeout(timer);
    timer = setTimeout(() => void syncPageBlockScripts(), 100);
  });
}
