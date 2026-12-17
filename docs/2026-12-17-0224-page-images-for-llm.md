# Page images for the LLM: read from the DOM, re-fetch, or screenshot

## Context
The playground and workflow LLMs can't see images on a web page. Tools only find URLs (`get_page_html`) or save files (`download_file`), and every tool result reaches the model as text ([run.ts:61](src/ui/tools/run.ts#L61)). The user wants all three ways of getting an image, with the LLM choosing one per call:
1. **dom**: canvas `toDataURL` in the page. Exact pixels. Fails on tainted cross-origin images.
2. **fetch**: re-download the `src` from the extension, bypassing CORS through host access. Fails on login-only or hotlinked images, and some elements have no URL.
3. **screenshot**: `captureVisibleTab`, cropped to the element. Captures exactly what's shown, canvas and video included. The tab must be active and the element in view.

Chat tool calls should attach the image to the model's next turn. Scripts (custom tools through `api.callTool`, workflow blocks through `api.tool`) get the image as a data URL, which they can pass to `api.llm({ images })` or `api.files`.

## Tools (built-ins, group `browser`, `needs: PAGES`, no confirm)
In `src/ui/tools/builtin.ts`, implemented in a new `src/ui/tools/page-image.ts`:

- **`list_page_images({ tabId?, visibleOnly?, limit? = 50 })`**: lists `<img>`, `<picture>`, CSS `background-image`, `<canvas>`, `<video>` and inline `<svg>`. For each: `index`, `kind`, `src` (`currentSrc` / background url), `alt`, natural size, on-screen box, `inViewport`, `sameOrigin`, `cors` (has a `crossorigin` attribute), and `suggested`, the method likely to work:
  - same-origin, data:, blob: or canvas → `dom`
  - cross-origin http(s) → `fetch`
  - video, svg, or no URL → `screenshot`

  Each element is tagged `data-llm-image="<n>"` so a later call can point at it by index.
- **`get_page_image({ tabId?, index? | selector? | url?, method? = "auto", maxSize? = 1024, format? })`**:
  - `method: "dom" | "fetch" | "screenshot" | "auto"`.
  - **auto** tries dom → fetch → screenshot, skipping methods that can't apply to that kind of element.
  - With no target and `screenshot`, it returns the whole visible viewport.
  - Returns `{ ok, method, tried: [{ method, error }], kind, src, width, height, mimeType, image }`, where `image` is a `data:` URL. On failure: `{ ok:false, tried, hint }`. The hint names the method to try next. For example, `dom` on a tainted canvas says "SecurityError (cross-origin, tainted canvas) — try fetch or screenshot".
  - Tool descriptions spell out each method's trade-offs, so the model can pick one itself.

### Method details (`page-image.ts`)
- **dom**: `chrome.scripting.executeScript` (ISOLATED world) finds the element and handles it by kind:
  - `img`: waits for `decode()`, draws to a canvas at natural size (scaled down to `maxSize` in the page), calls `toDataURL`.
  - `canvas`: `toDataURL` directly.
  - `video`: draws the current frame.
  - Catches `SecurityError` and reports "tainted".
- **fetch**:
  - http(s): fetched in the extension page with `fetchRemoteImage` ([shared/remote-image.ts](src/shared/remote-image.ts): no cookies, raster types only, 8 MB cap).
  - `blob:`/`data:`: fetched inside the page (MAIN world, the page owns them) and returned as base64.
  - SVG content type: error, with a hint to use screenshot.
- **screenshot**:
  - Scroll the element to the center and read its rect, `devicePixelRatio` and the viewport size.
  - Make the tab active in its window, then `chrome.tabs.captureVisibleTab(windowId, { format: "png" })`.
  - Crop to the rect × dpr and restore the tab that was active before.
  - A module-level throttle keeps captures at least 600 ms apart (Chrome allows about 2 per second).
  - The result notes that overlapping overlays are included.
- **Normalize (one helper for all three)**: `createImageBitmap(blob)` → `OffscreenCanvas`, scale the long edge to `maxSize` (cap 2048), encode. Format: PNG when the source is PNG/GIF and fits, else JPEG at quality 0.85. Output must stay under `MAX_IMAGE_BASE64` and use one of the `IMAGE_MIME_TYPES` (shared/protocol.ts); shrink and retry if it doesn't.
- **Pure, unit-testable parts** go in `page-image.ts` exports: `suggestMethod`, `autoOrder(kind)`, `scaleTo(w, h, max)`, `cropRect(rect, dpr, viewport)`, `splitToolImages`.

