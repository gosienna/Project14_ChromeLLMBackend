// The real helper, started by Chrome through native messaging, with a fake agent
// (test/fake-acp-agent.mjs) in place of Grok CLI. For agents.spec.ts and agent-view.spec.ts.

import { chromium, expect, test as base, type BrowserContext, type Worker } from "@playwright/test";
import { build } from "esbuild";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const extPath = join(root, "dist-test");
const preinstalled = "/opt/pw-browsers/chromium-1194/chrome-linux/chrome";
const HOST = "com.local_llm.agent_helper";

export interface Setup { context: BrowserContext; sw: Worker; id: string; installHelper(ids?: string[]): Promise<void> }

export const test = base.extend<{ x: Setup }>({
  x: async ({}, use) => {
    const profile = mkdtempSync(join(tmpdir(), "agents-e2e-"));
    const context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      headless: true,
      executablePath: process.env.PW_CHROMIUM || (existsSync(preinstalled) ? preinstalled : undefined),
      args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
    });
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    await expect.poll(() => sw.evaluate(() => typeof (globalThis as any).__test)).toBe("object");
    await sw.evaluate(() => chrome.storage.local.set({ settings: { local: { modelId: "echo-test", enginePin: {} }, agents: { enabled: true } } }));
    const id = new URL(sw.url()).host;
    const installHelper = async (ids = [id]) => {
      const dir = join(profile, "helper");
      mkdirSync(join(dir, "keys"), { recursive: true });
      mkdirSync(join(profile, "NativeMessagingHosts"), { recursive: true });
      await build({ entryPoints: [join(root, "packages/agent-helper/src/cli.ts")], bundle: true, platform: "node", format: "esm", outfile: join(dir, "helper.mjs"), logLevel: "error" });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ extensions: ids, agents: { "grok-cli": join(root, "test/fake-acp-agent.mjs") } }));
      writeFileSync(join(dir, "keys/grok-cli"), "xai-test-key");
      writeFileSync(join(dir, "launch.sh"), `#!/bin/sh\nexec '${process.execPath}' '${join(dir, "helper.mjs")}' "$@"\n`, { mode: 0o755 });
      writeFileSync(join(profile, "NativeMessagingHosts", `${HOST}.json`), JSON.stringify({ name: HOST, description: "test", path: join(dir, "launch.sh"), type: "stdio", allowed_origins: [`chrome-extension://${id}/`] }));
    };
    await use({ context, sw, id, installHelper });
    await context.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  },
});

export { expect };
