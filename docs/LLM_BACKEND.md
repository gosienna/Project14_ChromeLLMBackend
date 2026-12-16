# LLM backend call and the core run loop

How one `session.prompt()` travels from a web page to a model and back, and the loop in the
offscreen host that drives generation, tool calls, trimming, stalls and aborts. Written against
the code as of 2026-12-16 (branch `chrome-side-panel`). For the whole extension see
[architecture.svg](architecture.svg).

## 1. The path

```mermaid
flowchart LR
  subgraph TAB["Web page tab"]
    P["Polyfill<br/>MAIN world<br/>window.LanguageModel"]
    B["Bridge<br/>ISOLATED world<br/>schema check"]
  end
  subgraph SW["Service worker"]
    R["Router<br/>origin from sender<br/>consent gate, limits, caps<br/>backend chain + API keys"]
  end
  subgraph OFF["Offscreen host"]
    H["Host<br/>sessions<br/>run loop"]
    LR["LocalRuntime<br/>one model, FIFO"]
    CB["CloudBackend<br/>provider adapters"]
  end
  E["Engines<br/>wllama, WebLLM,<br/>Transformers.js, Nano"]
  API["Provider APIs<br/>Anthropic, Gemini,<br/>OpenAI-compatible"]
  UI["Playground and<br/>workflow canvas"]

  P <-->|"MessageChannel + nonce"| B
  B <-->|"port llm-page"| R
  UI <-->|"port llm-playground"| R
  R <-->|"port llm-host"| H
  H --> LR --> E
  H --> CB -->|"fetch, user's key"| API
```

The life of one prompt, including one tool round:

```mermaid
sequenceDiagram
  autonumber
  participant Page as Page (polyfill)
  participant Br as Bridge
  participant R as Router
  participant H as Host
  participant BE as Backend

  Page->>Br: prompt {id, sessionId, input}
  Br->>R: forward over port (schema re-checked)
  Note over R: origin = port.sender.origin<br/>gate, rate limit, daily and monthly caps<br/>rid = conn.id, add to inFlight
  R->>H: HostRequest {rid, origin, owner, limits}
  Note over H: queue on session.chain
  H->>BE: generate(messages, opts, signal)
  loop streamed output
    BE-->>H: text delta
    H-->>R: chunk
    R-->>Page: chunk (via bridge)
  end
  BE-->>H: return {usage, toolCalls}
  H-->>R: tool-call {callId, name, arguments}
  R-->>Page: tool-call
  Note over Page: page runs its own execute()
  Page->>R: tool-result {target, callId, result}
  Note over R: counts result against<br/>per-minute token budget
  R->>H: tool-result
  H->>BE: generate(... + tool results)
  BE-->>H: text deltas, then {usage}
  H-->>R: chunk(s), then done {inputUsage} + usage
  Note over R: append usage log<br/>remove from inFlight
  R-->>Page: done, prompt() resolves
```

Every hop is a long-lived port; one request is identified end to end by its **rid**, the router's
`<connection key>.<page id>`, so ids from different tabs never collide in the host.

### Page → router

