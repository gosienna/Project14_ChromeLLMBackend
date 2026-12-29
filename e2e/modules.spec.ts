import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, Page, Worker } from "@playwright/test";
import { expect, ORIGIN, OTHER, PAGE, enable, test } from "./fixtures";

// The module bank: a tiny UMD fixture uploaded on the Modules page (no network), its tools called by
// a web page through localLLM.moduleTools() / callModuleTool(), and used by a workflow.

const FIXTURE = join(import.meta.dirname, "pages", "fixture-umd.js");
const ESM = join(import.meta.dirname, "pages", "fixture-esm.js");

async function modulesPage(context: BrowserContext, sw: Worker): Promise<Page> {
  const page = await context.newPage();
  // Settings → Tools → Modules.
  await page.goto(`chrome-extension://${new URL(sw.url()).host}/ui/options.html#modules`);
  await expect(page.getByRole("tab", { name: "Modules" })).toHaveAttribute("aria-selected", "true");
  return page;
}

/** Upload the fixture as module "fixture" with the tool fixture_shout. */
async function addFixture(settings: Page, opts: { codeTool?: boolean } = {}) {
  const page = settings.locator(".module-bank");
  await page.getByText("Add a library", { exact: true }).click();
  await page.getByLabel("Module name").fill("fixture");
  await page.getByLabel("Global the script defines").fill("Fixture");
  await page.getByLabel("Description").first().fill("Test library");
  await page.getByLabel("Script files").setInputFiles(FIXTURE);
  await page.getByRole("button", { name: "Add to bank" }).click();
  await expect(page.locator('[role="status"]')).toContainText("Added fixture");
  const card = page.locator(".wf-card", { hasText: "fixture" });
  await card.getByRole("button", { name: "Open" }).click();
  await card.getByRole("button", { name: "Add tool" }).click();
  await card.getByLabel("Tool name").fill("fixture_shout");
  await card.getByLabel("Tool description").fill("Upper-cases text");
  await card.getByLabel("Parameters (JSON Schema)").fill('{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}');
  await card.getByLabel("Tool code").fill("return { loud: lib.shout(args.text) };");
  // Try it in the sandbox before saving.
  await card.getByLabel("Test arguments (JSON)").fill('{"text":"hi"}');
  await card.getByRole("button", { name: "Test" }).click();
  await expect(card.locator(".wf-output")).toContainText('"loud": "HI"');
  await card.getByRole("button", { name: "Save tool" }).click();
  await expect(card).toContainText("fixture_shout");
  if (opts.codeTool) await card.getByText(/^Code tool fixture_run/).click();
}

test("the module bank refuses ES modules", async ({ context, sw }) => {
  const page = (await modulesPage(context, sw)).locator(".module-bank");
  await page.getByText("Add a library", { exact: true }).click();
  await page.getByLabel("Module name").fill("esm");
  await page.getByLabel("Script files").setInputFiles(ESM);
  await page.getByRole("button", { name: "Add to bank" }).click();
  await expect(page.locator('[role="status"]')).toContainText("ES module");
  await expect(page.locator(".wf-card")).toHaveCount(0);
});

test("a site calls module tools only after the user enables the module for it", async ({ context, sw }) => {
  const bank = await modulesPage(context, sw);
  await addFixture(bank, { codeTool: true });
  await enable(sw, "always");

  const page = await context.newPage();
  await page.goto(PAGE);
  const call = (tool: string, args: object) =>
    page.evaluate(([tool, args]) => (window as any).localLLM.callModuleTool(tool, args).then((v: unknown) => ({ v }), (e: Error) => ({ name: e.name, message: e.message })), [tool, args] as const);

  // Not enabled: nothing listed, calls refused.
  expect(await page.evaluate(() => (window as any).localLLM.moduleTools())).toEqual([]);
  expect(await call("fixture_shout", { text: "hi" })).toEqual({ name: "NotAllowedError", message: expect.stringMatching(/not enabled for this site/) });
  expect(await page.evaluate(() => (window as any).localLLM.capabilities.moduleTools)).toBe(true);

  // Enabled for its tools (the select on the Modules page writes the site's grant).
  await bank.reload();
  const card = bank.locator(".module-bank .wf-card", { hasText: "fixture" });
  await card.getByRole("button", { name: "Open" }).click();
  await card.getByLabel(`Access for ${ORIGIN}`).selectOption("tools");
  await expect.poll(() => page.evaluate(async () => ((await (window as any).localLLM.moduleTools()) as Array<{ name: string }>).map((t) => t.name))).toEqual(["fixture_shout"]);
  expect(await call("fixture_shout", { text: "hi" })).toEqual({ v: { loud: "HI" } });
  // The code tool needs its own grant.
  expect(await call("fixture_run", { code: "return lib.ok" })).toEqual({ name: "NotAllowedError", message: expect.stringMatching(/code tool is not enabled/) });

  // Inside the model's tool loop (echo engine: "/tool <name> <json>").
  const answer = await page.evaluate(async () => {
    const llm = (window as any).localLLM;
    const s = await (window as any).LanguageModel.create({ tools: await llm.moduleTools() });
    return s.prompt('/tool fixture_shout {"text":"loud"}');
  });
  expect(answer).toBe('Tool fixture_shout said: {"loud":"LOUD"}');

  // Tools + code tool: the site's model runs code against the library; canvases come back as PNGs.
  await card.getByLabel(`Access for ${ORIGIN}`).selectOption("code");
  await expect.poll(async () => (await call("fixture_run", { code: "return [lib.ok, lib.shout(input)]", input: "x" }))).toEqual({ v: [true, "X"] });
  const png = (await call("fixture_run", { code: 'const c = document.createElement("canvas"); c.width = 2; c.height = 2; return c;' })) as { v: string };
  expect(png.v).toMatch(/^data:image\/png;base64,/);
  // Sandboxed: no extension APIs.
  expect(await call("fixture_run", { code: "return typeof chrome === 'undefined' || !chrome.runtime?.id" })).toEqual({ v: true });

  // Another origin, enabled for the model but not for the module, is refused.
  await sw.evaluate((origin) => (globalThis as any).__test.enableSite(origin, "always"), new URL(OTHER).origin);
  const other = await context.newPage();
  await other.goto(OTHER);
  const refused = await other.evaluate(() => (window as any).localLLM.callModuleTool("fixture_shout", { text: "x" }).then(() => "ran", (e: Error) => e.name));
  expect(refused).toBe("NotAllowedError");
});

