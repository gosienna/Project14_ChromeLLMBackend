# Help me fill: work on the web page itself, with one 擷取 / 填寫 switch

## Context

The 400 px panel has three numbered sections, a three-step guide and a templates section. The user has to match rows in the panel to places on the page. On portals (LCMS) one address shows many different pages, so templates matched by URL pick the wrong one.

**Outcome:** the panel becomes a small bar with a switch. Data and fields are highlighted on the page, each with a tag beside it that can be edited in place. Templates recognise a page by its DOM, not its URL.

**Decided by the user**
- Labels and times are typed directly in the tag (needs a small extension change).
- Masked items are marked on the page; one click sends to the AI, asked once per kind of page.
- One confirm button saves the template and the patient's data.

## What the user sees

**The bar** (replaces the panel, draggable): `[擷取 | 填寫]` · patient · one main button · status line · `⋯`.
`⋯` holds only rare things: edit or delete a patient, readings, the list of templates, error details.

### 擷取
1. **讀取** – a known page shows its tags at once, without the AI. On a new page, private items get grey 遮蔽 tags (× to unmask, ＋ to mask more), and the main button is **送給 AI**.
2. **Tags** – each target is outlined, with a tag beside it: `label · time · ×`.
   - Click the label or time and type. The time chip also offers 永久, 訪視日期 and 從網頁選取.
   - × removes the item. **＋加入** in the bar turns on the picker to add one.
   - A table column of readings gets one tag on its header ("脈搏 · 66 筆 · 測量日期"), not 66.
   - A checkbox list gets one tag for the list.
3. **確認並儲存** – saves the template and the patient's data. It stops and asks in the bar if the name or ID is missing or conflicts.

### 填寫
1. Choose and confirm the patient, then **建議填寫**. A known form needs no AI.
2. Each field gets a tag: `saved item: value · ✓ · ▾ · ×`. ✓ fills that one; **全部填入** fills all that are on. Fields that already have content start off.
3. Fields without data get a small **＋**. It and ▾ open a list of saved item names on the page; choosing one fills in the suggestion.
4. After filling, tags show ✓ or the reason it failed. **復原** restores the old values. The form is never submitted. The template is saved after a fill the user accepted.

## Design

### Extension (small)
- `src/shared/page-blocks.ts` `cleanAttr`: allow `contenteditable`, only with the value `plaintext-only`. Inputs and forms stay dropped.
- `src/page-overlay/overlay.ts`: `input`/`change` events also carry `data` (the element's `data-*`), as `click` does, only for elements the block inserted.
- `src/ui/workflow/block-api.ts`: document both. `CLAUDE.md` page-block rule and `docs/STATUS.md`: update.

### App (`apps/help-me-fill/blocks/patient-panel/`)

| File | Change |
|---|---|
| `tags.js` (new) | Draws outlines and tags in the page and its frames. CSS anchors, as `picker.js` covers do, so page layout and tables don't move. Returns events: edit, remove, choose, fill. |
| `suggest.js` (new) | The two AI calls. Candidates get numbers in the masked HTML; the AI returns JSON, not a script. |
| `templates.js` | DOM templates: `find(doc, host)`, `save`, conversion of old ones. |
| `app.js` | Rewritten, much smaller: state, bar, the two modes. |
| `index.html`, `style.css` | The bar and the `⋯` menu. |
| `scripts.js` | Keeps value logic (`render`, `fit`, `option`, `checks`, `permanent`). Script-writing prompts and `runFill` go. `runExtract` stays only to convert old templates. |
| `page.js`, `privacy.js`, `store.js`, `match.js`, `picker.js` | Reused. `find`/`locate` search all visible frames instead of one fixed frame path. |

**AI calls** (values masked as today with `promptHtml` and `createMasker`)
- Extract → `{ visit: n, items: [{ n, label, name, time: "visit" | "none" | n }], columns: [{ table, value, time, label }] }`. `name` reuses an existing saved item when it means the same, which replaces the separate mapping step.
- Fill → `{ fields: { n: "{疾病史}" } }`.
- Unknown numbers, labels holding patient data, and times that aren't dates are dropped and counted in the status line.

**DOM templates** – one entry per target:
`{ label, name, path, sig, near, kind: value | ticks | column | field, time, source }`, plus masks, the name/ID places and the visit date.
- An entry is found by path, when its element type (`sigOf`) and nearby label (`near`) agree; else by a label that stands once on the page. This is today's `locate`.
- A page matches the template with the most entries found, at least 60%, on the same site only. The URL isn't used. Record and create pages of LCMS then separate by themselves.
- Entries not found are listed in the bar, never guessed. A missing mask still stops anything going to the AI.
- The page is matched again when it changes (`mutation`, `navigate`), so tags follow dynamic pages.

**Stored format → form format** (local first)
- Dates incl. 民國, list options, yes/no, radio, and "A；B；C" → ticks, with today's exact-name rule (`fit`, `option`, `checks`).
- Only what doesn't fit goes to the AI, which may only choose among that field's own options. It is shown marked **AI 建議** and is off until the user accepts it. The accepted pairing is kept in the template when it holds no patient data.

**Safety kept:** patient confirmed by the user; a mismatch stops filling; readings only from the form's own day unless chosen; no patient data in templates or logs; `linkKey` uses the frame's address on portals.

**Worth knowing:** tags are part of the page, so the site's own scripts could read them. Saved values are therefore shown in 填寫 only after the patient is confirmed, only for matched fields, and ▾ lists names without values.

**Existing templates (4):** kept in place and converted on first use. The old script runs once locally, and its results become entries for the user to confirm. Nothing is deleted until then. Saved patients and readings don't change.

## Order of work

**Already done, before plan mode was off:** the plan copy (`docs/2026-12-24-1110-help-me-fill-on-the-page.md`), the code of step 2 in `page-blocks.ts`, `overlay.ts` and `block-api.ts` (not built or tested, no tests written yet), and a working copy of the app in `/private/tmp/hmf-new/`. The live app is untouched. If this plan is declined, those three source edits and the docs copy should be undone; the same files hold earlier uncommitted work that must stay.

1. Copy this plan to `docs/` with the time prefix (done).
2. Extension change (code written), its tests, and the `CLAUDE.md` rule.
3. `templates.js` and the page matching.
4. `tags.js`, then 擷取 end to end.
5. 填寫 end to end.
6. Old template conversion; remove the unused code; `block.json` instruction, `STATUS.md`.

The app folder syncs to the user's Chrome as files are saved, so steps 3–6 are built in a copy outside `apps/` and moved over once they pass.

## Verification
- **Extension:** unit test for `cleanAttr`; `e2e/page-blocks.spec.ts`: type in an inserted tag, get the event, `contenteditable="true"` and inputs still dropped, Stop cleans up. `npm run typecheck`, `npm test`, `npm run test:e2e`.
- **App tests** (`libs.test.js`, `panel.test.js` rewritten for the new flow): template matching (moved layout, two pages at one address, another site never matches), AI JSON checks, masks, value conversion, conflicts, old template conversion.
- **Playwright** with the harness in `/private/tmp/hmf-pick`, made-up patients, tests run in parallel:
  - record in a two-level frame: suggest, rename a label, set a time, remove, add, confirm; the second visit makes no AI call
  - create form at the same address: suggest, choose a missing field, fill, ticks, undo
  - the page re-renders: tags stay on the right data
  - a table of readings; a page with 4,000 nodes
  - screenshots of both modes, checked for overlap
- **Real LCMS page:** structure and counts only, no patient text.
- **User:** reload the extension once, then try one record page and one create form. The AI's suggestions on real pages can only be judged there.
