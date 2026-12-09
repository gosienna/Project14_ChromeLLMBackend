# Workflow tests: a `run_tests` tool the LLM uses to test apps, step scripts and modules

## Context

The workflow LLM can't check its own work. `step_run` really runs a step, so it spends tokens, writes data and opens tabs. `app_preview` returns only `"ok"` or the first `App error: <message>`, with no location and no view of the page. The LLM can't click, read or assert anything in an app, and it can't test a module at all.

This change adds saved test files and a `run_tests` tool. Test files are script components named `*.test.js` and run in the existing tool sandbox, using a small API that works like Playwright's. That API can:
- drive the app in a hidden sandbox frame;
- run a step's script with a given input;
- load modules and call their tools.

By default, API calls from the code under test are faked:
- reads see real data;
- writes go to a throwaway copy;
- `llm`, `tool` and `tabs` use canned replies or stubs.

A test can opt in to real calls, which asks the user first; auto-run skips the prompt. Every failure comes back as the component name, line, column and source line: in the test file, the app's scripts or the step script. The LLM can then go to the line that failed and fix it. App errors in the normal preview get the same mapping.

Decisions from the user: fake calls by default with an opt-in for real ones; tests saved as components; targets are apps, step scripts, modules and better app errors.

## Step 0: new branch

- Before any edit, run `git checkout -b workflow-tests` from the current `app-steps` branch.
- `app-steps` has uncommitted work (app steps, `step-channel.ts` and the rest). This change builds on that work, so the uncommitted changes come along to the new branch, untouched. Nothing gets committed unless you ask.
- Then copy this plan to `docs/<date>-workflow-tests.md`.

## What the LLM writes (test file format)

```js
// app.test.js (a script component in a step or in global)
test("adds a row from the LLM reply", async (t) => {
  t.mock.llm(["Paris"]);                       // canned replies, in order
  await t.app();                               // render this scope's app (or t.app("global"))
  await t.type("#q", "capital of France");
  await t.click("button#go");
  await t.waitFor(".row");
  expect(await t.text(".row")).toContain("Paris");
  expect(t.writes.data("rows")).toHaveLength(1); // fake writes, inspectable
});
test("step returns keywords", async (t) => {
  t.mock.llm(["a, b"]);
  const out = await t.step({ input: { text: "…" } }); // this scope's entry script, or t.step("Step 2", { script: "x.js" })
  expect(out.keywords).toEqual(["a", "b"]);
});
test("pdf module", async (t) => {
  const pdfjsLib = await t.module("pdfjs");
  expect(typeof pdfjsLib.getDocument).toBe("function");
  expect(await t.tool("pdf_text", { file: "a.pdf" })).toMatch(/Invoice/);
});
```

`t` API:
- **App:** `app(scope?)`, `click`, `type(sel, text)`, `select`, `check`, `press(key)`, `text(sel)`, `value(sel)`, `attr`, `count`, `exists`, `waitFor(sel | {text}, ms)`, `outline(sel?)` (a short text tree of roles, text, values and visible sizes), `evaluate(code)`, `appErrors()`, `allowErrors()`.
- **Steps, modules, real calls:** `step(target?, {input, script})`, `module(name)`, `tool(name, args)`, `real("llm" | "tool" | "tabs" | "writes")`.
- **Mocks and records:** `mock.llm(replies | {match: reply})`, `mock.tool(name, result)`, `calls` (the api calls made: method and a short preview of the arguments), `writes.data/vars/files(name)`, `log`.

`expect(v)` supports these matchers, each with `.not`: `toBe`, `toEqual`, `toContain`, `toMatch`, `toBeTruthy`, `toBeFalsy`, `toHaveLength`, `toBeGreaterThan`, `toBeLessThan`, `rejects`. It also accepts `describe` blocks.

## Implementation

