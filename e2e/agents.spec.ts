// Agent CLIs as backends: the real helper, started by Chrome through native messaging, with a fake
// agent (test/fake-acp-agent.mjs). Websites and page blocks must never reach one.

import { chromium, expect, test as base, type BrowserContext, type Page, type Worker } from "@playwright/test";
import { build } from "esbuild";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORIGIN, PAGE } from "./fixtures";

const root = join(import.meta.dirname, "..");
const extPath = join(root, "dist-test");
const preinstalled = "/opt/pw-browsers/chromium-1194/chrome-linux/chrome";
const HOST = "com.local_llm.agent_helper";

interface Setup { context: BrowserContext; sw: Worker; id: string; installHelper(ids?: string[]): Promise<void> }

const test = base.extend<{ x: Setup }>({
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

async function openPlayground(x: Setup): Promise<Page> {
  const page = await x.context.newPage();
  await page.goto(`chrome-extension://${x.id}/ui/playground.html`);
  await expect(page.locator("select optgroup[label^='Local agents']")).toHaveCount(1);
  return page;
}

const check = (page: Page) => page.evaluate(() => chrome.runtime.sendMessage({ type: "agents:check" }));

test("chat with an agent: streamed answer, the next turn in the same session, Stop", async ({ x }) => {
  await x.installHelper();
  const page = await openPlayground(x);
  await check(page);
  await page.reload();
  const picker = page.locator("select:has(optgroup[label='Local agents'])");
  await expect(picker.locator("option[value='grok-cli:fake-2']")).toHaveCount(1);
  await picker.selectOption("grok-cli");
  await expect(page.getByText("default model on Grok CLI · temperature is ignored")).toBeVisible();

  const box = page.getByPlaceholder("Message");
  await box.fill("hello agent");
  await box.press("Enter");
  await expect(page.getByText(/\[fake-1 session 2 prompt 1\]/)).toBeVisible({ timeout: 15_000 });
  await box.fill("and again");
  await box.press("Enter");
  await expect(page.getByText(/\[fake-1 session 2 prompt 2\]/)).toBeVisible({ timeout: 15_000 });

  await box.fill("HANG");
  await box.press("Enter");
  await page.getByRole("button", { name: "Stop" }).click();
  await box.fill("after stop");
  await box.press("Enter");
  await expect(page.getByText(/prompt 1\][\s\S]*after stop/).last()).toBeVisible({ timeout: 15_000 });
});

test("starting the CLI updates the model list in open Chat and Build pages", async ({ x }) => {
  await x.installHelper();
  const page = await openPlayground(x);
  await check(page);
  // An old list, from before the CLI offered fake-2.
  await x.sw.evaluate(async () => {
    const { agentStatus } = await chrome.storage.local.get("agentStatus") as any;
    agentStatus.agents[0].models = agentStatus.agents[0].models.slice(0, 1);
    await chrome.storage.local.set({ agentStatus });
  });
  await page.reload();
  const list = await x.context.newPage();
  await list.goto(`chrome-extension://${x.id}/ui/workflows.html`);
  const [canvas] = await Promise.all([x.context.waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
  const added = (p: Page) => p.locator("option[value='grok-cli:fake-2']");
  await expect(canvas.locator("option[value='grok-cli']").first()).toBeAttached();
  await expect(added(canvas)).toHaveCount(0);

  await page.bringToFront();
  await page.locator("select:has(optgroup[label='Local agents'])").selectOption("grok-cli");
  await expect(added(page)).toHaveCount(0);
  const box = page.getByPlaceholder("Message");
  await box.fill("hello agent");
  await box.press("Enter");
  await expect(page.getByText(/prompt<hello agent/)).toBeVisible({ timeout: 15_000 });
  await expect(added(page)).toHaveCount(1);
  await expect(added(canvas).first()).toBeAttached();
  // The chat goes on as it was.
  await expect(page.locator("select:has(optgroup[label='Local agents'])")).toHaveValue("grok-cli");
  await expect(page.getByText(/prompt<hello agent/)).toBeVisible();
});

test("an answer over 1 MB arrives whole, and an agent that uses a tool or crashes gives an error", async ({ x }) => {
  await x.installHelper();
  const page = await openPlayground(x);
  await check(page);
  const ask = (text: string) => page.evaluate((text) => new Promise<{ text: string; error?: string }>((resolve) => {
    const port = chrome.runtime.connect({ name: "llm-playground" });
    let out = "";
    port.onMessage.addListener((m) => {
      if (m.kind === "chunk") out += m.text;
      else if (m.id === "c" && m.kind === "result") port.postMessage({ backend: "grok-cli", req: { kind: "prompt", id: "p", sessionId: m.value.sessionId, input: [{ role: "user", content: text }], stream: true } });
      else if (m.kind === "error" || (m.id === "p" && m.kind === "done")) resolve({ text: out, error: m.message });
    });
    port.postMessage({ backend: "grok-cli", req: { kind: "create", id: "c", options: {}, monitor: false } });
  }), text);
  const big = await ask("BIG");
  expect(big.error).toBeUndefined();
  expect(big.text.length).toBe(1_200_000);
  expect((await ask("TOOL")).error).toContain("tool of its own");
  expect((await ask("CRASH")).error).toContain("stopped (exit code 3)");
  expect((await ask("fine")).text).toContain("prompt<fine>");
});

test("Settings says what is missing; a helper that doesn't allow this extension is refused", async ({ x }) => {
  const page = await x.context.newPage();
  await page.goto(`chrome-extension://${x.id}/ui/options.html`);
  await page.getByRole("tab", { name: "Local agents" }).click();
  const card = page.locator("[data-agent='grok-cli']");
  await card.getByRole("button", { name: "Check again" }).click();
  await expect(card).toContainText("The helper isn't installed on this computer");
  await expect(card).toContainText(`install --extension-id ${x.id}`);
  await x.installHelper(["b".repeat(32)]);
  await card.getByRole("button", { name: "Check again" }).click();
  await expect(card).toContainText("The helper stopped");
  await x.installHelper();
  await card.getByRole("button", { name: "Check again" }).click();
  await expect(card).toContainText("✓ Ready");
  for (const id of ["codex-cli", "claude-code", "gemini-cli"]) {
    await expect(page.locator(`[data-agent='${id}']`)).toContainText("was not found on this computer");
  }
  await page.locator("#agents").getByRole("button", { name: "Turn off" }).click();
  await expect(card).toContainText("local agents are off");
});

test("websites never get an agent, even when storage says so; page blocks don't either", async ({ x }) => {
  await x.installHelper();
  const ui = await openPlayground(x);
  expect((await check(ui)).value.agents[0].state).toBe("ready");
  await x.sw.evaluate((origin) => (globalThis as any).__test.enableSite(origin, "always", { allowedBackends: ["local", "grok-cli"], backend: "grok-cli", allowFallback: false }), ORIGIN);
  const site = await x.context.newPage();
  await site.goto(PAGE);
  const tried = await site.evaluate(async () => {
    const LM = (window as any).LanguageModel;
    const attempt = (o?: object) => LM.create(o).then(() => "created", (e: Error) => `${e.name}: ${e.message}`);
    return {
      models: (await (window as any).localLLM.models()).map((m: any) => m.id),
      stored: await attempt(),
      named: await attempt({ model: "grok-cli" }),
      codex: await attempt({ model: "codex-cli" }),
      claude: await attempt({ model: "claude-code" }),
      gemini: await attempt({ model: "gemini-cli" }),
      model: await attempt({ model: "grok-cli:fake-1" }),
      availability: await LM.availability(),
    };
  });
  expect(tried.models.filter((id: string) => /^(grok-cli|codex-cli|claude-code|gemini-cli)/.test(id))).toEqual([]);
  expect(tried.stored).toContain("NotSupportedError");
  expect(tried.named).toContain("NotSupportedError");
  expect(tried.codex).toContain("NotSupportedError");
  expect(tried.claude).toContain("NotSupportedError");
  expect(tried.gemini).toContain("NotSupportedError");
  expect(tried.model).toContain("NotSupportedError");
  expect(tried.availability).toBe("unavailable");

  const create = (page: Page) => page.evaluate(() => new Promise<string>((resolve) => {
    const port = chrome.runtime.connect({ name: "llm-playground" });
    port.onMessage.addListener((m) => m.id === "c" && m.kind !== "progress" && resolve(m.kind === "error" ? m.message : m.kind));
    port.postMessage({ backend: "grok-cli", req: { kind: "create", id: "c", options: {}, monitor: false } });
  }));
  expect(await create(ui)).toBe("result");
  const block = await x.context.newPage();
  await block.goto(`chrome-extension://${x.id}/ui/page-block.html`);
  expect(await create(block)).toBe("Agents on this computer aren't available here");
});
