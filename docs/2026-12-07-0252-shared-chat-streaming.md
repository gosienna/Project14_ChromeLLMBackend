# Shared chat UI + live streaming of reasoning and tool calls

## Context
The playground ([src/ui/playground.ts](src/ui/playground.ts)) and the workflow canvas chat ([src/ui/workflow/chat.ts](src/ui/workflow/chat.ts)) talk to the backend through the same `LlmClient`, but each builds its own chat UI: duplicated `toolCard`, bubbles, markdown painting, Enter/Stop handling. The two have also drifted apart. The workflow chat drops reasoning, has no raw trace, no tool-result image grid and no context usage. The playground has no wait/stall watchdog.

Second, users can't tell whether the model is working. Answer text streams, but:
- reasoning streams into a box that starts collapsed (playground) or is discarded (workflow);
- while the model writes a **tool call**, nothing at all reaches the page. Prompted backends hold the call back in `ToolCallParser` ([src/offscreen/tools/prompted.ts](src/offscreen/tools/prompted.ts)), and native ones accumulate the JSON (`ToolCallAccumulator` in [tools/openai.ts](src/offscreen/tools/openai.ts), `input_json_delta` in [adapters/anthropic.ts](src/offscreen/adapters/anthropic.ts)). In the workflow chat, `component_write` calls with whole scripts are long, so the reply looks frozen for a long time. With native tools, the host's stall timer (`alive()` in [host.ts](src/offscreen/host.ts) ~L316) isn't fed during that time either.

Goal: one chat component used by both pages, showing every part of the reply as it streams: answer, reasoning, and tool-call arguments while they are being written (from a new stream event).

## 1. New stream event: `tool-input` (extension UI only)
- **Backend hook**: `GenerateOptions.onToolInput?(index: number, name: string, delta: string)` in [backend.ts](src/offscreen/backend.ts).
  - Native: `ToolCallAccumulator.add` gets an optional callback that fires per `function.arguments` fragment (used by [openai-compat.ts](src/offscreen/adapters/openai-compat.ts) and [wllama.ts](src/offscreen/engines/wllama.ts)). Anthropic fires it on `input_json_delta`. Gemini sends whole calls, so it fires once with the full args.
  - Prompted: `ToolCallParser` reports what it appends to `this.call` (tag mode) or `this.json` (bare-JSON mode). The name is `""` until it can be parsed. `PromptedTools.generate` in [with-tools.ts](src/offscreen/tools/with-tools.ts) forwards it to `opts.onToolInput`.
  - Dummy: `/tool name {json}` streams the args in a few `onToolInput` slices with the existing 5 ms delay, so e2e can see it.
- **Host** ([host.ts](src/offscreen/host.ts)): pass `onToolInput` → `alive()` + `respond(rid, { kind: "tool-input", round, index, name, text })`. This also fixes the stall timer during long native tool calls.
- **Protocol** ([shared/protocol.ts](src/shared/protocol.ts) `PageResponse`, plus host-protocol if responses are typed there): add the kind.
- **Policy** ([background/policy.ts](src/background/policy.ts) `deliversTo`): `tool-input` goes only to the playground port, like `trace`. Pages never see it, so the polyfill and bridge don't change. Unit test in the existing policy test.
- **Client** ([ui/llm-client.ts](src/ui/llm-client.ts)): `Handlers.onToolInput?(r)`, dispatched in the port listener.