## Images through the tool-result path
- **[run.ts](src/ui/tools/run.ts)**: add `splitToolImages(value)`. It finds image values (`data:image/...;base64` strings at `image` / `images[]`) and returns `{ text, images: ImageInput[] }`, where `text` has each image replaced by `"[image 1: 800×600 image/jpeg, attached]"`. `runToolWithValue` returns `{ text, value, images }`.
  - Scripts keep the full data URLs: `runInSandbox`'s `callTool` and runtime `case "tool"` ([runtime.ts:444](src/ui/workflow/runtime.ts#L444)) use `JSON.stringify(value)` / `value`, not the stripped text.
- **[reply.ts:266](src/ui/chat/reply.ts#L266)**: `ToolOutcome` gains `images?`, sent as `tool-result { …, images }`. Callers: [playground.ts:221](src/ui/playground.ts#L221) and [workflow/chat.ts:320](src/ui/workflow/chat.ts#L320) pass it through.
- **[tool-card.ts](src/ui/chat/tool-card.ts)**: show a thumbnail of the `data:` image. data: URLs aren't affected by COEP.
- **[protocol.ts](src/shared/protocol.ts)**:
  - `tool-result` gets optional `images` (≤ `MAX_IMAGES_PER_MESSAGE`, `isImage`), accepted only when `parsePageRequest` runs with the `ui` flag, the same rule as prompt images. Pages and the polyfill stay rejected.
  - `ChatMessage.images` doc: user turns and tool turns.
  - `estimateMessageTokens` already counts images.
- **[router.ts:327](src/background/router.ts#L327)**: `limiter.record` adds `IMAGE_TOKEN_ESTIMATE` per image.
- **[host.ts](src/offscreen/host.ts)**:
  - `toolWaiters` resolve `{ result, images }`, and `callTool` returns both.
  - The tool turn carries `images` when `s.backend.acceptsImages()`. Otherwise drop them and append "(image not shown: this model doesn't take images)" so the model doesn't think it saw it.
- **Adapters** (each provider's way of putting images in tool results):
  - [anthropic.ts](src/offscreen/adapters/anthropic.ts): `tool_result.content` = `[{type:"text"}, {type:"image", source: base64}]`.
  - [openai-compat.ts](src/offscreen/adapters/openai-compat.ts) / [tools/openai.ts](src/offscreen/tools/openai.ts): tool messages are text-only, so after a round's tool messages add one `user` message with `image_url` parts ("Images from tool results:").
  - [gemini.ts](src/offscreen/adapters/gemini.ts): after the round's `functionResponse` parts, add `inlineData` parts to the same user turn.
  - [tools/prompted.ts](src/offscreen/tools/prompted.ts): the `<tool_response>` user turn carries the images (used by local engines that take images, e.g. nano).

## Docs
- **CLAUDE.md**: under "Rules that matter", add that the `llm-playground` port may also attach images to `tool-result`. Under Layout, add `page-image.ts` to the `ui/tools/` list.
- **docs/STATUS.md** and **docs/BUILD_PLAN.md**: a new item.
- **docs/architecture.svg**: the playground → router → host tool-result arrow notes "+ images". Re-render with headless Chrome and check for overlap.
- On approval, copy this plan to `docs/<date>-page-images-for-llm.md`.

## Verification
- `npm run typecheck`, `npm test`. New unit tests:
  - `splitToolImages`, `suggestMethod` / `autoOrder` / `scaleTo` / `cropRect`.
  - `parsePageRequest`: `tool-result.images` accepted with ui, rejected without.
  - Each adapter's request body for a tool turn with images (anthropic, openai-compat, gemini, prompted).
  - Host: images dropped plus the note for a text-only backend.
- `npm run test:e2e`, a new `e2e/page-images.spec.ts` with a fixture page under `e2e/pages/` that has a same-origin `<img>`, a cross-origin `<img>` (second fixture origin), a `<canvas>` and a CSS background:
  - `list_page_images` suggests the expected methods.
  - `get_page_image` with `dom` succeeds on same-origin and fails tainted on cross-origin; `fetch` succeeds on cross-origin; `screenshot` returns an image of the expected size; `auto` reports its `tried` chain.
  - Playground run with the echo engine: the tool card shows the thumbnail and the `tool-result` message carries `images`.
- Manual: in the playground with a Claude or Gemini backend, ask "describe the main image on the open page" and check that the model picks a method and describes the image correctly.
