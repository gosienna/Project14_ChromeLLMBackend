# Workflow chat: a "Context" view of what the LLM sees

## Context

The workflow canvas chat ([src/ui/workflow/chat.ts](src/ui/workflow/chat.ts)) creates each scope's session with a long system prompt (`systemPrompt()` in [src/ui/workflow/page.ts:208](src/ui/workflow/page.ts#L208): role text + `SCRIPT_API` + a JSON summary of the workflow) and the enabled tool declarations (`declarations(listTools(), { workflow: true })`). None of this is visible to the user. The only trace today is the per-reply **Raw** toggle (from `streamReply` → `replyRaw`), which appears only after a reply and is buried in each bubble.

Two things are hidden that matter:
- **The prompt is frozen at session creation.** The workflow summary is a snapshot; after the chat (or the user) changes steps/components, the session still sees the old summary until the backend or tools change.
- **Local/prompted backends render tools into the prompt text** (`offscreen/tools/prompted.ts`), so "what the model sees" differs from the declarations. The engine trace (`trace.prompt` / `trace.request`) has the exact form.

Goal: a read-only **Context** panel in the workflow chat that shows, for the selected scope, the system prompt and tools the session actually got, whether they're stale against the current workflow, and the exact payload of the last generation round.

## Approach

### 1. Record what each session was created with — `src/ui/workflow/chat.ts`
- Extend `ChatState` with `sent: { system: string; tools: ToolDecl[]; history: number; backend: string; at: number } | null` and `lastTrace: TraceEntry | null`.
- In `ensureSession`, build `system` and `tools` once, pass them to `create`, and store them in `s.sent` (history = `s.transcript.length`). Clear `sent` in `drop()`.
- Pass `onTrace: (t) => { s.lastTrace = t; context.refresh(); }` to `streamReply` (see 2).

### 2. Let callers see traces — `src/ui/chat/reply.ts`
- Add optional `onTrace?(t: TraceEntry): void` to `ReplyOptions`; call it next to `raw.add(t)`. Playground unaffected.

### 3. The Context panel — new `src/ui/workflow/context.ts`
A small class `ChatContext` (pattern after `PendingRaw` in [src/ui/playground/raw.ts](src/ui/playground/raw.ts)): `toggle` button ("Context") + `panel` element, `refresh()` re-renders when open. Deps: current scope label, backend, `ChatState` (sent + lastTrace), `systemPrompt(scope)`, and `declarations(await listTools(), { workflow: true })`.

Sections (each a `<details>`, reusing `.pg-raw`, `.pg-raw-section`, `.pg-prompt` styles and `mountJsonTree` from [src/ui/json-tree.ts](src/ui/json-tree.ts)):
1. **Header row** — `Scope · backend`, and a status:
   - no session yet → "Not sent yet — showing what the next message will send"
   - session open and current prompt/tools equal `sent` → "Session created <time>"
   - differs → warn text "The workflow or tools changed since this session started; the model still sees the older context" + **Refresh context** button (calls `chat.refreshContext()`: `drop(s)` so the next message re-creates the session with the current prompt; the transcript is already replayed via `initialPrompts`).
2. **System prompt** — `<pre class="pg-prompt">` of `sent.system` (or the would-be prompt), with character count and a rough `~N tokens` (chars/4, labelled approximate). When stale, a second collapsed "Current (next session)" block.
3. **Tools (N)** — one row per declaration: name, description; schema collapsed in a json tree. Same sent/current logic.
4. **Last request to the model** — if `lastTrace`: "Sent to <engine>, round R", the rendered prompt (`trace.prompt`, which for local engines includes the tool instructions) and the request JSON tree. Otherwise "Appears after the first reply." Note that each reply's Raw button has every round.

### 4. Wire it in — `chat.ts` / `page.ts`
- `WorkflowChat` constructs `ChatContext`, adds `context.toggle` to the composer's `left` (next to the heading) and `context.panel` to `above` (Composer already supports `above`, as the playground uses it).
- Call `context.refresh()` from `show()` (scope switch), after a reply, in `reset()`, `markToolsStale()`, and from `page.ts` `commit()` (workflow changed → staleness may change; refresh only re-renders while open, debounce ~250 ms like the playground preview).
- Export `systemPrompt` dep unchanged; no new deps from page.ts beyond the commit hook (`chat.workflowChanged()`).

### 5. Styles — `src/ui/style.css`
Reuse `pg-raw*`. Add only `.wf-ctx` layout (max-height with scroll inside the narrow side panel, tool list spacing) and a stale badge using existing `warn-text`.

### Not changing
No protocol, router or host changes: everything comes from data the page already builds plus the existing `trace` responses on the `llm-playground` port. Read-only — no editing of the prompt (the playground's Edit JSON stays playground-only).

## Files
- `src/ui/workflow/context.ts` (new), `src/ui/workflow/chat.ts`, `src/ui/workflow/page.ts`, `src/ui/chat/reply.ts`, `src/ui/style.css`
- `e2e/workflow.spec.ts` (new test), `docs/STATUS.md`, CLAUDE.md layout line for `workflow/` (mention `context.ts`)

## Verification
- `npm run typecheck`, `npm test`.
- `npm run test:e2e` with a new test in `e2e/workflow.spec.ts`: open canvas → Chat → click **Context** → panel shows "Not sent yet", system prompt contains "You help the user build a workflow" and the tools list includes `workflow_get`; send a message (echo engine) → status shows "Session created" and "Last request" shows the engine; add a step via the canvas → stale warning + Refresh context appears; click it → warning clears.
- Manual: load `dist/` unpacked, open a workflow with a local model and a cloud provider, compare the Context panel's last request against the reply's Raw view.