## 2. Shared chat component: `src/ui/chat/`
Move what both pages duplicate into one module and have both pages use it.
- `chat/log.ts`: `ChatLog`, which owns the `.pg-log` element. It provides `bubble(role, …children)`, `notice(text)`, `clear(emptyText)`, and the playground's follow-to-bottom scrolling (`followLog` + MutationObserver/ResizeObserver from playground.ts L218-238). The workflow chat makes one `ChatLog` per scope instead of a bare div.
- `chat/tool-card.ts`: the single `toolCard` (playground version, with `imageGrid`, plus the workflow version's `el.open = true` on ask). Add `draft(name)` / `appendArgs(text)` so a card can be created from `tool-input` events and filled in as text arrives. When the matching `tool-call` arrives, the same card is reused (match by order within the round) and its args are replaced with the parsed JSON.
- `chat/reply.ts`: `streamReply(log, opts)`, which runs one assistant turn. Both `submit()`s call it after their own pre-work (attachments, edited payload, tools-stale notice).
  - Inputs: `client`, `backend`, `session` (or `ensureSession(onProgress)`), the user `input` message, `runTool(call, card)`, `renderMarkdown: () => boolean`, and an optional `raw` (playground `replyRaw()`; the workflow now gets it too).
  - Renders inside the bubble, in stream order:
    - thinking box: **open while reasoning streams**, collapsed with summary "Thought" once answer text starts;
    - answer text (markdown painted once per animation frame, as today);
    - draft tool cards streaming their args;
    - final tool cards and results.
  - Status row while pending (`.pg-status`, `role="status"`): animated dots plus the phase: "Loading model 40%", "Waiting for the model 3 s", "Thinking…", "Writing…", "Writing tool call `component_write`…", "Running `component_write`…". Wait times are shown after 10 s, as the workflow chat does today. Removed on finish.
  - Moves the workflow chat's watchdog (`SILENT_PORT_MS` reconnect, `toolsRunning` counter) here, so the playground gets it too.
  - Returns `{ answer, inputUsage }`; aborts show "Stopped"; errors are shown as today.
- `chat/composer.ts`: textarea + Send/Stop button + Enter-submits-unless-busy + `setBusy`. Takes extra slots for the left side of the row and before the textarea (playground: attach, tray, raw toggle, note, usage; workflow: heading, New chat, usage).
- Keep the `pg-*` class names so CSS and e2e selectors keep working. Caret fix in [style.css](src/ui/style.css): put the blinking `▍` on the last child of `.pg-md` while pending (`.pg-pending .pg-md > :last-child::after`) instead of after the block, and don't show it when the text is empty (the status row covers that).

## 3. Wire up the pages
- [playground.ts](src/ui/playground.ts): keeps backends, attachments/images, edited raw payloads, session options, markdown toggle. Its bubble/toolCard/handleToolCall/scroll/paint code is replaced by the chat module. The file should shrink by roughly 200 lines.
- [workflow/chat.ts](src/ui/workflow/chat.ts): keeps per-scope state (transcript, session, backend), `ensureSession` with the system prompt and workflow tools, and the result caps. The UI is built from `ChatLog` + `Composer` + `streamReply`. New for the workflow chat: thinking box, raw trace toggle per reply, tool-result images, and "Context N / quota tokens" in the composer row. `toolCard` export moves to the chat module (check imports with `grep -rn "toolCard" src`).
- Docs: CLAUDE.md layout line for `src/ui/chat/`; the router rule mentions `tool-input` alongside `trace`. Update [docs/STATUS.md](docs/STATUS.md).

## Verification
- `npm run typecheck`, `npm test`. New unit tests:
  - `ToolCallParser` reports call deltas (tag mode and bare-JSON mode) and never leaks them into answer text;
  - `ToolCallAccumulator` callback;
  - `deliversTo("tool-input", false) === false`.
- `npm run test:e2e`. Existing playground/workflow specs must pass unchanged. New cases using the echo engine:
  - playground `/think x` shows an open thinking box while streaming that ends as "Thought";
  - workflow chat shows a thinking box and a raw toggle;
  - `/tool <name> {…}` shows a draft card whose args fill in, then becomes the "done" card;
  - a `.pg-status` row is visible during a `/hang` reply and gone after Stop.
- Manual: load `dist/`, ask a cloud model (native tools) in the workflow chat to write a large script. Confirm that the tool-call args stream into the card and the reply never looks frozen.
