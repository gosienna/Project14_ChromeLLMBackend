import { expect, test } from "./fixtures";

// The Chrome side panel shell, loaded as a page: its views are frames of the extension's pages.

test("the side panel shell frames each view and keeps it alive", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.setViewportSize({ width: 420, height: 800 });
  await page.goto(`chrome-extension://${extId}/ui/sidepanel.html`);
  const nav = page.locator(".sp-nav");
  await expect(nav.getByRole("button", { name: "My apps" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.frameLocator('iframe[title="My apps"]').locator("h1")).toHaveText("My apps");

  // The playground's port connects from the framed page (no tab), and its own mode tabs are hidden.
  await nav.getByRole("button", { name: "Chat" }).click();
  const pg = page.frameLocator('iframe[title="Chat"]');
  await expect(pg.locator(".pg-head")).toContainText("on dummy");
  await expect(pg.locator(".mode-tabs")).toBeHidden();
  const message = pg.getByLabel("Message", { exact: true });
  await message.fill("hello panel");
  await message.press("Enter");
  await expect(pg.locator(".pg-assistant .pg-text").first()).toHaveText("Echo #1: hello panel");

  // Switching away and back keeps the chat.
  await nav.getByRole("button", { name: "Settings" }).click();
  await expect(page.frameLocator('iframe[title="Settings"]').locator("h1")).toHaveText("Chrome LLM platform");
  await nav.getByRole("button", { name: "Chat" }).click();
  await expect(pg.locator(".pg-assistant .pg-text").first()).toHaveText("Echo #1: hello panel");

  // A workflow opens inside the panel's frame, with a way back and a move to a window.
  await nav.getByRole("button", { name: "Build" }).click();
  const wf = page.frameLocator('iframe[title="Build"]');
  await wf.getByRole("button", { name: "New app" }).click();
  await expect(wf.locator(".wf-head")).toBeVisible();
  await expect(wf.getByRole("button", { name: "⤢ Open in window" })).toBeVisible();
  const [win] = await Promise.all([context.waitForEvent("page"), wf.getByRole("button", { name: "⤢ Open in window" }).click()]);
  await expect(win).toHaveURL(/\/ui\/workflow\.html\?id=[^&]+$/);
  await expect(win.locator(".wf-head")).toBeVisible();
  await expect(wf.getByRole("button", { name: "New app" })).toBeVisible();

  // The shell's Open in tab on a framed workflow moves it the same way.
  await wf.getByRole("button", { name: "Open", exact: true }).first().click();
  await expect(wf.locator(".wf-head")).toBeVisible();
  const [tab] = await Promise.all([context.waitForEvent("page"), nav.getByRole("button", { name: "Open in tab" }).click()]);
  await expect(tab).toHaveURL(/\/ui\/workflow\.html\?id=[^&]+$/);
  await expect(wf.getByRole("button", { name: "New app" })).toBeVisible();
});