### 1. Stack mapping shared by steps, apps and tests: `src/shared/stack.ts` (new, pure)
- Move the frame parsing from `describeError` in [tool-sandbox.ts](src/ui/tool-sandbox.ts) into `describeStack(name, message, stack, sources, headerLines)`. `sources` maps each sourceURL to its component name and lines. The result is `"TypeError: msg\n  at app.js (step 2) line 30:7: <source line>"`, up to 4 frames.
- `tool-sandbox.ts` imports it, so behavior is unchanged. It also exposes `globalThis.__describeError` so the test harness, which runs as a lib in the same frame, can map assertion failures.

### 2. Better app errors: [app.ts](src/ui/workflow/app.ts), [app-sandbox.ts](src/ui/app-sandbox.ts), [panel.ts](src/ui/workflow/panel.ts), [app-tab.ts](src/ui/app-tab.ts)
- `composeApp` adds `//# sourceURL=component/<name>` to each inlined `<script>`. It returns `sources` (name → lines, plus where each script starts in the composed document). That covers errors that arrive with only `about:srcdoc` and a line number.
- The shim posts `app-error` as `{ message, stack, filename, lineno, colno }`. It also reports `console.error`, `console.warn` and failed `workflowApi` calls as `app-console`.
- New pure function `locateAppError(err, sources)` in app.ts uses `describeStack`.
- `panel.preview()` collects errors until load plus a short settle time (about 300 ms). It returns all of them, mapped and capped. The status line shows the first one. `app_preview` therefore reports mapped errors with no change of its own.
- The app tab gets the same mapping.

### 3. Test agent inside the app: app.ts
- `composeApp(..., { test: true })` injects an agent script after the shim.
- The agent answers `test-cmd` messages, one per command: click, type, waitFor (MutationObserver plus polling with a timeout), outline, evaluate and so on. It posts back `test-result`.
- Selector misses fail with a clear message: `No element matches "#go" (buttons on the page: …)`.
- `app-sandbox.ts` relays `test-cmd` down, and `test-result` and `app-console` up.

### 4. Fake API: `src/ui/workflow/test-api.ts` (new)
- `TestSession` wraps `Runtime.handler(scope, log, opts)` from [runtime.ts](src/ui/workflow/runtime.ts).
- **Reads:** `data.get`, `vars.get/list`, `files.*` and `read` read from an in-memory write overlay first, then the real workflow.
- **Writes:** `data.set`, `vars.set/define/delete` and `files.save/delete` go to the overlay only. No `commit()` happens.
- **`llm`:** canned replies from `mock.llm`. With no reply left it throws `api.llm called but no reply is mocked (t.mock.llm([...]) or t.real("llm"))`.
- **`tool`:** stubs from `mock.tool`, falling back to active module tools when `module` is allowed. Otherwise it throws a similar error.
- **`tabs`:** blocked.
- **Opt-in real calls:** `real(kind)` passes calls through to the real handler. The first real kind in a run asks the user through `panel.confirmTool`, the same prompt step scripts use; auto-run skips it.
- Every call is recorded for `t.calls`.
- This file holds the pure parts: the overlay, mock queues, matching and recording. They are unit-tested with a stub handler.

### 5. Runner: `src/ui/workflow/testing.ts` (new) plus the harness lib `src/ui/workflow/test-harness.ts` (new)
- **The harness** is a plain function that defines `test`, `describe`, `expect` and `t` on top of `api`. It is sent as a `SandboxLib`, serialized with `toString()` (the build stays unminified) and loaded once per frame.
- **Running a test file:**
  - The runner prefixes a one-line header (`const {test, describe, expect} = __wfTest.session(api);`) on the same line as the file's first line, so line numbers don't move.
  - It appends `\nreturn __wfTest.runAll();` and runs the result with `Sandbox.run` from [shared/sandbox.ts](src/shared/sandbox.ts), with `name` set to the file name. Failures then say `app.test.js line 12`.
- **The api the test code sees:**
  - `STEP_METHODS`, served by the `TestSession`, so test code can read data;
  - `modules.code`, for `t.module`;
  - the `test.*` methods: `test.begin`, `test.mock`, `test.real`, `test.app`, `test.dom`, `test.step`, `test.tool`, `test.end`.
