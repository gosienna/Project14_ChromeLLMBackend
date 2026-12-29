# Drag the chat input taller from its top-right corner

## Context
The chat message box resizes with the browser's own textarea handle, fixed at the bottom-right corner. The box sits at the bottom of the window, so there is almost no room to drag down. CSS can't move that handle, so we replace it with our own at the top-right corner: drag up to grow, down to shrink.

All the chats share one `Composer` (`src/ui/chat/composer.ts`), so one change covers Chat (Model and Agent) and an app's chat in Build (Model and Agent). Other textareas keep the browser's handle.

## Changes

**`src/ui/chat/composer.ts`**
- Wrap the textarea in `div.pg-input` and add a grip, `div.pg-input-grip` (`role="separator"`, `aria-orientation="horizontal"`, focusable, label "Resize the input box", tooltip "Drag up for more room; double-click to reset"). The label avoids the word "Message", so tests that find the box by label still match only the textarea.
- Drag with pointer capture, the same pattern as `startResize` in `src/ui/workflow/panel.ts`: new height = start height + (start Y − current Y). End on `pointerup` / `pointercancel`.
- Limits: at least 44 px (about one line), at most half the window height, so the conversation and Send stay visible.
- Double-click returns to the default 3 rows. Arrow Up / Down on the focused grip resize by 20 px.
- The height stays after sending and lasts until the page reloads; it isn't saved.

**`src/ui/style.css`** (next to `.pg-composer textarea`)
- `.pg-input { position: relative; }`
- `.pg-composer textarea`: `resize: none; display: block; min-height: 44px; max-height: 50vh`, with extra right padding so text doesn't run under the grip.
- `.pg-input-grip`: absolute at the top right, about 18 px hit area, small diagonal corner lines in `--muted`, accent on hover and focus, `cursor: ns-resize`, `touch-action: none`. Offset it left of the textarea's scrollbar so the two don't overlap when the text is long.

**`e2e/playground.spec.ts`**: a new test that drags the grip up 100 px and checks that the box is about 100 px taller with its bottom edge in place, that a very long drag stops at half the window, and that double-click resets it.

**`docs/STATUS.md`**: one line under the Playground section. The design figures don't show this, so they stay as they are.

As `CLAUDE.md` asks, first copy this plan into `docs/` with the time prefix.

## Verification
1. `npm run typecheck` and `npm test`.
2. `npm run test:e2e` (at least `playground`, `workflow` and `agent-view` specs).
3. Screenshots of the box in Chat and in an app's chat, at side-panel width, in light and dark, with short and with long scrolling text: the grip is visible at the top right and clear of text and scrollbar.
