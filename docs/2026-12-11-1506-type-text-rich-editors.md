# type_text for rich editors — Quill, especially gemini.google.com's input box

## Context

`type_text` sets `el.value` and fires input/change. On a Quill editor (`<div class="ql-editor" contenteditable>`) that does nothing yet returns `{ok:true}`. The user wants it to work on Gemini's prompt box (https://gemini.google.com/app).

Probed live on Gemini (nothing sent, box cleared after):
- Structure: `rich-textarea.ql-container.ql-bubble > div.ql-editor[contenteditable=true][role=textbox]` (localized `aria-label`), light DOM (no shadow roots), Quill 1.x (it has the `.ql-clipboard` helper div), send button `button[aria-label=<localized "Send message">]`.
- `execCommand("insertText")` after `focus()` + a Range selection works fully: Quill's model updates (`getText()`), `"line 1\nline 2"` becomes two `<p>`, append at end / prepend at start / replace (select all) / delete all work, the send button enables.
- A script-made `paste` event is **ignored** by Quill 1 (it waits for the native paste into `.ql-clipboard`; not `preventDefault`ed), and Quill 1's deferred paste handler would later delete the selected range and insert nothing → must not fire paste at Quill 1.
- Gemini enforces Trusted Types: `execCommand("insertHTML")` throws in the MAIN world (the tool runs in the ISOLATED world, which may be exempt — handle both).
- Earlier test with Quill 2.0.3: script-made paste with `text/html` is handled (`preventDefault`, Delta keeps headings/bold/links/lists); `insertText` also works.

Outcome: `type_text` detects the field kind, writes plain text (any field) or HTML (rich editors that accept it), supports replace/end/start, reports what the field holds now, and errors instead of a false `ok`.

## Approach

### `src/ui/tools/a11y-injected.ts` — new async `g.__llmTypeText(o)`
Input `{ target, generation, text?, html?, at: "replace" | "end" | "start" }`. Reuse `resolveTarget`, `isTextInput`, `insertText`, `describe`, `changed`, `deepActive`.

1. **Find the editable element**: target itself if text-like input / textarea / `isContentEditable`; else first descendant `[contenteditable]:not([contenteditable=false]):not(.ql-clipboard), textarea, input` (so `rich-textarea` or `.ql-container` work); else `closest('[contenteditable]')`. None → `{ok:false, error}`. Disabled/readOnly → error. Non-text inputs (checkbox, radio, file, select, range, color) → error pointing to `browser_click`.
2. **input / textarea** (`mode:"value"`): html → text (`htmlToText`, below). replace = today's behavior (`el.value = text`, input + change); end/start: `setRangeText(text, pos, pos, "end")` + input + change.
3. **contenteditable**: `focus()`, then a Range on the editor: replace → `selectNodeContents`; end/start → collapse. Then:
   - **text** (`mode:"text"`): `execCommand("insertText", false, text)` (verified on Gemini/Quill 1 and Quill 2, newlines included). If it returns false: paste event with `text/plain`.
   - **html** (`mode:"html"`): if the editor is Quill 1 (container has `.ql-clipboard`) skip the paste. Otherwise fire paste with `text/html` + `text/plain`; if `defaultPrevented`, the editor took it. Else try `execCommand("insertHTML")` in try/catch (Trusted Types may throw). If that fails or is skipped: insert `htmlToText(html)` with insertText and report `htmlAsText: true` (formatting not kept).
   - `contenteditable="plaintext-only"`: html → text.
   - Wait a frame + ~50 ms so the editor's observers settle.
4. **htmlToText**: `DOMParser` → walk nodes, block elements (`p, div, li, br, h1–h6, tr`) → newlines, `li` prefixed "- "; trim repeats.
5. **Result**: `{ ok, mode, editor?, element: describe(el), text }`, `text` = value / `innerText` after the write, cut to 2000 chars. `editor` by `closest()`: `.ql-editor` quill, `.ProseMirror` prosemirror, `[data-lexical-editor]` lexical, `.ck-editor__editable` ckeditor, `[data-slate-editor]` slate, `.cm-content` codemirror.

### `src/ui/tools/browser.ts` — `type_text`
Same pattern as `press_key`: validate (`target` or `selector`; exactly one of `text`/`html`; `at` default `replace`), `ensureInjected`, call `__llmTypeText` with `generation` for snapshot refs (`refOf`, `generations`).

### `src/ui/tools/builtin.ts` — `type_text` entry
Schema: `target` (ref or CSS selector), `selector` (kept for existing callers), `text`, `html`, `at`. Description: works on inputs, textareas and rich editors such as Quill (e.g. Gemini's prompt box: target `.ql-editor` or its snapshot ref); HTML keeps only what the editor accepts, some editors take it as plain text; to send, click the send button with `browser_click`. Stays `confirm: true`.

### Docs
`docs/STATUS.md` tool line; workflow system prompt line in `src/ui/workflow/page.ts` mentions rich editors. No figure changes.

## Tests

- devDependencies (e2e only, never bundled): `quill` (2.x) and `quill1` as `npm:quill@1.3.7` (Gemini's behavior). Load with `site.addScriptTag({ path: require.resolve(...) })` in `e2e/playground-tools.spec.ts`, driven through the playground with the existing `openPlayground` / `enableTools` / `say` helpers:
  1. Quill 1: `text:"line 1\nline 2"` replace, then `" END"` at end, `"START "` at start → `getText()` `"START line 1\nline 2 END\n"`; target `.ql-container` (descendant lookup).
  2. Quill 1: `html` → no paste fired, text inserted, `htmlAsText` or html mode; existing text not deleted.
  3. Quill 2: `html` with h1/bold/list at end → Delta has header/bold/list attributes after existing text.
  4. Bare contenteditable and `<input>` with `at:"end"`; `<input>` default replace unchanged.
  5. `<p>` target → error, not ok.
- `npm run typecheck`, `npm test`, `npm run test:e2e`.

## Live check on Gemini
After `npm run build`, the user reloads the unpacked extension; in the playground enable `type_text`, open gemini.google.com/app, ask the model to `type_text { target: ".ql-editor", text: "hello\nworld" }` → text appears in the box, the send button enables; nothing is sent unless the user clicks send.
