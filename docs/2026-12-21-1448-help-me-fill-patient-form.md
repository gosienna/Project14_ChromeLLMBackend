# Help me fill: patient form assistant (folder app)

## Context

`apps/help-me-fill/` is an empty shell (only `app.json`: id `wf_db5f6e26fbd8`, backend `anthropic`). The user wants it to collect patient data from one page, keep it in the browser, and fill it into forms on another. It needs three LLM roles (extract, map, fill), a patient picker, and a manual mapping editor, all in a page block.

**Changes after the first review of this plan**
- Templates are matched by **URL pattern**, so the app works on other websites too.
- The LLM goes first and its work is stored as a **script**. Once the user confirms the script worked, the app switches to it automatically.
- A small **hint field** lets the user tell the LLM what went wrong.
- **Errors are shown in the page block.**

**What the two test pages look like** (read with patient values masked)

| Page | Structure |
|---|---|
| Profile `/v2/patients/<uuid>/profile` | Single-page app. Label/value pairs as sibling `<p>`s: 身分證字號, 生日, 入住日; also 收案編號, 疾病史, 聯絡人資料. No form to fill. |
| Target `/dr/DR_DIAG_NEW?…OM_H01_NUM=1251` | Classic table form, no iframes. Read-only rows 住民姓名, 過去病史, 藥物過敏, 身高, 體重. Fields: `S1` 特殊問題描述, `S2` 照護紀錄, `DRS` 指定醫師, dates `YY1/MM1/DD1` and `YY3/MM3/DD3/HH3/NN3`. Hidden phrase boxes, many phrase buttons, one submit. |

The target page shows the **name but no national ID**, so the panel has to handle name-only matching (see Patient identity).

**Earlier decisions:** free-text boxes are filled from saved fields through a text template, not AI-written notes. All roles default to Claude, with IDs, phones and names masked before each call.

## Approach

Only files under `apps/help-me-fill/` change. `apps/` is gitignored, so nothing there is committed. The extension's own code does not change.

```
app.json                      description, icon, llms (keep id, defaultBackend, chat role)
blocks/patient-panel/
  block.json                  live, location page, start "button", matches [] (every website),
                              llms { extract, map, fill: "anthropic" }, vars
  index.html  style.css  app.js     the panel
  page.js       reads the page: parsed copy, visible fields, refs
  privacy.js    mask / unmask
  store.js      patients and page → patient links
  templates.js  URL patterns, saved site templates, their status
  scripts.js    draft, run and check scripts; the three LLM roles
  siteTemplates dataset (kind set in block.json)
  *.test.js     made-up patients only
```

`matches: []` means the small launcher button appears on every website, and switching the block on asks for access to all sites. It reads a page only when the user clicks. To limit it, edit the URL patterns in the block's settings.

`scripts.js` starts from `apps/help-me-pass/blocks/test-panel/scripts.js`, which already has `runScript`, `cssPath`, `cleanHtml`, `resolveActions`, `executeActions` and a draft-with-retry loop.

### Site templates
One record per URL pattern:
`{ id, name, pattern, extractCode, mapping, fillCode, status: { extract, map, fill }, savedAt }`

- The pattern is suggested from the current address with ids replaced by `*`, for example `https://gaosyongkangting.caringcm.com.tw/v2/patients/*/profile` or `…/dr/DR_DIAG_NEW*`. The user can edit it; the panel shows whether it matches the current page.
- If several match, the most specific wins. The user can pick another, rename, or delete.
- Each stage has its own status, because a profile page may only need extract while a form needs all three.

### AI first, then script
1. **No confirmed script for this URL → AI mode.** Each role writes something reusable, not a one-off answer:
   - **extract** writes a script `(doc, h)` that returns the key form or inputs and `{ label, value }` items.
   - **map** (your "mapp") returns the mapping: page label → saved field, and form field → saved field or text template such as `{疾病史}；過敏：{藥物過敏}`.
   - **fill** writes a script `(doc, values, h)` that returns fill actions, including date and list conversion.
2. The app runs that script on the page straight away, so what the user sees is the script's own result. It is stored as a **draft**.
3. A script error gets one automatic retry with the error text. After that it is shown to the user.
4. The panel asks **「結果正確嗎？」** for each stage:
   - **正確** marks the stage confirmed. From then on this URL pattern uses the script automatically, with no LLM call.
   - **不正確** opens the hint field. The hint, the last error and the previous script go back to the same role for a new draft.
5. **When a confirmed script fails** (error, no items, element missing), the panel shows why and falls back to AI mode. The old script is kept until a new one is confirmed.

A badge always shows the mode: **AI** / **草稿** / **腳本**. The user can switch back to AI at any time.

