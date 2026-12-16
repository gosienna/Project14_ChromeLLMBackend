# Give the workflow LLM every block error (block_run, run_tests, workflow_get)

## Context
The user wants the workflow chat's LLM to receive block errors such as `api.llm: … does not accept images`, so it can fix blocks and its test tools are more useful.

What the LLM gets today:
- `block_run` returns `error` plus the last 50 `logs`. `run_tests` returns `error`, `appErrors` and `logs`.
- An **uncaught** error reaches it: as `error` for a once `main.js` (via `block-fail`), or as an `error:` log line / appError for an unhandled rejection in a UI or live block.

Gaps:
1. **The block catches the failed api call** (for example, it shows the error in its own UI). The LLM sees nothing: the rejection is only posted back to the frame (`blocks.ts:338-346`, `testing.ts:380-393`).
2. **`block-fail` and `api.fail()` messages never become log lines** (`blocks.ts:319-327`). They are only in `error`, so the log reads as if nothing went wrong.
3. **Tests can't hit the error at all.** The mocked `api.llm` (`test-api.ts:186-193`) never validates its input or checks whether the backend reads images. A test with `images` passes even when the real call would fail.
4. **Runs the user starts** (clicking Run, a live block's UI) show up in `workflow_get` only as `lastRun.error`. Errors a running block reports (`runner` `b.errors`) aren't visible there.

## Changes

### 1. Log every failed api call
- `src/ui/workflow/blocks.ts`, `case "app-api"` reject branch: `this.host.log(target.id, \`error: api.${method}: ${msg}\`)`.
  - Skip `log`, so it doesn't loop.
  - Keep the frame reply unchanged.
- `src/ui/workflow/testing.ts`, `case "app-api"` reject branch: the same line into the session's logs, which already flow to `results[].logs`.
- Also apply it to the test file's own api calls where they pass through the same handler, so `t.real("llm")` failures show up too.
- Result: caught errors appear in `block_run.logs` and `run_tests.logs`.

### 2. Log block failures
- `blocks.ts` `case "block-fail"`: `this.host.log(b.id, \`error: ${message}\`)`, the same format as `app-error`.

### 3. Make the mocked `api.llm` fail like the real one
- `src/ui/workflow/test-api.ts` `fake("llm")`:
  - Parse the input with `llmInput` (exported from `runtime.ts:138`), so bad shapes throw the real messages.
  - If it has `imageRefs`, resolve them with `imageInput` (`runtime.ts:175`) through a new host read, so a missing file or bad type throws.
  - Then ask the host whether the backend accepts images and, if not, throw `"<backend> does not accept images"`.
- Add `llmImages(scope, use?): Promise<{ backend: string; images: boolean }>` and `readFile(scope, name)` to the test host interface (`test-api.ts:16` / `TestHost` in `testing.ts:30`).
  - The page implements them with `resolveLlm` (`model.ts:455`), as `runtime.ts:361` does, plus an `info` request on `deps.client`, as `chat.ts:113-121` does, with results cached per backend.
- This is a read: it uses no tokens and needs no `t.real`.

### 4. Running/last-run errors in `workflow_get`
- `describeWorkflow` (`src/ui/tools/workflow.ts:164`): `lastRun` also carries the last 5 `error:` lines from its `logs`.
  - A block running here adds `errors` (the last 3 from `runner.get(id).errors`), through a new optional `WorkflowHost.errors?(blockId)` next to `where` (`workflow.ts:74`), bound in `page.ts`.

### 5. Docs and tool text
- `block_run` and `run_tests` descriptions: say that logs include `error: api.<method>: …` for failed api calls, even ones the block caught.
- `run_tests`: say that mocked `api.llm` still checks images against the block's backend.
- `page.ts:538` api reference: same note.
- `docs/STATUS.md`: one line.
- Figures: `workflow-mode.svg` shows tests/run sequence. Check whether it labels what results carry. Update and re-render it only if it does.

## Verification
- `npm run typecheck`, `npm test`.
  - Unit test: the test-api fake throws on images when the host says `images: false`, and on a malformed input.
- `e2e/workflow.spec.ts` (echo engine, which reads images, so stub the host check or use a role on a text-only test backend if one exists):
  - A once block that does `try { await api.llm({ prompt: "x", images: ["nope.png"] }) } catch {} api.done(1)`: `block_run` logs contain `error: api.llm:`.
  - A block calling `api.fail("nope")`: logs contain `error: nope`.
  - `run_tests` on a test that mocks llm and calls with images on a text-only backend: the result's logs/error show `does not accept images`.
- `npm run test:e2e`.
- Manual: select a text-only Ollama model in the chat, ask the assistant to write and run a block that sends an image, and confirm it sees the error in `block_run` and in `run_tests`.
