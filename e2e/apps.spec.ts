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
  await expect(nav.locator(".sp-tab:visible")).toHaveText(["My apps", "Site", "Playground", "Build", "Skills", "Settings", "Open in tab ↗"]);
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
  await page.getByLabel("App file", { exact: true }).setInputFiles({ name: "greeter.workflow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(appFile)) });
  await page.getByRole("dialog", { name: "Review app" }).getByRole("button", { name: "Not now" }).click();
  const tile = page.locator(".apps-tile", { hasText: "Greeter" });
  await expect(tile.locator(".apps-icon")).toHaveText("👋");
  await expect(tile).toContainText("Not installed yet");
  await expect(tile.getByRole("button", { name: "Run" })).toHaveCount(0);

  // Review → Install & open runs the app's main block (Face, not the first block).
  await tile.getByRole("button", { name: "Review" }).click();
  await page.getByRole("dialog", { name: "Review app" }).getByRole("button", { name: "Install & open" }).click();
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
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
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

test("My apps lists the built-in shared Drive repo: connect, add an app, review, run; Added and Update", async ({ context, sw }) => {
  const t = "2026-12-01T00:00:00.000Z";
  const file = (name: string) => JSON.stringify({ ...appFile, workflow: { ...appFile.workflow, name } });
  await sw.evaluate(([t, content]) => chrome.storage.local.set({
    testBuiltInHosts: [{ folderId: "builtinhost001", name: "Shared apps" }],
    testDriveFake: {
      account: { name: "Test User", email: "test@example.com" },
      granted: [],
      counter: 0,
      files: {
        builtinhost001: { id: "builtinhost001", name: "Shared apps", mimeType: "application/vnd.google-apps.folder", parents: ["other"], modifiedTime: t, owner: "Host" },
        greeter00001: { id: "greeter00001", name: "Greeter.workflow.json", mimeType: "application/json", parents: ["builtinhost001"], content, modifiedTime: t, owner: "Host" },
      },
    },
  }), [t, file("Greeter")] as const);
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.setViewportSize({ width: 480, height: 900 });
  await page.goto(`chrome-extension://${extId}/ui/apps.html?panel=1`);

  const shared = page.locator(".apps-shared");
  await expect(shared.locator("h3")).toHaveText("Shared apps");
  await shared.getByRole("button", { name: "Connect Google Drive" }).click();
  const entry = shared.locator(".drive-entry", { hasText: "Greeter" });
  await expect(entry).toBeVisible();

  // Add → the install review → Install & open runs it as an app.
  await entry.getByRole("button", { name: "Add" }).click();
  await page.getByRole("dialog", { name: "Review app" }).getByRole("button", { name: "Install & open" }).click();
  await expect(page).toHaveURL(/workflow\.html\?id=.*&block=.*&app=1&panel=1/);
  await expect(shownApp(page).locator("#hello")).toHaveText("Hello from the app");

  // Back in My apps: its tile runs, and the shared entry says Added.
  await page.getByRole("link", { name: "← My apps" }).click();
  await expect(page.locator(".apps-tile", { hasText: "Greeter" }).getByRole("button", { name: "Run" })).toBeVisible();
  await expect(entry).toContainText("Added");

  // A newer version in Drive: Update brings it in untrusted, through the review again.
  await sw.evaluate(() => chrome.storage.local.get("testDriveFake").then((v) => {
    const s = v.testDriveFake as any;
    s.files.greeter00001.content = s.files.greeter00001.content.replace('"Greeter"', '"Greeter 2"');
    return chrome.storage.local.set({ testDriveFake: s });
  }));
  await page.reload();
  await page.locator(".apps-shared .drive-entry").getByRole("button", { name: "Update" }).click();
  await page.getByRole("dialog", { name: "Review app" }).getByRole("button", { name: "Not now" }).click();
  const tile = page.locator(".apps-tile", { hasText: "Greeter 2" });
  await expect(tile).toContainText("Not installed yet");
  await expect(page.locator(".apps-tile")).toHaveCount(1);
  await expect(page.locator(".apps-shared .drive-entry")).toContainText("Added");
});

test("My apps shows no Shared apps section when the build lists no shared repo", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/apps.html?panel=1`);
  await expect(page.locator("h1")).toHaveText("My apps");
  await expect(page.locator(".apps-add")).toBeVisible();
  await expect(page.locator(".apps-shared")).toHaveCount(0);
});

test("an app with only a page block shows where it runs and switches it on and off from its tile", async ({ context, sw }) => {
  const pageOnly = {
    ...appFile,
    workflow: {
      ...appFile.workflow,
      name: "Page helper",
      app: undefined,
      blocks: [{
        id: "pb", title: "Helper", instruction: "", position: { x: 0, y: 0 }, mode: "live", location: "page",
        page: { matches: ["http://localhost:*/article.html"], start: "button" },
        components: [{ name: "index.html", kind: "html", content: "<p>hi</p>" }],
      }],
    },
  };
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.setViewportSize({ width: 480, height: 900 });
  await page.goto(`chrome-extension://${extId}/ui/apps.html?panel=1`);
  await page.getByLabel("App file", { exact: true }).setInputFiles({ name: "helper.workflow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(pageOnly)) });
  await page.getByRole("dialog", { name: "Review app" }).getByRole("button", { name: "Install & open" }).click();
  // Install & open stays here: there's no app view to open.
  await expect(page).toHaveURL(/apps\.html/);
  const tile = page.locator(".apps-tile", { hasText: "Page helper" });
  await expect(tile).not.toContainText("Nothing to run");
  await expect(tile.getByRole("button", { name: "Run" })).toHaveCount(0);
  await expect(tile.locator(".apps-page-block")).toContainText("Runs on http://localhost:*/article.html. Off.");

  const indexed = () => sw.evaluate(async () => (((await chrome.storage.local.get("pageBlocks")).pageBlocks as unknown[] | undefined) ?? []).length);
  await tile.getByRole("button", { name: "Turn on" }).click();
  await expect(tile.locator(".apps-page-block")).toContainText("On: it starts on http://localhost:*/article.html.");
  await expect.poll(indexed, { timeout: 10_000 }).toBe(1);
  await tile.getByRole("button", { name: "Turn off" }).click();
  await expect(tile.locator(".apps-page-block")).toContainText("Off.");
  await expect.poll(indexed, { timeout: 10_000 }).toBe(0);
});

async function panelWithGreeter(context: import("@playwright/test").BrowserContext, sw: import("@playwright/test").Worker, developerMode: boolean) {
  await sw.evaluate((dev) => chrome.storage.local.set({ settings: { local: { modelId: "echo-test", enginePin: {} }, developerMode: dev } }), developerMode);
  const extId = new URL(sw.url()).host;
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 420, height: 900 });
  await panel.goto(`chrome-extension://${extId}/ui/sidepanel.html`);
  await panel.locator(".sp-nav").getByRole("button", { name: "My apps" }).click();
  const apps = panel.frameLocator('iframe[title="My apps"]');
  await apps.getByLabel("App file", { exact: true }).setInputFiles({ name: "greeter.workflow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(appFile)) });
  await apps.getByRole("dialog", { name: "Review app" }).getByRole("button", { name: "Install & open" }).click();
  await expect(apps.locator(".wf-block-view-title")).toHaveText("Greeter");
  return { panel, apps };
}

test("in developer mode, My apps' Edit switches the side panel to Build with that app's canvas", async ({ context, sw }) => {
  const { panel, apps } = await panelWithGreeter(context, sw, true);
  // From the app view.
  await apps.getByRole("link", { name: "Edit" }).click();
  const nav = panel.locator(".sp-nav");
  await expect(nav.getByRole("button", { name: "Build" })).toHaveAttribute("aria-pressed", "true");
  const canvas = panel.frameLocator('iframe[title="Build"]');
  await expect(canvas.locator(".wf-block")).toHaveCount(2);
  await expect.poll(() => panel.frames().find((f) => /workflow\.html\?id=/.test(f.url()) && !/app=1/.test(f.url()))?.url() ?? "").toMatch(/workflow\.html\?id=[^&]+&panel=1$/);
  // My apps still shows the app; back to the list, and the tile's Edit lands on the same canvas.
  await nav.getByRole("button", { name: "My apps" }).click();
  await expect(apps.locator(".wf-block-view-title")).toHaveText("Greeter");
  await apps.getByRole("link", { name: "← My apps" }).click();
  await apps.locator(".apps-tile", { hasText: "Greeter" }).getByRole("link", { name: "Edit" }).click();
  await expect(nav.getByRole("button", { name: "Build" })).toHaveAttribute("aria-pressed", "true");
  await expect(canvas.locator(".wf-block")).toHaveCount(2);
});

test("without developer mode, My apps' Edit opens the canvas in a tab and the My apps view stays on My apps", async ({ context, sw }) => {
  const { panel, apps } = await panelWithGreeter(context, sw, false);
  await apps.getByRole("link", { name: "← My apps" }).click();
  const tile = apps.locator(".apps-tile", { hasText: "Greeter" });
  const [canvas] = await Promise.all([context.waitForEvent("page"), tile.getByRole("link", { name: "Edit" }).click()]);
  await expect(canvas).toHaveURL(/\/ui\/workflow\.html\?id=[^&]+$/);
  await canvas.close();
  await expect(apps.locator("h1")).toHaveText("My apps");

  // Should the frame end up elsewhere, the My apps button brings it back.
  const frame = panel.frame({ url: /apps\.html/ })!;
  await frame.evaluate(() => (location.href = "workflows.html?panel=1"));
  await expect.poll(() => panel.frames().some((f) => /workflows\.html/.test(f.url()))).toBe(true);
  await panel.locator(".sp-nav").getByRole("button", { name: "Settings" }).click();
  await panel.locator(".sp-nav").getByRole("button", { name: "My apps" }).click();
  await expect(apps.locator("h1")).toHaveText("My apps");
});