### Manual mapping
The mapping table is editable: page label or form field, value, and target (`existing / new / ignore`, or a text template). A manual change is saved in the mapping and counts as confirmed for that row; a later AI run does not overwrite it.

### Errors and hints in the panel
- An error box shows the stage (extract / map / fill / save), a plain explanation, the affected field, and collapsible technical detail. It has **重試** and **用 AI 修正**.
- Covered cases: model not set up or refused, no fields found, script error or timeout, unknown list option, value not kept after filling, patient mismatch, storage full.
- The hint field is one line and is masked like page text. Hints are kept only until the page closes.

### Patient identity
- Record key is **normalized health ID + name**. Saving needs both; a failed ID checksum warns.
- Same ID with a different name, or same name with a different ID: warn, and never merge silently.
- On a page with only a name: one match is suggested, several are listed with masked ID and birthday. The user confirms, and that page's patient number (here `OM_H01_NUM`) is remembered.
- If the page's name differs from the selected patient, Fill is blocked until the user explicitly overrides it.

### Storage
- **Patients: persistent variables**, which live in the extension's IndexedDB. Datasets and files are synced to the app folder as plain text, so patient data must never go there.
- A variable holds 64 KB, so patients are spread over 32 variables by key hash (about 2 MB).
- `vars.set` logs the first 80 characters of a value, and logs reach `.runs/`. Each value therefore starts with a fixed header longer than 80 characters.
- **Site templates: a dataset**, so they do sync to the folder and travel with an export. Before saving, code and mapping are checked for any saved or current patient value and refused if one is found.
- No patient data in `api.log`, outputs or test files. Check list options before `api.page.fill`, because its error repeats the value; the panel can show the value, the log must not.

### Privacy and safety
- IDs, phones, the page's patient name, contact names and saved patient names are replaced with placeholders before every call. Scripts then run locally on the real page copy.
- If the name cannot be found on the page, the user enters it before any LLM call.
- Other text, such as medical history, still goes to Anthropic in AI mode. Confirmed scripts send nothing.
- Scripts get only the parsed page copy and helpers; `api`, `fetch` and similar names are hidden from them. This limits mistakes but is not a full security boundary, so the code is viewable before confirming.
- Actions are limited to filling fields and choosing options. Submit and other page buttons are never clicked.

### Panel (Traditional Chinese labels)
- Header: template name, mode badge, minimize.
- **病人**: search and select, page-match badge, edit, delete (with confirmation).
- **擷取**: Read page → mapping table. Changes to existing data show old → new. Save patient.
- **填寫**: each field with source, current value and editable new value. Fields that already have content start unchecked. Fill selected writes, reads back, highlights, and offers Undo.
- **範本**: URL pattern, status per stage, view script, reset, delete.
- Error box and hint field appear under the stage they belong to.

## Steps
1. Copy this plan to `docs/` with the `date +%Y-%m-%d-%H%M` prefix (CLAUDE.md rule).
2. Write `privacy.js`, `store.js`, `templates.js`, `page.js` and `scripts.js` with their tests.
3. Write the panel and its UI tests, then `block.json` and `app.json`.
4. Verify as below and fix what fails.

## Verification
1. `npm run app-folder -- pack apps/help-me-fill <scratchpad>/help-me-fill.workflow.json` checks the format.
2. Block tests cover:
   - Templates: pattern suggestion and matching, most specific wins, another website gets its own template.
   - Modes: AI draft → confirm → the next run makes **zero** LLM calls; a rejected draft sends the hint, error and old script; a failing confirmed script falls back and keeps the old one.
   - Errors: each case above appears in the error box.
   - Privacy: no ID, phone or name in any LLM call; a template containing a patient value is refused; the 80-character log header.
   - Filling: identity conflicts, mismatch block, manual mapping kept, dates and lists, non-empty fields left alone, submit never clicked.
3. A temporary Playwright script in the scratchpad loads the packed app in `dist-test/` against local copies of both page structures, plus a third, differently built form as "another website", all with made-up patients. It checks the DOM and takes panel screenshots.
4. With the workspace linked, check `apps/help-me-fill/.runs/sync.json` for errors and search the folder for the made-up ID to confirm it never reached disk.
5. On the real pages, the user turns on the page block (only they can), runs extract on the profile, then Fill on the form **without submitting**, and confirms each stage.

## Limits to know
- The app's own Build chat also runs on Claude and can read app variables if asked to. Avoid asking it about patient records.
- Saved patients exist only in this browser profile: exports and the app folder do not carry them, so there is no backup.
- Fields inside iframes are not reachable: the page block works on the top page only.