- The polyfill sends `{ kind: "prompt", id, sessionId, input }` and registers a `pending` entry
  with `onChunk`, `onReasoning`, `onToolCall`, `onDone` callbacks
  ([polyfill.ts:60-89](../src/polyfill/polyfill.ts#L60-L89)). Tool `execute()` functions never
  leave the page; only their declarations were sent at `create()`.
- The bridge validates the message and relays it to the worker over a `chrome.runtime` port.

### Router: the trust boundary

[router.ts](../src/background/router.ts)

- **Origin** comes only from `port.sender.origin` (top frame, http/https) —
  [router.ts:174](../src/background/router.ts#L174). `parsePageRequest` re-checks the schema.
- `handlePageRequest` ([router.ts:328](../src/background/router.ts#L328)) loads site, permission,
  once-grant and settings, then runs `gate()` from `policy.ts` (consent).
- For `create`, it resolves the **backend chain**: the site's backend, then allowed fallbacks
  (`backendChain`, [router.ts:240](../src/background/router.ts#L240)). Each entry is a
  `BackendSpec`: `local` (catalog model, engine pin, reasoning) or `cloud` (provider, model,
  **API key** read here from the keystore). `create({ model })` is honoured only if the id is in
  the router's own `siteModels` list. Consent is asked here if the gate says "ask".
- For `prompt`/`append`: per-origin tokens-per-minute (`TokenRateLimiter`), the site's daily cap
  and the provider's monthly cap, all on an *estimate* of the input; the real output tokens are
  recorded when `done` arrives.
- `forward()` ([router.ts:518](../src/background/router.ts#L518)) records the request in
  `inFlight`, adds `origin`, `owner`, `limits`, `idleUnloadMinutes` (and `backends` for create)
  and posts it to the host via `sendToHost` ([host-link.ts](../src/background/host-link.ts)),
  which creates the offscreen document on demand and reconnects if the port died.
- The `llm-playground` port (playground and workflow canvas only) skips the site gate, names the
  backend itself, may attach images, and gets `trace` and `tool-input` messages.

### Router ← host

`onHostMessage` ([router.ts:540](../src/background/router.ts#L540)) looks the rid up in
`inFlight`, appends a usage-log entry when the message carries `usage`, remembers which backend
a new session got (for spend caps) and which sessions opted into reasoning, and forwards the
response only if `deliversTo(kind, isPlayground, wantsReasoning)` allows that kind for that
caller. Terminal kinds (`result`, `done`, `error`) clear `inFlight`. If the host port drops, every
in-flight request fails with `OperationError: The model host stopped`
([router.ts:591](../src/background/router.ts#L591)).

## 2. The backend contract

[backend.ts](../src/offscreen/backend.ts) — one interface for local engines and cloud providers:

```ts
generate(messages, opts, signal): AsyncGenerator<string /* text delta */, GenerateResult /* usage + toolCalls */>
```

`GenerateOptions` carries `temperature`, `topK`, `maxTokens`, `tools`, `reasoning`, and side
channels: `onReasoning`, `onToolInput` (tool-call arguments as they stream), `onTrace`
(playground), `onWire` / `onActivity` (cloud call stages and byte arrivals, for the stall
watchdog). Other members: `availability`, `prepare` (download/load), `contextWindow`,
`maxInput`/`maxOutput`, `acceptsImages`, `countTokens`, `toolMode`.

| Backend | File | What `generate` does |
|---|---|---|
| `LocalBackend` | [local-runtime.ts:252](../src/offscreen/local-runtime.ts#L252) | Enters the runtime's FIFO, `ensure()`s the model is loaded, delegates to the engine (`wllama`, `webllm`, `transformers`, `nano`, `dummy` in `engines/`) |
| `CloudBackend` | [cloud-backend.ts](../src/offscreen/cloud-backend.ts) | Calls the provider adapter (`anthropic`, `gemini`, `openai-compat` in `adapters/`) through `watchedFetch`, which reports wire stages and every body chunk |
| `PromptedTools` | [tools/with-tools.ts](../src/offscreen/tools/with-tools.ts) | Wrapper for backends without native tool calling: rewrites the conversation with tool instructions and parses calls out of the streamed text |

The host picks the first entry of the chain whose `availability()` isn't `unavailable`
(`pickBackend`, [host.ts:113](../src/offscreen/host.ts#L113)); there is no mid-session fallback.

### Local runtime

[local-runtime.ts](../src/offscreen/local-runtime.ts) holds **one loaded model** for every site:

- `ensure()` ([:130](../src/offscreen/local-runtime.ts#L130)) loads (downloading if needed) the
  requested model with an `nCtx` context, unloading any other first. A different context size is
  a reload, since the KV cache is sized at load. Concurrent callers for the same key share one
  load promise.
- `turn()` / `exclusive()` ([:199](../src/offscreen/local-runtime.ts#L199),
  [:238](../src/offscreen/local-runtime.ts#L238)) form a **global FIFO**: one local generation at
  a time across all sessions and sites. Aborting while queued leaves the line; aborting while
  running releases the turn at once (`untilAborted`), and an engine still busy 5 s later is
  treated as stuck and unloaded (`abandon`), so a wedged engine can't hold the queue.
- `touch()` restarts the idle-unload timer after the last generation, freeing GPU memory.

```mermaid
flowchart TD
  G(["LocalBackend.generate"]) --> T["turn: join the global FIFO"]
  T -->|"aborted while queued"| AQ(["AbortError, leaves the line"])
  T --> E{"requested model loaded<br/>with the same context size?"}
  E -->|yes| RUN
  E -->|no| L["unload current model<br/>download if needed, load engine"]
  L --> RUN["engine.generate streams deltas"]
  RUN -->|done| REL["release turn<br/>start idle-unload timer"]
  RUN -->|aborted| GR{"engine stops<br/>within 5 s?"}
  GR -->|yes| REL
  GR -->|no| UN["abandon: unload the stuck engine"] --> REL
  REL --> NEXT(["next queued generation"])
  REL -.->|"idle for idleUnloadMinutes"| IDLE(["unload, free GPU memory"])
```

## 3. The core run loop (`prompt` in the host)

[host.ts:356-505](../src/offscreen/host.ts#L356-L505). Two levels of ordering:

1. **Per session**: prompts on one session chain on `s.chain`, so history stays consistent.
   Different sessions run concurrently (cloud), but local generation is still serialized by the
   runtime FIFO.
2. **Per prompt**: a loop of **rounds**. A round is one `generate()` call; the loop continues
   only while the model calls tools.

```mermaid
flowchart TD
  A(["prompt request arrives"]) --> Q["Wait on session.chain<br/>earlier prompts of this session finish first"]
  Q --> W["working = history + input<br/>keepFrom = last input message"]
  W --> F["fitToQuota<br/>drop oldest turns, then clip text"]
  F -->|"still over quota"| QE(["QuotaExceededError"])
  F --> L{"session has tools and<br/>round = limit?"}
  L -->|"no"| O
  L -->|"yes, extension chat"| ASK["send tool-limit<br/>wait for the user's tool-limit-reply"]
  L -->|"yes, website or api.llm"| O
  ASK -->|"Continue for N"| MORE["limit = limit + N"] --> O
  ASK -->|"Answer now"| O
  ASK -->|"abort while waiting"| AB
  O{"round below limit<br/>and session has tools?"}
  O -->|yes| T1["offer tools, send tool-round<br/>countdown note in the last 3 rounds"]
  O -->|"no, has tools"| T2["final round: tools not callable<br/>note: tool limit reached"]
  O -->|"no tools"| T0["no tools"]
  T1 --> G
  T2 --> G
  T0 --> G
  G["backend.generate<br/>maxTokens = min of output caps<br/>and room left in quota"] --> S["Stream: send chunk, reasoning,<br/>tool-input; each resets the watchdog"]
  S -->|"silent for 300 s local / 180 s cloud"| ST(["OperationError: stalled"])
  S -->|"abort signal"| AB(["AbortError"])
  S --> D["Generation returns usage and toolCalls<br/>append assistant turn to working"]
  D --> C{"tool calls?"}
  C -->|no| DONE["history = working<br/>send done + usage"]
  DONE --> END(["prompt resolves"])
  C -->|yes| TC["send tool-call to the page per call<br/>wait for every tool-result"]
  TC -->|"abort while waiting"| AB
  TC --> TR["append tool results to working<br/>round = round + 1"]
  TR --> F
```

The same loop as pseudocode:

```
working = history + input
keepFrom = index of the prompt's last message          // never trimmed
for round = 0, 1, …:
    messages, tokens = fitToQuota(working, keepFrom)    // trim oldest turns, then clip text
    if tools and round == limit and askAtToolLimit:     // extension chats only
        limit += await askToolLimit()                   // user: Continue for N (N > 0) or Answer now (0)
    offered = tools if round < limit else none          // limit = Settings → Limits → Tool rounds (8)
    note = countdown (last 3 rounds) or "limit reached" (final round), added to a copy of the last message
    maxTokens = min(user output cap (local), model maxOutput, quota − tokens − toolTokens, ≥16)
    start stall watchdog (local 300 s, cloud 180 s of silence)
    for delta in backend.generate(messages + note, opts, roundSignal):
        respond chunk; reset watchdog                   // reasoning, tool-input, activity also reset it
    working = messages + assistant(out, toolCalls)
    if no tool calls: break
    results = await all callTool(...)                   // page runs execute(), sends tool-result
    working += tool messages
s.history = working; respond done (+ usage for the log)
```

Details that matter:

- **Context fitting** — `fitMessages` ([host.ts:183](../src/offscreen/host.ts#L183)) drops the
  oldest non-system turns (a tool call together with its results) until `countTokens` fits the
  quota, then clips the system prompt, then earlier turns. Still too long → `QuotaExceededError`.
  The quota is the model window (capped by the user's "Max context tokens" for local models);
  tool declarations get their share, but history always keeps at least half.
- **Tool calls** — `callTool` ([host.ts:251](../src/offscreen/host.ts#L251)) sends the page a
  `tool-call` with a host-made `callId` and waits in `toolWaiters` keyed `rid:callId`. The page's
  `#runTool` runs `execute()` and replies `tool-result`; the router scopes `target` to the
  connection and counts the result against the per-minute budget; the host accepts it only from
  the same origin. All calls of a round run in parallel.
- **Tool-round limit** — `limit` starts at Settings → Limits → **Tool rounds per message**
  (`limits.maxToolRounds`, default 8, 1–100), for every backend and caller.
  - *Countdown*: during the last 3 rounds that offer tools, a note ("N rounds of tool calls
    left…", then "this is your last round…") is added to the last message of what that generation
    is sent ([tool-rounds.ts](../src/offscreen/tool-rounds.ts)). The session history never keeps
    it. The extension UI also gets a `tool-round` message per round and shows "tool round N of M"
    in the chat's status row.
  - *At the limit, extension chats* (the playground and workflow chats; they set
    `askAtToolLimit` on the prompt's envelope) get `tool-limit`, and the prompt waits in
    `limitWaiters`. The chat shows a card: **Continue for [N] more rounds** sends
    `tool-limit-reply { more: N }` and raises the limit; **Answer now** sends `more: 0`. Stop
    aborts the wait. `tool-limit-reply` is accepted only on the `llm-playground` port.
  - *At the limit, everyone else* (websites, workflow blocks' `api.llm`): no question; the next
    round is the final one.
  - *Final round*: offered no callable tools, with a "Tool limit reached… answer with what you
    have" note. It passes `toolChoice: "none"`: Anthropic still gets the tool list (it rejects
    tool turns without tool definitions) plus `tool_choice: none`. Local engines, the
    prompted-tools wrapper, OpenAI-style APIs and Gemini drop the list.
- **Stall watchdog** — each round has its own `AbortController` linked to the prompt's. Any
  output (text, reasoning, tool input, raw bytes from a cloud stream) resets the timer; silence
  aborts the round with an `OperationError` that names where a cloud call stopped (no response,
  response but no body, stream stopped).
- **Abort** — page `AbortSignal` → `abort` request → router drops it from `inFlight` → host
  aborts the prompt's controller, which aborts the round, rejects pending tool waits, and
  releases the local FIFO. `destroy()` aborts every running prompt of that session; Force stop in
  the UI (admin `stop`) aborts every running rid of an origin.

```mermaid
flowchart LR
  PA["page AbortSignal"] --> AR["abort request"] --> RC["router: drop from inFlight"] --> HC
  DS["session.destroy()"] --> HC
  FS["Force stop in the UI"] --> HC
  HC["host aborts the<br/>prompt's controller"] --> RS["round signal aborts"]
  HC --> TW["pending tool waits<br/>reject with AbortError"]
  RS --> GEN["engine or fetch stops"]
  RS --> FIFO["local FIFO turn released<br/>stuck engine unloaded after 5 s"]
```
- **Live usage** — for the extension UI, `usage` messages report exact tokens at round start
  and end and an estimate (chars/4) every 250 ms while streaming.
- **Errors** — anything thrown becomes `{ kind: "error", name, message }` with a Prompt API
  `DOMException` name (`toWireError`), and the polyfill rejects with `new DOMException(...)`.

## 4. Sessions and lifecycle

- Sessions live only in the host's memory (`sessions` map): id, origin, owner (router
  connection), backend, history, tools, temperature/topK, quota, usage. Bound to their origin;
  `getSession` rejects others.
- `create` ([host.ts:296](../src/offscreen/host.ts#L296)) evicts the origin's least recently
  used idle session when at `maxSessions`, picks the backend, `prepare()`s it with `progress`
  messages (download), wraps it with `withTools` if tools were declared, fits `initialPrompts`.
- `clone` copies history; `append` adds input without generating; `measure` counts tokens.
- When a page's port closes, the router sends `releaseOwner` and its sessions are destroyed;
  revoking a site sends `revokeOrigin`.
- The host posts `keepalive` every 20 s while busy so Chrome doesn't stop the worker mid-download.
  If the worker restarts, the host keeps its sessions and the page reconnects under a new owner.

## 5. Where to look when something breaks

- Request diagnostics (ids, kinds, timings, wire stages; never content): `DiagLog` in the router
  and the host, shown by the workflow chat's **Diagnostics** button and `npm run test:live`'s
  saved reports in `test-results/live/`.
- `npm run test:e2e` covers the whole path with the echo engine; `npm run test:live` runs real
  backends.