test("an app activates a module: steps load it, apps get it, the chat calls its tools", async ({ context, sw }) => {
  const bank = await modulesPage(context, sw);
  await addFixture(bank);
  const extId = new URL(sw.url()).host;
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await expect(canvas.locator(".wf-canvas")).toBeVisible();
  const say = async (text: string, wait = true) => {
    const message = canvas.getByLabel("Message", { exact: true });
    await message.fill(text);
    await message.press("Enter");
    if (wait) await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
  };

  // The model activates it through the workflow tools.
  await say('/tool module_activate {"name":"fixture"}');
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Modules" }).click();
  await expect(canvas.locator(".wf-module", { hasText: "fixture" }).getByRole("checkbox")).toBeChecked();

  // The chat calls the module's tool (offered from the next message on).
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await say('/tool fixture_shout {"text":"chat"}');
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("CHAT");

  // A block's code loads the library and calls the tool through api.tool.
  await say('/tool block_create {"title":"Use fixture"}');
  await say('/tool component_write {"scope":"1","name":"main.js","kind":"script","content":"const F = await api.module(\\"fixture\\"); const t = await api.tool(\\"fixture_shout\\", { text: \\"step\\" }); return [F.ok, t.loud];"}');
  await canvas.locator(".wf-block").first().click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await canvas.locator(".wf-run-toggle").click();
  await canvas.getByRole("button", { name: "Run block" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText('"STEP"');

  // A UI gets the library as a global before its own scripts.
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await say('/tool block_create {"title":"App"}');
  await say('/tool component_write {"scope":"App","name":"index.html","kind":"html","content":"<h1 id=t></h1><script src=\\"app.js\\"></script>"}');
  await say('/tool component_write {"scope":"global","name":"app.js","kind":"script","content":"document.getElementById(\\"t\\").textContent = Fixture.shout(\\"app\\");"}');
  // block_preview switches the panel to the App tab.
  await say('/tool block_preview {"block":"App"}', false);
  await expect(canvas.locator(".wf-frame-box:not(.wf-frame-hidden)").frameLocator(".wf-block-frame").frameLocator("#app").locator("h1")).toHaveText("APP");

  // A workflow test (inline code) loads the module, calls its tool and checks the app that uses it.
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
  const testCode = `test("fixture", async (t) => {
  const F = await t.module("fixture");
  expect(F.ok).toBe(true);
  expect((await t.tool("fixture_shout", { text: "x" })).loud).toBe("X");
  await t.block("App");
  expect(await t.text("h1")).toBe("APP");
});`;
  await say(`/tool run_tests ${JSON.stringify({ scope: "global", code: testCode })}`);
  expect(JSON.parse((await canvas.locator(".pg-tool-result").last().textContent())!)).toMatchObject({ passed: 1, total: 1 });

  // Export carries the reference, not the code.
  const [download] = await Promise.all([canvas.waitForEvent("download"), canvas.locator(".wf-head").getByRole("button", { name: "Export" }).click()]);
  const file = JSON.parse(await readFile((await download.path())!, "utf8"));
  // An uploaded module has no download URL: only its name travels.
  expect(file.workflow.modules).toEqual([{ name: "fixture" }]);
  expect(JSON.stringify(file)).not.toContain("toUpperCase");
});
