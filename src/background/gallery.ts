// The public workflow gallery's handoff (docs/index.html on GitHub Pages; shared/gallery.ts has
// the rules). The only website that can message the extension, through externally_connectable:
// it may ask whether the extension is installed, and hand over the address of one of its own
// workflow files. The extension opens My apps in a new tab, which downloads the file and shows the
// install review; nothing runs until the user installs it there.

import { galleryConfig, parseGalleryMessage, underGallery } from "../shared/gallery";

/** One open per this many ms, so a page can't flood the user with tabs. */
const OPEN_GAP_MS = 2000;
let lastOpen = 0;

export function installGallery(): void {
  const cfg = galleryConfig();
  chrome.runtime.onMessageExternal.addListener((raw, sender, sendResponse) => {
    // Only the gallery's own top-level pages; anyone else gets no answer.
    if (sender.frameId !== 0 || !underGallery(sender.url, cfg) || (sender.origin && sender.origin !== cfg.origin)) return;
    const msg = parseGalleryMessage(raw, cfg);
    if (!msg) {
      sendResponse({ ok: false, error: "Unknown request" });
      return;
    }
    if (msg.type === "ping") {
      sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
      return;
    }
    const now = Date.now();
    if (now - lastOpen < OPEN_GAP_MS) {
      sendResponse({ ok: false, error: "Busy: try again in a moment" });
      return;
    }
    lastOpen = now;
    const tab = sender.tab;
    chrome.tabs
      .create({
        url: chrome.runtime.getURL(`ui/apps.html?add=${encodeURIComponent(msg.url)}`),
        ...(tab ? { windowId: tab.windowId, index: tab.index + 1 } : {}),
      })
      .then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return true;
  });
}
