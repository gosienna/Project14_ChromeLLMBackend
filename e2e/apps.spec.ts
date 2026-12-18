import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// My apps (the side panel's home), developer mode, and a workflow opened as an app.

const appFile = {
  format: "agent-browser-toolkit/workflow",
  version: 2,
  exportedAt: "2026-12-18T00:00:00.000Z",
  summary: "",
  requires: { backends: [], tools: [] },
  workflow: {
    name: "Greeter",
    description: "Says hello.",
    schema: 2,
    view: { x: 0, y: 0, zoom: 1 },
    globals: [],
    blocks: [
      { id: "setup", title: "Setup", instruction: "", position: { x: 100, y: 80 }, components: [{ name: "main.js", kind: "script", content: "return 1;" }] },
      { id: "face", title: "Face", instruction: "", position: { x: 400, y: 80 }, components: [{ name: "index.html", kind: "html", content: "<h1 id=hello>Hello from the app</h1>" }] },
    ],
    edges: [],
    app: { icon: "👋", mainBlock: "face" },
  },
};

const shownApp = (page: Page) => page.locator(".wf-frame-box:not(.wf-frame-hidden)").frameLocator(".wf-block-frame").frameLocator("#app");

test("without developer mode the side panel shows My apps and Settings; the switch brings the rest back", async ({ context, sw }) => {
  await sw.evaluate(() => chrome.storage.local.set({ settings: { local: { modelId: "echo-test", enginePin: {} }, developerMode: false } }));
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.setViewportSize({ width: 420, height: 800 });
  await page.goto(`chrome-extension://${extId}/ui/sidepanel.html`);
  const nav = page.locator(".sp-nav");
  await expect(nav.getByRole("button", { name: "My apps" })).toHaveAttribute("aria-pressed", "true");
  await expect(nav.locator(".sp-tab:visible")).toHaveText(["My apps", "Settings", "Open in tab ↗"]);
  await expect(page.frameLocator('iframe[title="My apps"]').locator("h1")).toHaveText("My apps");

  await nav.getByRole("button", { name: "Settings" }).click();
  await page.frameLocator('iframe[title="Settings"]').getByLabel("Developer mode").check();
  await expect(nav.locator(".sp-tab:visible")).toHaveText(["My apps", "Site", "Playground", "Workflows", "Skills", "Settings", "Open in tab ↗"]);
  await page.frameLocator('iframe[title="Settings"]').getByLabel("Developer mode").uncheck();
  await expect(nav.locator(".sp-tab:visible")).toHaveText(["My apps", "Settings", "Open in tab ↗"]);
  // Settings stays shown; a hidden view's frame isn't.
  await expect(nav.getByRole("button", { name: "Settings" })).toHaveAttribute("aria-pressed", "true");
});

test("My apps: add, review, install and run an app; its main block opens with its own UI", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.setViewportSize({ width: 480, height: 900 });
  await page.goto(`chrome-extension://${extId}/ui/apps.html?panel=1`);
  await expect(page.locator(".apps-grid")).toContainText("No apps yet");

  // Not now: the tile asks for a review instead of running.
  await page.getByLabel("Workflow file", { exact: true }).setInputFiles({ name: "greeter.workflow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(appFile)) });
  await page.getByRole("dialog", { name: "Review workflow" }).getByRole("button", { name: "Not now" }).click();
  const tile = page.locator(".apps-tile", { hasText: "Greeter" });
  await expect(tile.locator(".apps-icon")).toHaveText("👋");
  await expect(tile).toContainText("Not installed yet");
  await expect(tile.getByRole("button", { name: "Run" })).toHaveCount(0);

  // Review → Install & open runs the app's main block (Face, not the first block).
  await tile.getByRole("button", { name: "Review" }).click();
  await page.getByRole("dialog", { name: "Review workflow" }).getByRole("button", { name: "Install & open" }).click();
  await expect(page).toHaveURL(/workflow\.html\?id=.*&block=.*&app=1&panel=1/);
  await expect(page.locator(".wf-block-view-title")).toHaveText("Greeter");
  await expect(page.locator(".wf-app-icon")).toHaveText("👋");
  await expect(shownApp(page).locator("#hello")).toHaveText("Hello from the app");
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^To / })).toHaveCount(0);
  await expect(page.locator(".wf-block-logs-box")).toBeHidden();

  // Back to My apps: now it runs straight away.
  await page.getByRole("link", { name: "← My apps" }).click();
  await expect(page).toHaveURL(/apps\.html\?panel=1/);
  await page.locator(".apps-tile", { hasText: "Greeter" }).getByRole("button", { name: "Run" }).click();
  await expect(shownApp(page).locator("#hello")).toHaveText("Hello from the app");
  await page.getByRole("link", { name: "Edit" }).click();
  await expect(page).toHaveURL(/workflow\.html\?id=[^&]+&panel=1$/);

  // Remove takes two clicks.
  await page.goto(`chrome-extension://${extId}/ui/apps.html?panel=1`);
  const remove = page.locator(".apps-tile", { hasText: "Greeter" }).getByRole("button", { name: "Remove" });
  await remove.click();
  await page.locator(".apps-tile", { hasText: "Greeter" }).getByRole("button", { name: "Click again to remove" }).click();
  await expect(page.locator(".apps-tile")).toHaveCount(0);
});

test("the canvas sets the app icon and the block My apps opens, and exports carry them", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New workflow" }).click()]);
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await expect(canvas.locator(".wf-block")).toHaveCount(2);
  // Workflow settings: the Global node, Components tab.
  await canvas.locator(".wf-global").click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Components" }).click();
  const icon = canvas.getByLabel("App icon");
  await icon.fill("<b>");
  await icon.press("Enter");
  await expect(icon).toHaveValue("");
  await icon.fill("🧪");
  await icon.press("Enter");
  const opens = canvas.getByLabel("My apps opens");
  const second = await opens.locator("option").nth(2).getAttribute("value");
  await opens.selectOption(second!);
  const [download] = await Promise.all([canvas.waitForEvent("download"), canvas.locator(".wf-head").getByRole("button", { name: "Export" }).click()]);
  const { readFile } = await import("node:fs/promises");
  const file = JSON.parse(await readFile((await download.path())!, "utf8"));
  expect(file.workflow.app).toEqual({ icon: "🧪", mainBlock: second });
});
