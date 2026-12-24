# Agent CLIs (Codex, Claude Code, Gemini CLI, Grok) as backends, over ACP

Status: **draft, not approved.** The decisions at the end come first; decision 1 can change which agents ship.

## Context

The user wants agent CLIs installed on their computer to appear in Chat and Build as a new type of backend. They all speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP): JSON-RPC over the stdin/stdout of a local process. An extension can't start processes, so a small **helper** program does, reached through Chrome native messaging.

Goal of the first release: pick "Codex", "Claude Code", "Gemini CLI" or "Grok" in a backend picker and get a streamed answer, with the agent acting as a **plain model**. Its own file, shell and web tools are off. Letting agents act is a later, separate plan.

**What this adds over today's API-key backends.** The Claude, GPT, Gemini and Grok models are already reachable with API keys. In this release the gain is using a CLI's own sign-in, with no key in the extension. Where a vendor allows only an API key (see Sign-in), that agent gains little until agents may act.

## What was checked

Package versions as of 2026-12-24. "Measured" means run in this repo's cloud container, on Linux with Chromium 159.

| Fact | Source |
|---|---|
| Offscreen documents have no `chrome.runtime.connectNative`, even with the permission. So the **worker** must hold the connection. | measured |
| Messages from the helper must be under 1 MB (1,048,000 bytes of text passed, 1,048,576 failed). Messages to it may be up to 64 MiB. | measured |
| Chrome passes the calling extension's origin to the helper as its first argument. | measured |
| `connectNative` is undefined until `nativeMessaging` is granted. | measured |
| `nativeMessaging` may be an *optional* permission. | from memory; the prompt can't be clicked headless. **Check in step 0** |
| ACP protocol version 1 is the stable one. All four agents answered `initialize` with it. | measured |
| `@agentclientprotocol/claude-agent-acp` 0.119.2: images; system prompt, append and **override**; `_meta.claudeCode.options.tools: []` turns off built-in tools. Its default mode is **`auto`**, so the mode must always be set. | measured, adapter source |
| `@agentclientprotocol/codex-acp` 2.17.0: images; system prompt, append only; ephemeral sessions; modes `read-only`, `workspace-write`, `agent`, `agent-full-access`. | measured, its docs |
| `gemini --acp` (`@google/gemini-cli` 0.74.1): images and audio; no system prompt or session options capability. | measured |
| `grok agent stdio` (`@xai-official/grok` 1.0.116, xAI's own package, ACP built in): images; system prompt only through `_meta.systemPromptOverride`; sign-in with grok.com or `XAI_API_KEY`. | measured, its docs |
| Grok in ACP mode **silently ignores** `--tools` and `--disallowed-tools`: all 26 tools, shell included, are still offered to the model. An agent profile in `_meta.agentProfile` does work (settings below). | measured with a mock API |
| Codex, Claude and Gemini packages with their dependencies take 936 MB; Grok's compressed package is 60 MB. The helper must not bundle them. | measured |

No prompt reached a real model. Codex, Claude and Gemini got only `initialize` and `session/new`. Grok also got prompts, but with a dummy key and its API address pointed at a local mock server, which recorded the tools and system prompt it would have sent.

## Sign-in: what the vendors allow

This is a reading of public pages, not legal advice.

| Agent | What the page says | Plan |
|---|---|---|
| Gemini CLI | Using third-party software with Gemini CLI's Google sign-in "is a violation of applicable terms and policies" and may end the account ([terms](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md)). ACP isn't mentioned. | API key or Vertex only. The helper refuses `oauth-personal`. |
| Claude Code | Developers building products, "including those using the Agent SDK, should use API key authentication", and may not offer Claude.ai login in their own apps ([legal](https://code.claude.com/docs/en/legal-and-compliance)). The [help center](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) also says Agent SDK and third-party app use draws from plan limits. The adapter runs on the Agent SDK. | API key only, unless Anthropic confirms otherwise. The adapter reports the account type (`auth/status`), so the helper can refuse a plan sign-in. |
| Codex | Not confirmed. Secondary sources say local and open-source apps may use App Server sign-in, and that commercial use is restricted. | Read OpenAI's terms in step 0. |
| Grok | Not confirmed: x.ai and grok.com were unreachable from here. Search results say several third-party tools offer Grok sign-in, and that some plans are refused after signing in. | Read xAI's terms in step 0; API key until then. Grok prefers a signed-in session over `XAI_API_KEY`, so the helper must pick the `xai.api_key` method itself and fail if it isn't offered. |

The extension never offers a vendor's sign-in itself. It says "Sign in with the CLI in a terminal" and shows whether the agent is ready.

## Design

```
Chat / Build ─port─> worker (router.ts) ─port─> offscreen host
                        │  ▲                      AgentBackend.generate()
                        │  └──── agent requests ───────┘
                        └─ native messaging ─> helper ─ACP/stdio─> agent CLI
```

### The helper (`packages/agent-helper/`, Node 22+)

- **It is the ACP client**, using `@agentclientprotocol/sdk`. The extension speaks a small private protocol to it, so agent quirks are fixed without a store review, and raw ACP (file paths, terminals, permission requests) never enters the extension.
- **Private protocol** (`src/shared/agent-protocol.ts`, strict validators as in `parsePageRequest`):
  - to the helper: `hello`, `agents`, `generate`, `abort`
  - from the helper: `hello` (version), `agents` (id, installed, sign-in state, models), `text`, `thought`, `notice`, `done` (usage), `error`
  - long texts are split into pieces under 256 KB, to stay clear of Chrome's limit
- **Fixed list of agents** (`codex-cli`, `claude-code`, `gemini-cli`, `grok-cli`). The extension sends an id, never a command, argument, path or environment variable. No custom commands in this release.
- **Finding the CLIs:** Chrome starts the helper with a minimal `PATH`, notably on macOS. `install` therefore records absolute paths, and `doctor` checks them again.
- **Install:** `npx <package> install` copies the helper to a per-user folder and writes the native host manifest for Chrome, with `allowed_origins` naming the store id and the fixed dev id only. macOS and Linux use a file; Windows also needs a registry key and a `.bat` launcher. `uninstall` and `doctor` come with it.
- **Processes:** started on first use, stopped after 5 idle minutes, and all ended when Chrome closes the connection.

### Agent as a plain model

The helper applies this to every session. If a setting can't be applied, the session fails; it never continues with tools on.

- Working folder: a new empty private folder per session, never the user's.
- ACP client capabilities: no `fs`, no `terminal`, no MCP servers.
- Every `session/request_permission` is answered with reject.
- If the agent reports a `tool_call`, cancel the turn and return an error. This is a second check, not a sandbox: the tool may already have run.
- Per agent:
  - **Claude:** `tools: []`, `settingSources: []` (no user hooks, plugins or CLAUDE.md), `allowDangerouslySkipPermissions: false`, mode `default`, system prompt override.
  - **Codex:** mode `read-only`, ephemeral session, `CODEX_CONFIG` turning off `shell_tool`, `unified_exec`, `web_search`, `apps`, `plugins`, `multi_agent`, `view_image`. Read-only mode alone is **not enough**, because it still lets the agent read the user's files.
  - **Gemini:** settings in a private config folder: `tools.core: []`, no MCP, extensions or skills.
  - **Grok:** started as `grok agent --no-leader stdio`, never with `--always-approve`; `GROK_MEMORY=0`. In `session/new`, `_meta.systemPromptOverride` and this `_meta.agentProfile`: `tools: ["todo_write"]`, `disallowedTools: ["todo_write", "search_tool", "use_tool"]`. Measured: no tools offered. The odd shape is deliberate: an empty `tools` list means "all tools", and a deny list alone lets any tool it doesn't name through, so one added in a later version would be on.
  - Grok also sends the user's message in a second request, to title the session. That costs extra tokens; look for an off switch in step 0. Its sessions are saved under `~/.grok`, so check cleanup too.

The Claude settings come from reading the adapter's source; the Codex and Gemini ones are untested. Step 0 decides: **an agent whose tools can't be proven off doesn't ship in this release.**

### Conversations

`Backend.generate()` gets the whole conversation each time, while ACP sessions keep their own. The contract stays as it is; the helper bridges the two:

1. Each live ACP session remembers a hash of the messages it has seen, including its own reply, plus agent, model and system prompt.
2. If the new conversation starts with exactly those messages, send only what's new. A session in use is never shared.
3. Otherwise (edited history, clone, trimmed turns, tool rounds, helper restart) open a new session and send the conversation as one labelled transcript.

Correctness never depends on reuse, which only saves tokens and time. Step 2 ships the transcript path alone; reuse comes in step 5.

The rest of the contract:

- System prompt: `systemPrompt` when the agent offers it (override if possible), else at the top of the transcript.
- `temperature` and `topK`: ignored, and the Chat says so.
- `maxTokens`: no ACP equivalent, ignored.
- Token counts: estimated as for cloud. `usage_update` gives context used, not billed tokens.
- Tools: `toolMode()` is `"prompted"`, so Chat and Build tools work through the existing `tools/prompted.ts`.
- Inputs: text and images. Models come from the session's `model` option.

### Extension changes

- `manifest.json`: `nativeMessaging` in `optional_permissions`, requested from the Turn on click. Nothing new is required.
- `shared/agents.ts` (new, pure): agent definitions, ids, status. Ids fit the existing grammar: `codex-cli`, `claude-code:opus`. They stay **out of `allProviders()`**, because that list feeds the site settings, spend caps and keys.
- `host-protocol.ts`: `BackendSpec` gains `{ kind: "agent"; agent; model? }`, plus messages for agent requests between host and worker.
- `background/agent-link.ts` (new): owns the native port, matches replies to requests, reconnects on the next request. If the helper dies, its requests fail with a clear error. The host's 20 s `keepalive` already keeps the worker up during long answers; verify this with a 10-minute answer.
- `offscreen/agent-backend.ts` (new): implements `Backend`, with `kind: "agent"`.
- Places that treat "not local" as cloud, or the reverse, each need a decision: `router.ts` (`backendSpec`, `siteModels`, `chosenBackend`, the consent text at line 400), `host.ts` (`makeBackend`, `STALL_MS`, `stallMessage`, quotas, the usage log), `backend-status.ts`.
- UI: a **Local agents** section in Settings (install command, Turn on, Check again, one status row per agent); a "Local agents" group in `backendOptions`; `setupControls` states "helper not installed", "CLI not found", "not signed in".

### Trust rules (to add to `CLAUDE.md`)

- **Websites never get an agent.** `backendSpec` for an agent is reachable only from `handlePlaygroundRequest`. The site path refuses agent ids even if storage lists one, and `siteModels`, the consent dialog and site settings never show them.
- **Page blocks don't either.** They share the `llm-playground` port, so the router must record at connect time that the page is `ui/page-block.html` and refuse agent ids there.
- An imported app may name an agent. It is reported as not ready until the user turns agents on, as with other backends, and exports carry only the id.
- The helper accepts only the listed extension ids, runs only the listed agents, and logs no prompts or answers.
- Chat's browser tools can bring untrusted page text into a prompt, which is why the agent's own tools must be off rather than merely "ask first".
- `grok-cli` (the agent) and `xai` (the existing API-key provider) stay separate ids, so sites allowed to use xAI don't gain the agent.

## Steps

Each step ends with typecheck, unit tests and the affected e2e tests passing.

0. **Spike, throwaway code. Go/no-go per agent.** With signed-in CLIs on a real computer: ask each agent to read a planted file, run a command and fetch a URL under the settings above, and confirm all three fail. Measure time to first text. Confirm the optional permission prompt. Read OpenAI's and xAI's terms. Before that, repeat the mock-API check used for Grok on the other three: point each at a local server and confirm its request offers no tools. It needs no account.
1. **Protocol and helper** with a **fake ACP agent** (`test/fake-acp-agent.mjs`: streams, thinks, asks permission, reports a tool call, hangs, crashes). Unit tests for validators, splitting, abort and the refusal rules.
2. **Extension path**: `agent-link.ts`, `agent-backend.ts`, router rules, picker entry. e2e with the real helper and the fake agent. Playwright can place the host manifest in the test profile, as the measurement above did.
3. **First real agent: Codex**, if it passed step 0, terms included; otherwise Claude with an API key. Settings section, setup states, `install` / `doctor` on macOS and Linux.
4. **The other agents** that passed step 0, model lists, and Windows install.
5. **Session reuse.**
6. **Release**: `PRIVACY.md`, `docs/privacy.html`, `docs/STORE.md` (why the permission), gallery install steps, `CLAUDE.md`, `docs/STATUS.md`, `architecture.svg` re-rendered.

## Tests that must exist

- A site naming an agent id in `create({ model })`, or with one forced into its stored settings, is refused. A page block is too.
- The helper refuses an unknown agent id, extra fields and an unlisted extension origin.
- A permission request is rejected, and a reported tool call ends the turn with an error.
- Abort stops the agent's turn. A crashed helper or agent gives an error, not a hang.
- An answer over 1 MB arrives whole.
- With reuse: an edited or cloned conversation never sees the other branch's messages.
- For each agent that ships: against a mock API, its request offers **no tools** and carries our system prompt. Run on every adapter version bump (`npm run test:agents`); this is what catches a flag that is silently ignored.
- Opt-in, by hand: step 0's three checks against each real CLI, before each release.

## Risks

- **Fast-moving adapters.** The Codex and Claude adapters were published within hours of this check, and Grok two days before. The helper records the versions it was tested with and `doctor` warns on others.
- **Setup effort.** Users need Node, the helper and a CLI. A single-file helper without Node can follow if this proves to be the obstacle.
- **Store review** may ask about `nativeMessaging`. Being optional and off by default helps, but approval isn't certain.
- **Speed.** An agent starts slower than an API call, and before step 5 it rereads the conversation each turn.
- **No hard sandbox.** Tools are off by configuration. Any vendor bug there runs with the user's own rights.

## Not in this plan

Agents that edit files or run commands, linking an agent to a workspace folder, permission cards, passing extension tools through MCP, custom agent commands, websites using agents, browsers other than Chrome.

## Decisions needed

1. **Is it worth it if some agents need an API key?** Recommended: do step 0 first, then continue only if Codex's or Grok's own sign-in is allowed, or if agents that act are the real goal.
2. **Agents as plain models first?** Recommended: yes. If you mainly want agents that edit your workspace folders, that needs a different security design, and this plan should be changed before step 1.
3. **Helper as an npm package on Node?** Recommended: yes. It is the quickest to build and update.
