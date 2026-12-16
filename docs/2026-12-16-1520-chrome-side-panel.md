# Move the extension UI into Chrome's side panel

## Context
Right now, clicking the toolbar icon opens a popup (`ui/popup.html`), and the playground, workflows and settings each open a new tab. The user wants all of it in Chrome's side panel next to the page they're browsing. Decisions already made:
- **Everything goes in the side panel:** Site, Playground, Workflows (the list and the canvas) and Settings. Each view has an "Open in tab" button. A block's own tab stays a real browser tab.
- **Add the `sidePanel` permission** as a required permission. It shows no install warning, so the update doesn't disable the extension. Note this exception in CLAUDE.md.

Naming: the workflow canvas already has its own in-page "side panel" (`panel.ts`, App tab, run location). In docs and code, Chrome's panel is called the **Chrome side panel** (or "side bar") to keep the two apart.

## Approach: one shell page that holds each view in an iframe

### 1. Manifest and background
- `src/manifest.json`: add `"sidePanel"` to `permissions`, add `"side_panel": { "default_path": "ui/sidepanel.html" }`, and remove `action.default_popup`. Keep `options_ui` so chrome://extensions → Options still opens a tab. `minimum_chrome_version` 116 already covers `openPanelOnActionClick`.
- `src/background/` (worker entry, next to the other startup code): at top level, call `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })` so it runs again on every worker start.

### 2. Shell: `src/ui/sidepanel.html` + `src/ui/sidepanel.ts` (new)
- A top nav with Site · Playground · Workflows · Settings, a spacer, and "Open in tab ↗".
- Each view is an `<iframe>` with `?panel=1`, created the first time it's opened and then **kept alive but hidden**, so a playground chat or a running workflow survives tab switches. The URLs are `site.html`, `playground.html`, `workflows.html` and `options.html`.
- "Open in tab" opens the active iframe's current URL with `panel` removed. Inside the Workflows frame that is a `workflow.html?id=…` URL.
- Remember the last view in `sessionStorage`. Same-origin frames are fine under COEP `require-corp`.
- Add both files to `scripts/build.mjs` (entry point and HTML copy list).

### 3. Embedded mode for existing pages
- New helper `src/ui/embed.ts`: `inPanel()` (true when `?panel=1` is in the URL), and `panelHref(url)`, which keeps `panel=1` on links that stay inside the frame.
- When embedded, `modes.ts` `modeTabs()` and the "Settings" header links in `playground.ts`, `workflows.ts` and `workflow/page.ts` are hidden, because the shell nav replaces them.
- `workflows.ts` `openWorkflow`: when embedded, open the workflow in the same frame (`location.href = workflow.html?id=…&panel=1`) instead of `chrome.tabs.create`. `workflow/page.ts` then shows a "← Workflows" back link when embedded.
- **Expand button (workflow canvas, embedded only):** "⤢ Open in window". Chrome has no API to widen the side panel, so this button moves the workflow into a new, almost screen-sized browser window instead:
  - It runs `await sync.flush()`, then `chrome.windows.create({ url: workflow.html?id=…, type: "normal", left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight, focused: true })`.
  - It then sends the panel frame back to the workflow list, so the canvas doesn't stay open in two places.
  - Blocks running on the canvas restart in the window: their locks are released when the panel page unloads (`presence.ts`). This is the same rule as moving a block to or from its own tab.
  - The shell's "Open in tab" does the same with a tab.
- Block tabs (`presence.ts`, `block-view.ts`, `runtime.ts` `api.tabs`) stay unchanged and keep using real tabs.

### 4. Site view (replaces the popup)
- Rename `popup.html`/`popup.ts` to `site.html`/`site.ts` and update the build list.
- Remove the `window.close()` calls and the three "Open …" buttons, which the shell nav replaces. After "Enable on this site", reload the tab and re-render.
- Re-render when the active tab or its URL changes: `chrome.tabs.onActivated`, and `chrome.tabs.onUpdated` for the active tab when `url`/`status` changes, filtered to this window (`chrome.windows.getCurrent`). Replace the `location.reload()` calls with a `render()` function.
- `chrome.permissions.request` must still run directly inside the click handler. Check during verification that it works from a frame in the side panel.

### 5. Router: accept the playground port without a tab
`src/background/router.ts:192` requires `sender.tab?.id`, but side panel pages have no tab. Change the check so that:
- the sender is still checked (`sender.id === chrome.runtime.id`, `sender.origin === PLAYGROUND_ORIGIN`, URL prefix in `EXTENSION_UI_URLS`; the `?panel=1` query still matches `startsWith`),
- and `tabId` becomes `sender.tab?.id ?? -1`.

For playground connections, `tabId` is only used for once-grants (`consent.ts`), which don't apply to them. Add a short comment explaining why.

### 6. Narrow layout (`src/ui/style.css`)
- Workflow: the `@media (max-width: 900px)` stacking already exists. Check the canvas toolbar and node cards at about 400px.
- Playground: add a narrow rule so the tools/raw side column stacks under the chat, and the header row wraps.
- Options: let its sections wrap and its tables scroll horizontally.
- Shell: compact nav styling.

### 7. Tests, docs, figures
- `e2e/playground.spec.ts` mentions the popup: update it to `site.html`. Add an e2e test that loads `ui/sidepanel.html` as a page, switches views, and checks that the playground port connects from the embedded frame.
- Add a unit or e2e check that the router still rejects `llm-playground` from other extension URLs.
- CLAUDE.md: update the Layout entry (`sidepanel.ts`, `site.ts`, `embed.ts`; popup removed), and in Rules note the playground port accepting no tab and the `sidePanel` permission exception. Update the README's UI section. Update `docs/STATUS.md`.
- Update `docs/architecture.svg` (the UI part: popup → Chrome side panel shell with view frames). Check whether `docs/workflow-mode.svg` shows where the canvas page lives, and add "tab or Chrome side panel" if it does. Re-render each edited figure with headless Chrome `--screenshot` and check for text overflow or overlap.
- Copy this plan to `docs/<date>-…md` before starting the work (CLAUDE.md rule).

## Verification
- Run `npm run typecheck`, `npm test` and `npm run test:e2e` (the router and UI pages changed).
- Manual check with `npm run build`, loaded unpacked:
  - Clicking the icon opens the side panel.
  - Site view tracks tab switches, and Enable/Revoke work (including the permission prompt from the panel).
  - A playground chat streams, and the browser tools act on the page next to the panel.
  - Workflows list → open a workflow inside the panel → run a block on the canvas → switch to Settings and back, and the block is still running.
  - "Open in tab" works for each view.
  - On an open workflow, "Open in window" opens a window the size of the screen showing the same workflow, the panel goes back to the list, and a block that was running there starts again in the window.
  - Take screenshots at about 400px width to check the layout.