- **How the runner serves the `test.*` methods:**
  - `test.app` renders `composeApp(..., {test: true})` in its own app-sandbox iframe. The frame is kept off-screen (fixed position, 1024×768), not `hidden`, so layout and visibility checks work.
  - `test.step` runs the step's entry script, or the script it names, in a second `Sandbox` with `STEP_METHODS` served by the session. Step errors come back already mapped by `describeError`.
  - `test.tool` calls `ModuleToolRunner.run` or a stub.
- **Per test:** the session resets: a fresh overlay and mocks, and a fresh app frame on the next `t.app()`. Uncaught app errors make the test fail unless `t.allowErrors()` is called. Each test times out after 30 s; a whole run stops after 5 min. On a timeout the runner calls `reset()`.
- **Result** (capped at about 8 KB):
  `{ passed, failed, total, results: [{ file, scope, name, status: "pass"|"fail"|"error", ms, error?, appErrors?, logs? }] }`.
  `error` and each `appErrors` entry are mapped strings with the component, line and source line.
- **Collecting files:** `*.test.js` script components visible from the scope, or the one named. In the global scope, every step's tests run too.
- Tests are refused while the workflow is `untrusted`.

### 6. Model and tools
- [model.ts](src/ui/workflow/model.ts): add `isTestName(name)`. `syncEntry` never makes a test file the step's entry, and app composition never inlines one.
- [tools/workflow.ts](src/ui/tools/workflow.ts):
  - New tool `run_tests` (group `workflow`, `confirm: false` because calls are faked and real calls ask inside, `defaultEnabled: true`). Its arguments are `{ scope?, file?, name? (filter), code? (one-off test code not saved) }`.
  - `WorkflowHost` gains `runTests(opts)`.
  - The `app_preview` description says that errors come with locations.
- [page.ts](src/ui/workflow/page.ts):
  - `workflowHost.runTests` creates the runner with `runtime`, `panel.confirmTool` and `autoRuns`.
  - Add a "Tests" section to `SCRIPT_API`: the file format, the `t` and `expect` API, the fake-by-default rule, and "write tests next to the code, then run_tests after each change".
  - Add `run_tests` to the tool list line in `systemPrompt`.
- [panel.ts](src/ui/workflow/panel.ts) Run tab: add a "Run tests" button, enabled when the scope has test files, and a results list showing pass/fail, the error and the mapped location.
- Exports: tests are ordinary components, so [portable.ts](src/ui/workflow/portable.ts) needs no change. Check that a `.step.json` export includes them.

### 7. Docs
- CLAUDE.md layout: add `testing.ts`, `test-api.ts`, `test-harness.ts` and `shared/stack.ts`. State the rule: tests run only in the sandbox pages, fake by default, and real calls ask first.
- docs/STATUS.md: add the entry.
- On approval, first copy this plan into `docs/<date>-workflow-tests.md` (CLAUDE.md rule).

## Verification
- `npm run typecheck`, `npm test`. New unit tests:
  - `test/stack.test.ts`: frame mapping and header offsets.
  - `test/workflow-test-api.test.ts`: overlay reads and writes, mock queue exhaustion messages, real-call gating, call recording.
  - harness `expect` matchers, including `.not`, deep equality and failure messages.
  - `composeApp`: `sources`, sourceURL tags, test files never inlined.
- `npm run test:e2e`, new cases in [e2e/workflow.spec.ts](e2e/workflow.spec.ts), driving the chat with `/tool component_write` and `/tool run_tests` as the existing step_run test does:
  1. An app plus `app.test.js` that types, clicks and asserts text passes. The real dataset is unchanged afterwards (fake writes).
  2. A failing assertion reports `app.test.js line N` and its source line.
  3. A `throw` in `app.js` fails the test with `app.js line N`. `app_preview` reports the same location.
  4. A step test with `t.mock.llm` returns the expected output. Without a mock, it fails with the "no reply is mocked" message.
  5. `t.real("llm")` shows the confirm prompt; with auto-run on, there is no prompt.
  6. `run_tests` is refused on an untrusted, imported workflow.
- Manual: in a workflow canvas chat, ask the LLM to build a small app with tests, and watch it run `run_tests`, read the mapped error, fix the line and run again.
