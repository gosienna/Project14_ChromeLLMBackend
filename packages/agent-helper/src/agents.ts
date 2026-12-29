// The fixed list of agent CLIs, and for each the settings that make it a plain model: its own
// tools off, nothing of the user's config loaded, nothing kept. `npm run test:agents` proves the
// settings against a mock API, for every version in `tested`. The extension only ever sends an id.

import { execFile, execFileSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { TOOL_SERVER } from "../../../src/shared/agent-protocol";
import { baseEnv } from "./launch";

/** What a CLI signs in with: an API key, or its own account sign-in kept in `dir` (`file` is `auth.json` inside `dir`). */
export type Credential = { key: string } | { dir: string; file: string; account: string };

export interface TerminalCommand {
  bin: string;
  args: string[];
  env: Record<string, string>;
  afterSuccess?(): Promise<void> | void;
}

export interface AgentSpec {
  id: string;
  name: string;
  /** Versions whose no-tools test passed. The helper refuses any other. */
  tested: string[];
  /** The version in `--version`'s output. */
  version(output: string): string | undefined;
  /** The CLI on this computer, if it can be found. */
  find(path: string): string | undefined;
  /** Use the system temp folder for `home`, when the CLI sends its home path to the provider. */
  tempHome?: boolean;
  /** Write the private config folder (and copy sign-in files in when needed). */
  prepare(home: string, cred: Credential, model?: string, system?: string): void;
  /** Sync back refreshed sign-in files before the private run folder is deleted. */
  cleanup?(home: string, cred: Credential): void;
  args(model?: string): string[];
  env(home: string, cred: Credential): Record<string, string>;
  /** The ACP sign-in method, or null when the CLI authenticates from env/config without `authenticate`. */
  authMethod(cred: Credential): string | null;
  /** Extra `_meta` for `authenticate`. */
  authMeta?: Record<string, unknown>;
  /** When `authMethod` is null, verify sign-in via ACP `auth/status` after `initialize`. */
  verifyAuthStatus?: boolean;
  /** The account signed in to in the CLI's sign-in folder (any stable text), or nothing. */
  account(signInDir: string): string | undefined;
  /** Interactive terminal login command (Grok, Codex, Claude Code). */
  loginCommand?(bin: string, signInDir: string, home: string, device: boolean): TerminalCommand;
  /** Optional CLI logout command run before deleting `signInDir`. */
  logoutCommand?(bin: string, signInDir: string, home: string): TerminalCommand;
  /** Extra params for `session/new` (`systemPrompt`, `_meta`). */
  sessionParams(home: string, systemPrompt: string, model?: string): { systemPrompt?: unknown; _meta?: Record<string, unknown> };
  /** Permission mode to enforce via `session/set_mode` if `session/new` starts in another mode. */
  enforceMode?: string;
  /** Verify a requested model also appears in `res.models.availableModels` when present. */
  checkAvailableModels?: boolean;
  /** Select `model` via `session/set_config_option` after `session/new` instead of at launch. */
  selectModelOption?: boolean;
  /** Whether this notification says the provider's model list was late, so a built-in one may stand in for it. */
  modelsLate(method: string, params: Record<string, unknown>): boolean;
  /** How to install it, for "not found". */
  installHint: string;
  /** A chat of its own (agent-chat.ts), with the extension's tools and no others. */
  chat?: ChatSpec;
  /** Never a plain model: its terms allow only a chat. */
  chatOnly?: boolean;
}

export interface ChatSpec {
  textTools?: boolean;
  /**
   * For an agent that gives up on a tool call that takes long: after this, the call answers that it
   * is still running, and the agent waits on with one more tool (agent-chat.ts).
   */
  maxCallMs?: number;
  env?: Record<string, string>;
  sessionParams(systemPrompt: string, model?: string): { systemPrompt?: unknown; _meta?: Record<string, unknown> };
  /**
   * Whether a tool call it reports, or asks permission for, is one of ours. "unknown": the report
   * doesn't say yet. A permission is given only for "ours"; "no" ends the chat.
   */
  ours(call: Record<string, any>): "ours" | "unknown" | "no";
}

function searchDirs(path: string, extra: string[] = []): string[] {
  const home = homedir();
  return [...path.split(delimiter), ...extra, join(home, ".npm-global/bin"), join(home, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
}

function findBin(name: string, path: string, extra: string[] = []): string | undefined {
  for (const dir of searchDirs(path, extra)) {
    const file = dir && join(dir, name);
    if (file && existsSync(file)) return file;
  }
  return undefined;
}

function copyIfExists(from: string, to: string) {
  if (!existsSync(from)) return;
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  copyFileSync(from, to);
  writeFileSync(to, readFileSync(to), { mode: 0o600 });
}

function syncBackIfChanged(from: string, to: string) {
  if (!existsSync(from)) return;
  try {
    const next = readFileSync(from);
    if (existsSync(to) && Buffer.compare(next, readFileSync(to)) === 0) return;
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    writeFileSync(to, next, { mode: 0o600 });
  } catch {
    // Process exited mid-write or file vanished.
  }
}

function isScript(file: string): boolean {
  const head = Buffer.alloc(2);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 2, 0);
  } finally {
    closeSync(fd);
  }
  return head.toString() === "#!";
}

// ---- Grok CLI ----------------------------------------------------------------

const grokConfig = (method: "api_key" | "oidc") => `# Written by the Chrome LLM platform's agent helper for one run.
disable_web_search = true

[cli]
auto_update = false

[auth]
preferred_method = "${method}"

[features]
title_refresh = false
turn_summary = false
session_recap = false
feedback = false
telemetry = false

[telemetry]
trace_upload = false

[memory]
enabled = false

[memory_v2]
enabled = false

[subagents]
enabled = false

[workflows]
enabled = false

[managed_mcps]
enabled = false

[compat.claude]
agents = false
hooks = false
mcps = false
rules = false
skills = false

[compat.cursor]
agents = false
hooks = false
mcps = false
rules = false
skills = false

[compat.codex]
hooks = false
skills = false
`;

// A custom profile, not the built-in "strict": Grok refuses to start when a custom one can't be
// applied, and only warns for a built-in one.
// The one folder it may also write holds the sign-in, whose tokens Grok renews.
const grokSandbox = (signIn?: string) => `[profiles.plain-model]
extends = "strict"
restrict_network = true
${signIn ? `read_write = [${JSON.stringify(signIn)}]\n` : ""}`;

/**
 * One tool allowed and the same one denied. An empty `tools` list means every tool, and a deny
 * list alone would let through a tool added later. But a name in `tools` that Grok doesn't know
 * also brings every tool back, which is why only tested versions run.
 */
export const GROK_PROFILE = {
  name: "plain-model",
  description: "Answers in text, without tools",
  promptMode: "full",
  agentsMd: false,
  tools: ["todo_write"],
  disallowedTools: ["todo_write", "search_tool", "use_tool"],
};

/** In its own chat: its two MCP tools stay, to reach ours. Measured: the model is offered nothing else. */
export const GROK_CHAT_PROFILE = { ...GROK_PROFILE, name: "browser-chat", description: "Works only with the browser's tools", disallowedTools: ["todo_write"] };

const grok: AgentSpec = {
  id: "grok-cli",
  name: "Grok CLI",
  tested: ["1.0.116"],
  version: (out) => /\bgrok (\d+\.\d+\.\d+\S*)/.exec(out)?.[1],
  find(path) {
    for (const dir of searchDirs(path, [join(homedir(), ".grok/bin")])) {
      const file = dir && join(dir, "grok");
      if (!file || !existsSync(file)) continue;
      const real = realpathSync(file);
      if (!isScript(real)) return file;
      // npm's launcher script unpacks a copy into the (here private) config folder on every run:
      // use the real program instead, when it was unpacked already.
      const native = join(dirname(real), "grok-native");
      if (existsSync(native)) return native;
    }
    return undefined;
  },
  prepare(home, cred) {
    writeFileSync(join(home, "config.toml"), grokConfig("key" in cred ? "api_key" : "oidc"), { mode: 0o600 });
    writeFileSync(join(home, "sandbox.toml"), grokSandbox("key" in cred ? undefined : cred.dir), { mode: 0o600 });
  },
  // The model is named here and again for each session (signed in with an account, Grok ignores
  // this one), never with session/set_config_option: that drops our system prompt.
  args: (model) => ["agent", "--no-leader", ...(model ? ["-m", model] : []), "stdio"],
  env: (home, cred) => ({ GROK_HOME: home, GROK_SANDBOX: "plain-model", GROK_DISABLE_AUTOUPDATER: "1", GROK_MEMORY: "0", ...("key" in cred ? { XAI_API_KEY: cred.key } : { GROK_AUTH_PATH: cred.file }) }),
  authMethod: (cred) => ("key" in cred ? "xai.api_key" : "cached_token"),
  authMeta: { headless: true },
  account(signInDir) {
    try {
      for (const a of Object.values(JSON.parse(readFileSync(join(signInDir, "auth.json"), "utf8")) as Record<string, { key?: unknown; auth_mode?: unknown; user_id?: unknown }>)) {
        if (a?.key && a.auth_mode !== "api_key") return String(a.user_id ?? "account");
      }
    } catch {
      // No file, or not a sign-in.
    }
    return undefined;
  },
  loginCommand: (bin, signInDir, home, device) => ({
    bin,
    args: ["login", device ? "--device-auth" : "--oauth"],
    env: { GROK_HOME: home, GROK_DISABLE_AUTOUPDATER: "1", GROK_MEMORY: "0", GROK_AUTH_PATH: join(signInDir, "auth.json") },
  }),
  logoutCommand: (bin, signInDir, home) => ({
    bin,
    args: ["logout"],
    env: { GROK_HOME: home, GROK_DISABLE_AUTOUPDATER: "1", GROK_MEMORY: "0", GROK_AUTH_PATH: join(signInDir, "auth.json") },
  }),
  sessionParams: (_home, systemPrompt, model) => ({ _meta: { systemPromptOverride: systemPrompt, agentProfile: GROK_PROFILE, ...(model ? { modelId: model } : {}) } }),
  // Measured with 1.0.116: session/new has this phase only while Grok still waits for the list.
  modelsLate: (method, params) => method === "_x.ai/session/setup" && params.phase === "model_catalog",
  installHint: "Install it: npm install -g @xai-official/grok@1.0.116.",
  chat: {
    sessionParams: (systemPrompt, model) => ({ _meta: { systemPromptOverride: systemPrompt, agentProfile: GROK_CHAT_PROFILE, ...(model ? { modelId: model } : {}) } }),
    ours(call) {
      const tool = call._meta?.["x.ai/tool"]?.name;
      if (tool === undefined) return "unknown";
      if (tool === "search_tool") return "ours";
      if (tool !== "use_tool") return "no";
      const input = call.rawInput ?? {};
      // use_tool can read its arguments from a file of the user's.
      if (input.tool_input_file !== undefined || input.file !== undefined) return "no";
      if (typeof input.tool_name !== "string") return "unknown";
      return input.tool_name.startsWith(`${TOOL_SERVER}__`) ? "ours" : "no";
    },
  },
};

// ---- Codex (@agentclientprotocol/codex-acp) ---------------------------------

const CODEX_BASE_INSTRUCTIONS = "You are a helpful assistant. Follow the developer instructions and answer the user directly.";

const codexConfig = (method: "api" | "chatgpt", instructionsFile: string, model?: string) => `# Written by the Chrome LLM platform's agent helper for one run.
web_search = "disabled"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
cli_auth_credentials_store = "file"
forced_login_method = "${method}"
model_instructions_file = ${JSON.stringify(instructionsFile)}
include_permissions_instructions = false
include_apps_instructions = false
include_collaboration_mode_instructions = false
include_environment_context = false
include_environment_context_time = false
${model ? `model = ${JSON.stringify(model)}\n` : ""}
[history]
persistence = "none"

[analytics]
enabled = false

[feedback]
enabled = false

[agents]
enabled = false

[memories]
use_memories = false
generate_memories = false

[features]
shell_tool = false
shell_snapshot = false
unified_exec = false
unified_exec_tty = false
code_mode_host = false
code_mode = false
sleep_tool = false
apps = false
plugins = false
remote_plugin = false
plugin_sharing = false
multi_agent = false
multi_agent_v2 = false
view_image = false
image_generation = false
browser_use = false
browser_use_external = false
browser_use_full_cdp_access = false
browser_annotation_api = false
in_app_browser = false
in_app_local_automation = false
computer_use = false
goals = false
defer_goal_tools = false
hooks = false
pets = false
pets_creation = false
external_agent_memory_import = false
model_catalog_lookup = false
model_catalog_in_context = false
defer_async_user_messaging = false
tool_suggest = false
tool_call_mcp_elicitation = false
incremental_exec_tools = false
incremental_tools = false
incremental_tools_legacy = false
`;

/** Finds the `codex` CLI bundled inside `@agentclientprotocol/codex-acp` (or on PATH) for `login`/`logout`. */
function findCodexCli(acpBin: string): string {
  if (process.env.CODEX_PATH && existsSync(process.env.CODEX_PATH)) return process.env.CODEX_PATH;
  try {
    // Walk up from `<pkg>/dist/index.js` looking for `@openai/codex-*/vendor/*/bin/codex` or `.bin/codex`.
    let cur = dirname(realpathSync(acpBin));
    for (let i = 0; i < 6; i++) {
      for (const nm of [join(cur, "node_modules"), cur]) {
        const openai = join(nm, "@openai");
        if (existsSync(openai)) {
          for (const entry of readdirSync(openai)) {
            if (!entry.startsWith("codex-")) continue;
            const vendor = join(openai, entry, "vendor");
            if (!existsSync(vendor)) continue;
            for (const triple of readdirSync(vendor)) {
              const cand = join(vendor, triple, "bin", "codex");
              if (existsSync(cand)) return cand;
            }
          }
        }
        const dotBin = join(nm, ".bin", "codex");
        if (existsSync(dotBin)) return dotBin;
      }
      const up = dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  } catch {
    // Fall back to PATH.
  }
  const found = findBin("codex", process.env.PATH ?? "");
  if (found) return found;
  throw new Error("Could not find the codex CLI for sign-in. Install @openai/codex or set CODEX_PATH.");
}

const codex: AgentSpec = {
  id: "codex-cli",
  name: "Codex",
  tested: ["2.18.0"],
  version: (out) => /codex-acp\s+(\d+\.\d+\.\d+\S*)/.exec(out)?.[1],
  find: (path) => findBin("codex-acp", path),
  tempHome: true,
  prepare(home, cred, model, system) {
    const instructions = join(home, "instructions.md");
    const chat = system !== undefined;
    writeFileSync(instructions, CODEX_BASE_INSTRUCTIONS, { mode: 0o600 });
    writeFileSync(join(home, "config.toml"), codexConfig("key" in cred ? "api" : "chatgpt", instructions, model), { mode: 0o600 });
    if ("dir" in cred) copyIfExists(cred.file, join(home, "auth.json"));
  },
  cleanup(home, cred) {
    if ("dir" in cred) syncBackIfChanged(join(home, "auth.json"), cred.file);
  },
  args: () => [],
  env: (home, cred) => ({
    CODEX_HOME: home,
    HOME: home,
    INITIAL_AGENT_MODE: "read-only",
    NO_BROWSER: "1",
    ...("key" in cred ? { OPENAI_API_KEY: cred.key, CODEX_API_KEY: cred.key } : {}),
  }),
  // With NO_BROWSER, codex-acp reads auth.json on session creation and omits interactive ChatGPT login.
  authMethod: (cred) => ("key" in cred ? "api-key" : null),
  account(signInDir) {
    try {
      const a = JSON.parse(readFileSync(join(signInDir, "auth.json"), "utf8")) as { auth_mode?: unknown; tokens?: { access_token?: unknown; refresh_token?: unknown; account_id?: unknown } };
      if ((a.auth_mode === "chatgpt" || a.tokens?.access_token || a.tokens?.refresh_token) && a.auth_mode !== "apikey") {
        return String(a.tokens?.account_id ?? "chatgpt");
      }
    } catch {
      // No file, or not a sign-in.
    }
    return undefined;
  },
  loginCommand(bin, signInDir, home, device) {
    writeFileSync(join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
    return {
      bin: findCodexCli(bin),
      args: ["login", ...(device ? ["--device-auth"] : [])],
      env: { CODEX_HOME: home, HOME: home },
      afterSuccess: () => copyIfExists(join(home, "auth.json"), join(signInDir, "auth.json")),
    };
  },
  logoutCommand(bin, signInDir, home) {
    writeFileSync(join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
    copyIfExists(join(signInDir, "auth.json"), join(home, "auth.json"));
    return {
      bin: findCodexCli(bin),
      args: ["logout"],
      env: { CODEX_HOME: home, HOME: home },
    };
  },
  sessionParams: (_home, systemPrompt) => ({
    systemPrompt: { mode: "append", content: [{ type: "text", text: systemPrompt }] },
    _meta: { codex: { ephemeral: true } },
  }),
  checkAvailableModels: true,
  modelsLate: () => false,
  chat: {
    sessionParams: (system) => codex.sessionParams("", system),
    textTools: true,
    ours: () => "no",
  },
  installHint: "Install its adapter: npm install -g @agentclientprotocol/codex-acp@2.18.0 (the codex command alone isn't enough).",
};

// ---- Claude Code (@agentclientprotocol/claude-agent-acp) --------------------

const CLAUDE_SETTINGS = {
  permissions: { defaultMode: "default", disableBypassPermissionsMode: "disable", disableAutoMode: "disable" },
  disableAutoMode: "disable",
  enableAllProjectMcpServers: false,
};

const claudeSession = (systemPrompt: string) => ({
  systemPrompt: { mode: "override", content: [{ type: "text", text: systemPrompt }] },
  _meta: {
    claudeCode: {
      options: {
        tools: [],
        settingSources: [],
        allowDangerouslySkipPermissions: false,
        permissionMode: "default",
        persistSession: false,
        settings: CLAUDE_SETTINGS,
      },
    },
  },
});

/**
 * macOS finds the login keychain through HOME, so with a home folder of its own Claude Code can
 * neither save nor read its sign-in ("Couldn't save your login"). This names the user's keychain in
 * that home's own preferences; the user's settings stay as they are.
 */
export function useKeychain(home: string, userHome = homedir()) {
  if (process.platform !== "darwin" || home === userHome) return;
  const security = (args: string[], HOME: string) => execFileSync("/usr/bin/security", args, { env: { HOME }, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const path = /"(.+)"/.exec(security(["default-keychain"], userHome))?.[1];
    if (!path) return;
    mkdirSync(join(home, "Library/Preferences"), { recursive: true, mode: 0o700 });
    security(["default-keychain", "-s", path], home);
  } catch {
    // No default keychain: Claude Code says so itself.
  }
}

const claude: AgentSpec = {
  id: "claude-code",
  name: "Claude Code",
  tested: ["0.119.2"],
  version: (out) => /^(\d+\.\d+\.\d+\S*)/.exec(out.trim())?.[1],
  find: (path) => findBin("claude-agent-acp", path),
  tempHome: true,
  prepare(home, cred) {
    writeFileSync(join(home, "settings.json"), JSON.stringify(CLAUDE_SETTINGS), { mode: 0o600 });
    if ("dir" in cred) useKeychain(home);
  },
  args: () => [],
  env: (home, cred) => ({
    HOME: home,
    // On macOS Claude Code keys its Keychain login entry by CLAUDE_CONFIG_DIR, so account runs
    // keep CLAUDE_CONFIG_DIR on the sign-in folder while `persistSession: false` and
    // `settingSources: []` keep conversations and user config out of it.
    CLAUDE_CONFIG_DIR: "key" in cred ? home : cred.dir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false",
    ...("key" in cred ? { ANTHROPIC_API_KEY: cred.key } : {}),
  }),
  authMethod: () => null,
  verifyAuthStatus: true,
  account(signInDir) {
    try {
      const marker = JSON.parse(readFileSync(join(signInDir, "account.json"), "utf8")) as { account?: unknown };
      if (typeof marker.account === "string" && marker.account) return marker.account;
    } catch {
      // Fall through to .credentials.json (Linux / tests).
    }
    try {
      const creds = JSON.parse(readFileSync(join(signInDir, ".credentials.json"), "utf8")) as { claudeAiOauth?: { accessToken?: unknown; refreshToken?: unknown } };
      if (creds.claudeAiOauth?.accessToken || creds.claudeAiOauth?.refreshToken) return "claude.ai";
    } catch {
      // No sign-in.
    }
    return undefined;
  },
  loginCommand(bin, signInDir, home, device) {
    useKeychain(home);
    const env: Record<string, string> = {
      HOME: home,
      CLAUDE_CONFIG_DIR: signInDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      ...(device ? { NO_BROWSER: "1" } : {}),
    };
    return {
      bin,
      args: ["--cli", "auth", "login", "--claudeai"],
      env,
      async afterSuccess() {
        // The login's own environment: its Keychain entry is named after USER, which that lacks.
        const { stdout } = await promisify(execFile)(bin, ["--cli", "auth", "status", "--json"], { cwd: home, timeout: 15_000, env: { ...baseEnv(), ...env } });
        const status = JSON.parse(stdout) as { loggedIn?: unknown; email?: unknown; orgId?: unknown; authMethod?: unknown };
        if (status.loggedIn) {
          writeFileSync(join(signInDir, "account.json"), JSON.stringify({ account: String(status.email ?? status.orgId ?? status.authMethod ?? "claude.ai") }), { mode: 0o600 });
        }
      },
    };
  },
  logoutCommand(bin, signInDir, home) {
    useKeychain(home);
    return {
      bin,
      args: ["--cli", "auth", "logout"],
      env: { HOME: home, CLAUDE_CONFIG_DIR: signInDir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" },
    };
  },
  sessionParams: (_home, systemPrompt) => claudeSession(systemPrompt),
  enforceMode: "default",
  selectModelOption: true,
  modelsLate: () => false,
  installHint: "Install its adapter: npm install -g @agentclientprotocol/claude-agent-acp@0.119.2 (the claude command alone isn't enough).",
  chat: {
    // Every tool listed from the start, and time for the user to answer a question.
    env: { ENABLE_TOOL_SEARCH: "false", MCP_TOOL_TIMEOUT: "3600000" },
    sessionParams: (systemPrompt) => claudeSession(systemPrompt),
    ours(call) {
      const tool = call._meta?.claudeCode?.toolName;
      if (typeof tool !== "string") return "unknown";
      return tool.startsWith(`mcp__${TOOL_SERVER}__`) ? "ours" : "no";
    },
  },
};

// ---- Antigravity (agy) ---------------------------------------------------------

/**
 * No tools of its own: an agent definition without any. An unknown name in `tools` leaves it with no
 * answer at all, never with more tools. The permissions are a second lock, for the calls an agent
 * without tools shouldn't be able to make.
 */
const AGY_AGENT = "browser-chat";
const agyAgent = (system: string) => `---
name: ${AGY_AGENT}
description: Works only with the browser's tools
tools: []
excludeDefaultComponents: true
mainAgent: true
subagent: false
commandExecutionPolicy: off
---
${system}
`;
const agySettings = (key: boolean) => ({
  ...(key ? { modelProvider: "gemini" } : {}),
  enableTerminalSandbox: true,
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
  // Nothing is allowed here: the helper answers for each call, and only for our server's.
  permissions: { allow: [], ask: [], deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"] },
});
// Its sign-in goes to a file in its (private) home folder instead of the user's keychain.
const agyEnv = (home: string) => ({ HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true", AGY_CLI_DISABLE_AUTO_UPDATE: "true" });

const filesUnder = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? filesUnder(join(dir, f.name)) : f.isFile() ? [join(dir, f.name)] : [])) : [];

/** What `agy login` left in its home folder, kept as `home/` in the sign-in folder. */
const agyKept = (signInDir: string) => join(signInDir, "home");
function agyRestore(signInDir: string, home: string) {
  for (const f of filesUnder(agyKept(signInDir))) copyIfExists(f, join(home, relative(agyKept(signInDir), f)));
}

const antigravity: AgentSpec = {
  id: "antigravity",
  name: "Antigravity",
  tested: ["1.6.4"],
  version: (out) => /^(\d+\.\d+\.\d+\S*)/.exec(out.trim())?.[1],
  find: (path) => findBin("agy", path, [join(homedir(), ".gemini/bin")]),
  tempHome: true,
  prepare(home, cred, _model, system = "Answer.") {
    if ("dir" in cred) agyRestore(cred.dir, home);
    const g = join(home, ".gemini");
    mkdirSync(join(g, "antigravity-cli"), { recursive: true, mode: 0o700 });
    mkdirSync(join(g, "config/agents"), { recursive: true, mode: 0o700 });
    writeFileSync(join(g, "antigravity-cli/settings.json"), JSON.stringify(agySettings("key" in cred)), { mode: 0o600 });
    writeFileSync(join(g, "config/agents", `${AGY_AGENT}.md`), agyAgent(system), { mode: 0o600 });
  },
  cleanup(home, cred) {
    // Only the files its login made, which it may have renewed: never a conversation.
    if ("dir" in cred) for (const f of filesUnder(agyKept(cred.dir))) syncBackIfChanged(join(home, relative(agyKept(cred.dir), f)), f);
  },
  args: () => ["acp", "--agent", AGY_AGENT, "--sandbox", "--disable-telemetry", "--include-default-customizations=false"],
  env: (home, cred) => ({ ...agyEnv(home), ...("key" in cred ? { GEMINI_API_KEY: cred.key } : {}) }),
  authMethod: (cred) => ("key" in cred ? "gemini-api-key" : "oauth-personal"),
  account(signInDir) {
    try {
      const marker = JSON.parse(readFileSync(join(signInDir, "account.json"), "utf8")) as { account?: unknown };
      return typeof marker.account === "string" && marker.account ? marker.account : undefined;
    } catch {
      return undefined;
    }
  },
  loginCommand: (bin, signInDir, home, device) => ({
    bin,
    args: ["login", ...(device ? ["--no-browser"] : [])],
    env: agyEnv(home),
    async afterSuccess() {
      for (const f of filesUnder(join(home, ".gemini"))) {
        const at = relative(home, f);
        if (statSync(f).size > 1024 * 1024 || /\.(log|lock)$|settings\.json$/.test(at)) continue;
        copyIfExists(f, join(agyKept(signInDir), at));
      }
      // Signed in from the kept files alone? Else its sign-in is somewhere we must not use.
      const fresh = mkdtempSync(join(tmpdir(), "agent-"));
      try {
        agyRestore(signInDir, fresh);
        await promisify(execFile)(bin, ["login", "--status"], { cwd: fresh, timeout: 30_000, env: { PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), ...agyEnv(fresh) } });
        writeFileSync(join(signInDir, "account.json"), JSON.stringify({ account: "google" }), { mode: 0o600 });
      } catch {
        rmSync(agyKept(signInDir), { recursive: true, force: true });
        console.error("Antigravity signed in, but not in the helper's own folder, so the helper won't use it. Use an API key instead: the helper's \"key antigravity\" command.");
      } finally {
        rmSync(fresh, { recursive: true, force: true });
      }
    },
  }),
  logoutCommand(bin, signInDir, home) {
    agyRestore(signInDir, home);
    return { bin, args: ["logout"], env: agyEnv(home) };
  },
  sessionParams: () => ({}),
  selectModelOption: true,
  modelsLate: () => false,
  installHint: "Install its command-line program (agy) from antigravity.google.",
  chatOnly: true,
  chat: {
    // Measured with 1.6.4: it waits 75 s for a tool, not 180 s. A question to the user can take longer.
    maxCallMs: 60_000,
    sessionParams: () => ({}),
    ours(call) {
      const input = call.rawInput;
      if (!input || typeof input !== "object") return "unknown";
      if (input.ServerName !== undefined) return input.ServerName === TOOL_SERVER ? "ours" : "no";
      // Its list of background tasks, always empty here.
      return call.title === "Run manage_task" && Object.keys(input).every((k) => ["Action", "TaskId", "Input"].includes(k)) ? "ours" : "no";
    },
  },
};

export const AGENT_SPECS: AgentSpec[] = [grok, codex, claude, antigravity];
export const findSpec = (id: string) => AGENT_SPECS.find((a) => a.id === id);
