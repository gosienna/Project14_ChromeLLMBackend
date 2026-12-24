# Grok over ACP: compatibility result, and updates to the agent-backends plan

## Context

The user asked for a check of Grok's compatibility with ACP, for `docs/2026-12-24-1203-acp-agent-backends.md` (draft, not approved). This plan records the result and corrects that draft. It writes no extension code.

**Result: compatible, and a good fit.** Grok speaks ACP itself, with no adapter. xAI's guide says agent mode is for "IDEs, SDKs, eval harnesses, and custom apps". Two things remain open: xAI's Acceptable Use Policy is unread, and turning tools off has a trap that can silently bring them all back.

## Findings

Checked 2026-12-24 against docs.grok.com and the public source, `xai-org/grok-build` (Apache-2.0, `main` branch, which may differ from npm 1.0.116). Nothing was run: Grok isn't installed on this Mac and no `XAI_API_KEY` is set.

| Topic | Finding | Effect on the draft |
|---|---|---|
| ACP | `grok agent stdio`, protocol 1. In ACP's agent list. Zed, Neovim and Emacs listed as supported. | Confirms |
| System prompt, profile | `_meta.systemPromptOverride` and `_meta.agentProfile` are **documented** in the agent mode guide. | Safer than the draft assumed |
| Models | `session/new` returns `configOptions`: `model` and `reasoning_effort`, set with `session/set_config_option`. | Confirms |
| Empty tool list | The README says `tools: []` means none. The code skips the filter when the list is empty, so it means **all**. | Confirms the draft's measurement |
| **Unknown tool name** | If `tools` has a name that build doesn't know, Grok **keeps every tool** and only logs a warning. If xAI renames `todo_write`, our profile turns all tools on. | **New risk** |
| Search tools | `search_tool` and `use_tool` survive an allowlist; only `disallowedTools` removes them. | Confirms the odd shape |
| Sandbox | `strict` limits reads to the working folder, system paths and `~/.grok`. Built-in profiles only warn if they can't be applied; a **custom** profile refuses to start. On macOS, child-process network isn't blocked. | **New second barrier**; the draft says there is none |
| Sign-in order | A stored session beats `XAI_API_KEY`. `auth.preferred_method = "api_key"` pins the key and fails rather than falling back. It can't be set through `GROK_CONFIG`, only a config file. | Better than choosing the method by hand |
| Private home | `GROK_HOME` moves config, sign-in, sessions, hooks and plugins. | **New**: isolates the user's own setup |
| Titles | The first title request has no off switch found. `features.title_refresh = false` stops later ones. | Answers the draft's open item |
| Saved sessions | Always written to disk, under `GROK_HOME/sessions`. | Helper must delete them |

**Sign-in terms.**
- xAI's own ACP example uses the stored sign-in when no API key is set.
- Mirrored copies of the consumer terms (updated 2026-10-27) and X subscription terms (updated 2026-12-21) showed no clause on automated access or third-party clients. The last part of the X terms was seen only as a summary.
- Both ban sharing account credentials. The helper never sees them, since the CLI holds its own sign-in.
- The Acceptable Use Policy returned 403, so it is **unread**. No page explicitly permits or forbids an app like ours.
- Which subscription is needed: secondary sources disagree.

## Changes to `docs/2026-12-24-1203-acp-agent-backends.md`

1. **What was checked:** add the findings above with links, marked "docs/source", separate from "measured".
2. **Sign-in, Grok row:** replace "Not confirmed… unreachable" with the terms result. Plan: allow the CLI's own sign-in **if** the Acceptable Use Policy, read in a browser, doesn't forbid it; API key until then.
3. **Agent as a plain model, Grok:** keep `--no-leader`, the profile and the system prompt override, and add:
   - `GROK_DISABLE_AUTOUPDATER=1` (instead of `--no-auto-update`, changed while executing), so the binary can't change under a tested version.
   - A private `GROK_HOME` owned by the helper. For sign-in, the user runs `grok login` once with that `GROK_HOME`; the helper prints the command and never copies `auth.json`.
   - Its `config.toml`: `features.title_refresh = false`, `features.telemetry = false`, `telemetry.trace_upload = false`, `disable_web_search = true`, `memory.enabled = false`, all `compat.*` scans off (Claude, Cursor and Codex hooks, skills, MCP, rules), and `auth.preferred_method` matching the chosen sign-in.
   - Its `sandbox.toml`: a custom profile extending `strict`, so Grok refuses to start without it. (Corrected while executing: no `deny` list. It can't make exceptions, and `strict` already leaves the user's home unreadable.)
   - Delete the session's folder when it closes.
   - **Version rule:** run only Grok versions whose no-tools test passed. The draft's `doctor` only warns on others; for Grok the helper must **refuse**, because of the unknown-name trap.
4. **Step 0:** drop the "look for an off switch" item. Add: the sandbox profile applies in `agent stdio` on macOS, and a private `GROK_HOME` works with `grok login`.
5. **Step 3:** make **Grok the first real agent** if it passes step 0, then Codex. It needs no adapter, its source is readable, and it has a sandbox.
6. **Tests:** add a profile with an invented tool name to the mock-API test. It should show all tools returning, which proves the test detects the trap.
7. **Risks:** change "No hard sandbox" to say Grok has one, with the macOS network gap; the other three are unchecked. Add the unknown-name trap.
8. **Decision 1:** note that Grok's sign-in looks likely to be usable, which favors going on to step 0.

Step order, private protocol, trust rules and extension changes stay as they are. The file's status stays **draft**.

## Execution

1. Copy this plan to `docs/` with the time prefix, as `CLAUDE.md` requires.
2. Edit the draft as listed. No other files: `STATUS.md` and the SVG figures change only when something is built.

## Verification

- Reread the edited draft: every new claim has a link and is marked measured, or docs/source.
- Check that each config key above exists in `26-config-reference.md`, and the sandbox profile syntax against `18-sandbox.md`.
- Not covered here: a real run. That is step 0: install Grok, repeat the mock-API check on macOS with these settings (no account needed), then the three planted-file, command and URL checks with a signed-in CLI.

## Sources

- [Agent mode guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md), [sandbox](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/18-sandbox.md), [authentication](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/02-authentication.md), [config reference](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md)
- Tool filter: [tool_list.rs](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-agent/src/tool_list.rs), [builder.rs](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-agent/src/builder.rs)
- [Headless and ACP docs](https://docs.grok.com/build/cli/headless-scripting), [ACP agent list](https://agentclientprotocol.com/get-started/agents)
- Terms, mirrored: [consumer](https://ai.info/policies/xai/terms-of-service-consumer), [X subscription](https://ai.info/policies/xai/x-subscription-terms-of-service/2026-12-22)
