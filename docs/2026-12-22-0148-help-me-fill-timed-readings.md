# Help me fill: pair data with its time, and match it to a form's record time

## Context

The app saves one value per field, with no time. That is wrong for measurements: a pulse from last month must not end up in today's record. Each value will be saved with the time it was measured, or with none for permanent data (ID, gender, birth date). When filling a form, the app finds the form's record time and uses only the readings that match it. The AI writes this into the extraction script, and the user can correct any time by clicking on the page.

**Your decisions**
- **Matching:** the latest reading at or before the record time, on the same day. If there is none, the field stays empty and the nearest readings are listed to choose from.
- **Visit form:** 巡診日 is the record time by default. It has no hour, so the latest reading of that day is used.
- **History:** every reading on the page is saved, and none are dropped.

**What the pages look like** (read with values masked)

| Page | Finding | Effect on the design |
|---|---|---|
| `/medical/measure_p` | Table: 床號, 住民姓名, 數據, 測量日期, 操作. 66 rows, one patient, `YYYY/MM/DD HH:MM`, not sorted. | Pair value and time per row; never rely on order. |
| | The type (脈搏測量) is only in the page heading; the column just says 數據. | The script takes the label from the heading. |
| | The date selects at the top (`YY1…DD2`) filter the list. | They are not a record time and not fields to fill. |
| | 278 KB, mostly a chart image. The app reads at most 200 KB. | Tables are read separately, so rows are not lost. |
| `/dr/DR_DIAG_NEW` | 巡診日 = `YY1/MM1/DD1`; 照護紀錄 has `YY3/MM3/DD3/HH3/NN3`. Height and weight have no time. | The record time can be spread over several lists. |

## Approach

Only `apps/help-me-fill/` changes (gitignored). The extension itself does not change.

### 1. Times (`privacy.js`, reusing `date()`)
- New `when(text)` returns `2026-12-01T09:30`, or `2026-12-01` when there is no hour. It reads Western and 民國 dates, seconds, AM/PM (12:00 am = 00:00) and 上午/下午.
- Times are kept as written on the page, with no time-zone conversion.

### 2. Storage (`store.js`, `block.json`)
- Permanent data stays in `patient.fields`, so existing patients keep working.
- Readings go in 60 new persistent variables, `rd_00`–`rd_59`, as compact `[time, value]` lists. They are spread by patient + field + month, so one patient's long history can't fill a single variable. This adds about 3.7 MB, very roughly 100,000 readings.
- Same log-safe header as now. All sizes are checked before anything is written; if storage is full, nothing is half-saved and the panel says so.
- Saving the same reading again changes nothing. Same time with a different value is shown as old → new for the user to decide.
- Deleting a patient deletes their readings.

### 3. Permanent or timed
- Each saved field is **永久** or **有時間**. The default comes from a short built-in list (vital signs, weight, blood sugar and so on are timed) and from whether the page gives a time; the user can switch it.
- The choice is stored by field name in a new dataset, `fieldTypes`. It holds no patient data.
- A timed field saved without a time is marked **沒有時間** and is never filled automatically.

### 4. Extraction script with timing (`scripts.js`, `page.js`)
- The script returns `items: [{ label, value, el, time, timeEl }]`, with many items per label for a table, plus `recordTime: { els }` for a form.
- New helpers: `h.tables()` → headers and rows with their elements; `h.when(text or elements)` → a time, also from separate year/month/day/hour/minute lists.
- The prompt says: pair each value with its own time, take the type from the heading when the column doesn't name it, ignore filter dates, and use the visit or record date as the record time (巡診日 before 照護紀錄).
- **Checked locally on every run, AI or saved script:**
  - the value and its time are on the page, and in the same row for tables;
  - a row whose name column shows another patient is dropped;
  - an unreadable time is an error, not a guess.
- **Less data to the AI:** long tables send only the header and first 5 rows; the script then runs on all rows in the browser. Names in name columns are masked, and count in the masking checklist.

### 5. Matching when filling (`match.js`, new and pure)

| Form's record time | Reading used |
|---|---|
| Date and hour | Latest at or before it, same day |
| Date only | Latest that day |
| No reading that day | None: field empty, nearest readings before and after listed as buttons |
| Reading has a date but no hour, form has an hour | Offered, not ticked |
| Two different values at the same time | Both offered, none chosen |

- `{脈搏}` in a form field now means the matched reading; `{脈搏|時間}` gives its time. Permanent fields work as before.
- Every filled value shows the reading's time next to it, for example `72（2026/12/01 09:30）`.
- With no record time, timed fields are not filled and the panel asks for one.
- The record time is read again just before filling. If the user changed the form's date, filling stops and the values are matched again.

### 6. Correcting times (`picker.js`, `app.js`)
- **Form:** a **紀錄時間** row shows the time and where it came from, with **從網頁選取** and a box to type it. Clicking one part of a split date takes the whole group of lists beside it.
- **Data:** each reading's time has the same two options. Clicking a cell in a table column makes that column the time for every row of the table.
- Clicked choices are remembered for that site, as header names and positions only, and override the script. Typed times apply once.
- If a remembered choice isn't found on a page, the panel says so and doesn't fall back silently.

### 7. Panel
- Extracted readings are grouped: `脈搏　66 筆　2026/10/02–12/01　新 6`, and open to single rows with a checkbox, value and time.
- The patient section shows saved readings per field, newest first, with delete.

Existing templates still work but contain no timing. The panel suggests **重新用 AI** once for each.

## Steps
1. Copy this plan to `docs/` with the `date +%Y-%m-%d-%H%M` prefix.
2. Time parsing, storage and matching, with tests.
3. Reading tables on large pages, the new script format and checks, and the prompts.
4. Panel: grouped readings, record time, picking times, matched values.
5. Verify as below, then `npm run app-folder -- pack` to check the format.

## Verification
- **Block tests** (made-up patients):
  - all time formats, including 12:00 am/pm and 民國;
  - every row of the matching table above;
  - storage split, duplicates, a full store, delete;
  - a value paired with another row's time is refused, and another patient's row is dropped;
  - only 5 table rows, and no name, reach the AI;
  - patients saved by the current version still load and fill.
- **Browser test** (Playwright setup from before, in the scratchpad):
  - a fake copy of the pulse page with 66 unsorted rows and a large image: all 66 are saved with the right times;
  - a fake visit form: the right reading for 巡診日; changing the date changes the match; a day with no reading stays empty;
  - picking a time column and a split date on the page, then reloading: no AI call and the same times;
  - no page button is ever pressed.
- **You, on the real pages:** read the pulse page, compare a few times with the table, then prepare the visit form **without submitting**.

## Limits
- Each measurement page (pulse, temperature and so on) must be opened and read once; the app doesn't visit pages by itself.
- Only the rows shown are saved. Use the page's own date filter to show older ones.
- Saved readings still exist only in this browser, with no backup.
