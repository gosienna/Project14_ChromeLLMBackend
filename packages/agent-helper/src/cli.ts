// The helper's commands (install, uninstall, doctor, login, logout, key), and the native host Chrome starts.

import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { AGENT_HOST } from "../../../src/shared/agent-protocol";
import { AGENT_SPECS, findSpec } from "./agents";
import { callerId, runHost } from "./host";
import { Runner } from "./runner";
import { defaultDir, Store } from "./store";
import pkg from "../package.json";

/** The Chrome Web Store build; other builds are named with --extension-id. */
const STORE_ID = "chhoefopddonlgkjdgcgkdmiofkpjmof";

const USAGE = `Chrome LLM platform agent helper ${pkg.version}

  install [--extension-id <id>]   install for Chrome, and find the agent CLIs
  login <agent> [--device-auth]   sign in with your account, in the browser (or with a code)
  logout <agent>                  sign out
  key <agent>                     or: save the API key an agent uses (asked for, not shown)
  key <agent> --remove            forget it
  doctor                          check the installation
  uninstall                       remove the helper, its sign-ins, keys and files

Agents: ${AGENT_SPECS.map((a) => a.id).join(", ")}`;

const manifestFile = () =>
  join(process.platform === "darwin" ? join(homedir(), "Library/Application Support/Google/Chrome") : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "google-chrome"), "NativeMessagingHosts", `${AGENT_HOST}.json`);

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

function findAgents(store: Store): Record<string, string> {
  const agents: Record<string, string> = {};
  for (const a of AGENT_SPECS) {
    const found = a.find(process.env.PATH ?? "") ?? store.config().agents[a.id];
    if (found && existsSync(found)) agents[a.id] = found;
  }
  return agents;
}

function install(store: Store, self: string, args: string[]) {
  const at = args.indexOf("--extension-id");
  const extra = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && !/^[a-p]{32}$/.test(extra ?? "")) throw new Error("--extension-id takes the 32-letter id shown on chrome://extensions");
  const extensions = [...new Set([STORE_ID, ...store.config().extensions, ...(extra ? [extra] : [])])];
  store.saveConfig({ extensions, agents: findAgents(store) });
  const program = join(store.dir, "helper.mjs");
  if (!existsSync(program) || realpathSync(program) !== realpathSync(self)) copyFileSync(self, program);
  // Chrome starts it with a minimal PATH, so node is named in full.
  const launcher = join(store.dir, "launch.sh");
  writeFileSync(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(program)} "$@"\n`, { mode: 0o755 });
  mkdirSync(dirname(manifestFile()), { recursive: true });
  writeFileSync(manifestFile(), JSON.stringify({
    name: AGENT_HOST,
    description: "Lets the Chrome LLM platform extension use agent CLIs as plain models",
    path: launcher,
    type: "stdio",
    allowed_origins: extensions.map((id) => `chrome-extension://${id}/`),
  }, null, 2));
  console.log(`Installed in ${store.dir}`);
}

async function doctor(store: Store): Promise<boolean> {
  let ok = true;
  const line = (good: boolean, text: string) => {
    ok &&= good;
    console.log(`${good ? "ok " : "NO "} ${text}`);
  };
  const m = existsSync(manifestFile()) ? JSON.parse(readFileSync(manifestFile(), "utf8")) as { path: string; allowed_origins: string[] } : null;
  line(!!m && existsSync(m.path), m ? `Chrome's entry for the helper: ${manifestFile()}` : "Chrome has no entry for the helper: run install");
  if (m) line(true, `Extensions allowed: ${m.allowed_origins.join(", ")}`);
  const runner = new Runner(store);
  for (const a of await runner.agents()) {
    const name = findSpec(a.id)!.name;
    line(a.state === "ready", a.state === "ready" ? `${name} ${a.version}: ready (${a.models.map((x) => x.id).join(", ") || "no model list"})` : `${name}: ${a.detail}`);
  }
  runner.close();
  return ok;
}

/** One line from the terminal without showing it, or from a pipe. */
function askSecret(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  return new Promise((resolve, reject) => {
    let answered = false;
    rl.question(prompt, (v) => {
      answered = true;
      rl.close();
      console.log();
      resolve(v.trim());
    });
    // Set after the question is shown: typed characters are not echoed.
    if (process.stdin.isTTY) (rl as unknown as { _writeToOutput(s: string): void })._writeToOutput = () => {};
    rl.on("close", () => answered || reject(new Error("Cancelled")));
  });
}

function named(id = "") {
  const spec = findSpec(id);
  if (!spec) throw new Error(`Name an agent: ${AGENT_SPECS.map((a) => a.id).join(", ")}`);
  return spec;
}

async function main() {
  const args = process.argv.slice(2);
  const self = fileURLToPath(import.meta.url);
  // Started by Chrome: the installed copy, with its own folder.
  if (callerId(args)) return runHost(new Store(dirname(realpathSync(self))), pkg.version, args);
  if (process.platform === "win32") throw new Error("Windows isn't supported yet: Grok has no sandbox there");
  const store = new Store(process.env.AGENT_HELPER_DIR || defaultDir());
  switch (args[0]) {
    case "install":
      install(store, self, args.slice(1));
      await doctor(store);
      return;
    case "doctor":
      process.exitCode = (await doctor(store)) ? 0 : 1;
      return;
    case "login": {
      const spec = named(args[1]);
      const code = await new Runner(store).login(spec, args[2] === "--device-auth");
      if (code !== 0 || !spec.account(store.signInDir(spec.id))) throw new Error("Not signed in");
      return console.log(`Signed in. ${spec.name} now uses your account${store.key(spec.id) ? ", not the saved API key" : ""}. In the extension's Settings, choose Check again.`);
    }
    case "logout": {
      const spec = named(args[1]);
      // The CLI's own sign-out first; the folder goes even if that fails.
      if (spec.account(store.signInDir(spec.id))) await new Runner(store).logout(spec).catch((e: Error) => console.error(e.message));
      store.removeSignIn(spec.id);
      return console.log(`Signed out${store.key(spec.id) ? `. ${spec.name} now uses the saved API key` : ""}`);
    }
    case "key": {
      const spec = named(args[1]);
      if (args[2] === "--remove") {
        store.removeKey(spec.id);
        return console.log("Key removed");
      }
      const key = await askSecret(`API key for ${spec.name} (not shown): `);
      if (!/^[\x21-\x7e]{8,500}$/.test(key)) throw new Error("That doesn't look like an API key");
      store.saveKey(spec.id, key);
      if (spec.account(store.signInDir(spec.id))) return console.log(`Key saved, but ${spec.name} uses your account while you are signed in: run "logout ${spec.id}" to use the key.`);
      return console.log("Key saved. In the extension's Settings, choose Check again.");
    }
    case "uninstall":
      rmSync(manifestFile(), { force: true });
      for (const f of ["config.json", "helper.mjs", "launch.sh", "keys", "sign-in", "run"]) rmSync(join(store.dir, f), { recursive: true, force: true });
      return console.log("Removed");
    default:
      console.log(USAGE);
      if (args.length) process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(String((e as Error)?.message ?? e));
  process.exitCode = 1;
});
