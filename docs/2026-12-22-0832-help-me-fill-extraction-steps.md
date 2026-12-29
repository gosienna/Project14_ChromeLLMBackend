# Help me fill: extraction in three clear steps

## Context

The extraction section of the panel is too complicated. Too many controls show at once: 讀取頁面, 重新用 AI, 從網頁選取 with a menu of five purposes, preview, the masking checklist, the name box, judge buttons, hint box and a row of chips. Time controls are also hidden inside the mapping rows.

Setting up a site's extraction becomes a three-step guide:
1. **遮蔽**: the user checks and picks the private information that is masked before anything goes to the AI.
2. **AI 建立腳本**: the AI writes the extraction script, with the timing (each value paired with its time).
3. **確認範本**: the user adjusts the items and their times, then confirms. From then on the script runs by itself.

**Your decisions:** mapping and filling stay as separate sections with their own confirmation, and nothing runs until 讀取頁面 is pressed.

**Also included:** the fix for the bug you reported, already written but not yet tested. The saved name pick on the profile page was a bare position. When the layout differed, that position held 「在中心 女」, which was taken as the name, so the script's correct name was rejected. A pick now also stores what kind of element it was (tag and lasting classes). If the element at that position is a different kind, the app uses the one element of the right kind, or reports it missing. Your saved template's name pick has been given that signature (checked on the real page: it matches only the name). A name mismatch caused by a pick now says so in Chinese and asks you to pick the name again.

## The extraction section

Only `apps/help-me-fill/blocks/patient-panel/` changes. The extension itself does not change.

**Before a site's script is confirmed** (no `extract.ok`), 讀取頁面 opens the guide. A step bar shows `1 遮蔽 · 2 AI 建立腳本 · 3 確認範本`.

### Step 1: 遮蔽
The page is read locally, with no AI call. This step reuses `sentOf`, the checklist from `renderPicks` and `choose1`.

| Shown | What the user can do |
|---|---|
| One row each for 姓名, 身分證字號, 電話, 生日, 年齡, 地址 with the values found (✓ or 沒有找到) | 選取 on the page. For 姓名 and 身分證 this sets the name/ID pick and replaces the old 這是姓名/這是身分證字號 buttons. |
| 姓名 not found | Type it, or 頁面沒有病人姓名 (blank form). This replaces the separate `#askName` box. |
| 其他遮蔽項目: chips of the user's own mask picks | 加入（從網頁選取） and ×. |
| 預覽送給 AI 的內容, folded | Read only. |

- **下一步：送給 AI** saves `maskOk` and goes to step 2. **取消** sends nothing.
- Every AI extraction goes through step 1, not only the first. Mapping and fill keep today's once-per-template check (`checkMasks`/`maskOk`).

### Step 2: AI 建立腳本
- Shows only progress: 「AI 正在建立擷取腳本…」. This is `R.draftExtract`, unchanged.
- On an error the step shows the explanation, 技術細節, a hint box, **重試** and **回到遮蔽**. Success goes to step 3 by itself.

### Step 3: 確認範本
The extracted items are grouped by label, like today's mapping rows but without mapping:

| Item | Value | Time | Actions |
|---|---|---|---|
| 脈搏 | 66 筆 2026/10/01–12/20 | from the table column | 從網頁選取時間 · open to check single rows and edit a time |
| 性別 | 女 | 永久 | — |

- 永久/有時間 moves here from the mapping rows, still stored per saved field in `fieldTypes`. Before mapping, the item's label is used as the field name.
- **加入頁面上的其他資料** is a page pick, saved as `as: 'data'`. Picks made here show as chips with ×.
- **確認範本，之後自動使用** saves `extract.ok` (`confirm('extract')`), closes the guide and starts mapping.
- **不正確**, with an optional hint, then **請 AI 修正** goes back to step 2 with the hint (`feedbackOf`). Step 1 is skipped unless the user presses 回到遮蔽.
- A saved draft that isn't confirmed yet: 讀取頁面 runs it and opens step 3 directly.

### After confirmation
- The extraction section is one row: **讀取頁面**, a one-line result (`讀到 12 項資料，脈搏 66 筆（新 6）`) and a **修改範本** link that reopens step 3 with this result.
- If the saved script fails, the error shows with **重新設定範本**, which opens step 1.
- Errors from mapping and filling stay in their own sections.

### What moves or goes
- **Removed from the extraction section:** the general 從網頁選取 button and its five-purpose menu (`#chosen`), 重新用 AI, the judge row and the always-visible hint text.
- **Mapping section:** keeps label → field, checkbox and saved state. Its time controls move to step 3.
- **Fill section:** gets **加入要填寫的欄位（從網頁選取）** for `as: 'field'` picks. Its 紀錄時間 row stays.
- **網站範本** (folded at the bottom) is unchanged. 清除腳本 also returns the guide to step 1.

## Files
- `index.html`, `style.css`: the step bar and the three step panels; the extraction section's old controls removed.
- `app.js`: a guide state `st.step` (`0` = closed, `1`–`3`), with `renderGuide()` replacing `renderPicks` and the extraction judge. `readPage` opens the guide instead of calling `checkMasks`. `choose1` takes the purpose from the step it was opened from. `renderGroup` loses its time controls, which go into a new `renderItems3()`.
- `page.js`, `scripts.js`: the pick signature fix (`sigOf`, `bySig`, `known.picked`, error code `name`). Already written.
- `libs.test.js` (signature test, already written) and `panel.test.js`: the flows rewritten for the guide.
- The scratch Playwright spec: new button ids.

## Verification
- **Block tests** (made-up patients, canned AI replies), with the existing checks kept:
  - a new site goes 1 → 2 → 3;
  - nothing reaches the AI before 下一步, and 取消 sends nothing;
  - a picked mask and a typed name are masked;
  - an error in step 2 shows the hint box, and 請 AI 修正 sends the hint;
  - after 確認範本, 讀取頁面 makes no AI call and shows the one-line result;
  - 修改範本 opens step 3;
  - a moved name position is never taken as the name.
- **Playwright** in the scratchpad: the three fake pages, picking on the page, readings with record time, and screenshots of each step to check the layout.
- `npm run app-folder -- pack`, and `.runs/sync.json` shows `ok: true`.
- **You:** on the profile page, 讀取頁面 should no longer report 「在中心女」. On a new site, go through the three steps.
