// The helper's own folder: its config, the API keys given to it, the CLIs' sign-ins, and one private folder per
// running CLI, which is deleted when that CLI ends (CLIs save every conversation to disk).

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export interface HelperConfig {
  /** Extension ids that may talk to the helper. */
  extensions: string[];
  /** Absolute path of each CLI found, by agent id. */
  agents: Record<string, string>;
}

/** Tests only point this elsewhere; the installed helper uses the folder it lives in. */
export const defaultDir = () =>
  process.platform === "darwin"
    ? join(homedir(), "Library/Application Support/Chrome LLM platform agent helper")
    : join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "chrome-llm-agent-helper");

export class Store {
  constructor(readonly dir: string) {}

  config(): HelperConfig {
    try {
      const c = JSON.parse(readFileSync(join(this.dir, "config.json"), "utf8")) as Partial<HelperConfig>;
      return { extensions: Array.isArray(c.extensions) ? c.extensions : [], agents: c.agents && typeof c.agents === "object" ? c.agents : {} };
    } catch {
      return { extensions: [], agents: {} };
    }
  }

  saveConfig(c: HelperConfig) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, "config.json"), JSON.stringify(c, null, 2), { mode: 0o600 });
  }

  private keyFile = (agent: string) => join(this.dir, "keys", agent);

  key(agent: string): string {
    try {
      return readFileSync(this.keyFile(agent), "utf8").trim();
    } catch {
      return "";
    }
  }

  saveKey(agent: string, key: string) {
    mkdirSync(join(this.dir, "keys"), { recursive: true, mode: 0o700 });
    writeFileSync(this.keyFile(agent), key, { mode: 0o600 });
    chmodSync(this.keyFile(agent), 0o600);
  }

  removeKey(agent: string) {
    rmSync(this.keyFile(agent), { force: true });
  }

  /** Where a CLI keeps its account sign-in: apart from the user's own, and kept between runs. */
  signInDir(agent: string): string {
    const dir = join(this.dir, "sign-in", agent);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Sandbox rules match real paths.
    return realpathSync(dir);
  }

  /** The sign-in file inside `signInDir` (Grok, Codex). */
  signInFile(agent: string): string {
    return join(this.signInDir(agent), "auth.json");
  }

  removeSignIn(agent: string) {
    rmSync(join(this.dir, "sign-in", agent), { recursive: true, force: true });
  }

  /**
   * A new private folder for one CLI process: `home` for its config under the helper's folder,
   * `tempHome` for CLIs that send their home path to the provider, and `work` as its working
   * folder. Both `work` and `tempHome` live under `tmp` in the system temp folder so a path under
   * the user's home folder never gives away the user's name.
   */
  newRun(): { root: string; home: string; tmp: string; tempHome: string; work: string } {
    const root = join(this.dir, "run", `${process.pid}-${randomBytes(6).toString("hex")}`);
    const tmp = mkdtempSync(join(tmpdir(), "agent-"));
    const run = { root, home: join(root, "home"), tmp, tempHome: join(tmp, "home"), work: join(tmp, "work") };
    mkdirSync(run.home, { recursive: true, mode: 0o700 });
    mkdirSync(run.tempHome, { recursive: true, mode: 0o700 });
    mkdirSync(run.work, { recursive: true, mode: 0o700 });
    return run;
  }

  endRun(root: string, tmp?: string) {
    if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }

  /** Folders left by a helper that was killed (another live helper, for another Chrome profile, keeps its own). */
  cleanRuns() {
    const runs = join(this.dir, "run");
    if (!existsSync(runs)) return;
    for (const name of readdirSync(runs)) {
      const pid = Number(/^(\d+)-[0-9a-f]{12}$/.exec(name)?.[1]);
      if (pid && pid !== process.pid && !alive(pid)) this.endRun(join(runs, name));
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
