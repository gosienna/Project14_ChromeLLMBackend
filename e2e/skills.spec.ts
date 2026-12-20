import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Skills with the echo engine ("Echo #N: <text>"; "/tool <name> <json>" calls a tool it was offered).

async function createSkill(context: BrowserContext, extId: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/skills.html`);
  await expect(page.getByRole("navigation", { name: "Build" }).getByRole("link", { name: "Skills" })).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "New skill" }).click();
  await page.getByLabel("Skill name").fill("demo-skill");
  await page.getByLabel("Description").fill("Answer like a pirate");
  await page.getByLabel("Instructions (Markdown)").fill("Say arr before every answer.");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.locator('[data-skill="demo-skill"]')).toContainText("Answer like a pirate");
  return page;
}

async function say(page: Page, text: string) {
  const message = page.getByLabel("Message", { exact: true });
  await message.fill(text);
  await message.press("Enter");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
}

test("the playground lists skills that are on, reads them, and drops them when switched off", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await createSkill(context, extId);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  await expect(page.locator(".pg-skills-box > summary")).toHaveText("Skills · 1/1 on");

  await say(page, "hello");
  const reply = page.locator(".pg-assistant").first();
  await reply.getByRole("button", { name: "Raw" }).click();
  await expect(reply.locator(".pg-raw")).toContainText("- demo-skill: Answer like a pirate");

  await say(page, '/tool skill_read {"name":"demo-skill"}');
  await expect(page.locator(".pg-assistant > .pg-text").last()).toContainText("Say arr before every answer.");

  // Switched off: no longer listed, and skill_read isn't offered.
  await page.locator(".pg-advanced > summary").click();
  await page.locator(".pg-skills-box > summary").click();
  await page.getByLabel("Use skill demo-skill").uncheck();
  await expect(page.locator(".pg-skills-box > summary")).toHaveText("Skills · 0/1 on");
  await say(page, '/tool skill_read {"name":"demo-skill"}');
  await expect(page.locator(".pg-assistant > .pg-text").last()).toContainText('Echo #3: /tool skill_read');
});

test("an app block has no skills until the user adds one in its Skills tab", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await createSkill(context, extId);
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await expect(canvas.locator(".wf-canvas")).toBeVisible();
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await expect(canvas.locator(".wf-block")).toHaveCount(1);

  const ctx = canvas.locator(".wf-ctx");
  await canvas.locator(".wf-chat").getByRole("button", { name: "More" }).click();
  await canvas.getByRole("button", { name: "Context" }).click();
  await ctx.locator("summary", { hasText: "System prompt" }).click();
  await expect(ctx.locator(".pg-prompt").first()).toContainText("This block has no skills");
  await ctx.locator("summary", { hasText: /^Tools \(\d+\)/ }).click();
  await expect(ctx.locator(".wf-ctx-tools")).not.toContainText("skill_read");

  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Skills" }).click();
  await canvas.getByLabel("Use skill demo-skill in this block").check();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await expect(ctx.locator(".pg-prompt").first()).toContainText("- demo-skill: Answer like a pirate");
  await expect(ctx.locator(".wf-ctx-tools")).toContainText("skill_read");
  await say(canvas, '/tool skill_read {"name":"demo-skill"}');
  await expect(canvas.locator(".pg-assistant > .pg-text").last()).toContainText("Say arr before every answer.");
});

test("Skills is a tab of the side panel's Build view", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/sidepanel.html`);
  await page.locator(".sp-nav").getByRole("button", { name: "Build" }).click();
  const build = page.frameLocator('iframe[title="Build"]');
  await build.getByRole("navigation", { name: "Build" }).getByRole("link", { name: "Skills" }).click();
  await expect(build.getByRole("button", { name: "New skill" })).toBeVisible();
  await expect(build.getByRole("navigation", { name: "Build" }).getByRole("link", { name: "Skills" })).toHaveAttribute("aria-current", "page");
});
