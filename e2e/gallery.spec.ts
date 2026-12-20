import { expect, test } from "./fixtures";

// The public gallery page (docs/index.html, served on localhost:8791, the test build's gallery
// origin) and its handoff to the extension (background/gallery.ts → My apps → install review).

const GALLERY = "http://localhost:8791/index.html";

/** Serve the gallery's extension-ids.json with these ids (the checked-in file names the store item). */
const withIds = (page: import("@playwright/test").Page, ids: { store?: string; unpacked?: string }) =>
  page.route("**/gallery/extension-ids.json", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ store: "", unpacked: "", ...ids }) }));

test("the gallery detects the extension, hands it an app, and My apps reviews and runs it", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();

  // Not detected without an id: install steps and Copy link.
  await withIds(page, {});
  await page.goto(GALLERY);
  await expect(page.locator("#ext-status")).toHaveText("Not detected");
  await expect(page.locator("#unpacked-steps")).toBeVisible();
  await expect(page.locator(".app")).toHaveCount(3);
  await expect(page.locator(".app").first()).toContainText("Summarizer");
  await expect(page.getByRole("button", { name: "Open in extension" })).toHaveCount(0);

  // Connect by pasting the id: kept for the next visit.
  await page.getByText("Already installed from a download?").click();
  await page.getByLabel("Extension ID").fill(extId);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.locator("#ext-status")).toContainText("Installed ✓");
  await page.reload();
  await expect(page.locator("#ext-status")).toContainText("Installed ✓");

  // Open in extension: My apps opens in a new tab with the install review.
  const card = page.locator('.app[data-file="summarizer.workflow.json"]');
  const [apps] = await Promise.all([context.waitForEvent("page"), card.getByRole("button", { name: "Open in extension" }).click()]);
  await expect(card.locator(".note")).toContainText("Opened in the extension");
  await expect(apps).toHaveURL(new RegExp(`chrome-extension://${extId}/ui/apps\\.html$`));
  const review = apps.getByRole("dialog", { name: "Review app" });
  await expect(review).toContainText("Summarizer");
  await expect(review).toContainText("1 block · 2 scripts");
  await review.getByRole("button", { name: "Install & open" }).click();
  await expect(apps.locator(".wf-block-view-title")).toHaveText("Summarizer");
  const ui = apps.locator(".wf-frame-box:not(.wf-frame-hidden)").frameLocator(".wf-block-frame").frameLocator("#app");
  await ui.getByLabel("Text").fill("The quick brown fox jumps over the lazy dog.");
  await ui.getByRole("button", { name: "Summarize" }).click();
  // The echo engine answers with the prompt it got.
  await expect(ui.locator("#out")).toContainText("quick brown fox");
});

test("only the gallery's origin may message the extension, and only about its own files", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const gallery = await context.newPage();
  await gallery.goto(GALLERY);
  const ask = (page: typeof gallery, msg: unknown) =>
    page.evaluate(([id, m]) => new Promise((resolve) => {
      const rt = (globalThis as any).chrome?.runtime;
      if (!rt?.sendMessage) return resolve("no chrome.runtime");
      rt.sendMessage(id, m, (res: unknown) => resolve(res ?? `no answer: ${rt.lastError?.message ?? ""}`));
    }), [extId, msg] as const);

  expect(await ask(gallery, { type: "ping" })).toMatchObject({ ok: true });
  expect(await ask(gallery, { type: "open-workflow", url: "http://localhost:8790/sample.workflow.json" })).toMatchObject({ ok: false });
  expect(await ask(gallery, { type: "open-workflow", url: "http://localhost:8791/index.html" })).toMatchObject({ ok: false });
  expect(await ask(gallery, { type: "install", code: "x" })).toMatchObject({ ok: false });

  // Another site on localhost (another port, so another origin): matched by the manifest pattern, ignored by the worker.
  const other = await context.newPage();
  await other.goto("http://localhost:8790/index.html");
  expect(String(await ask(other, { type: "ping" }))).toContain("no answer");
  const tabs = context.pages().length;
  await ask(other, { type: "open-workflow", url: "http://localhost:8791/gallery/summarizer.workflow.json" });
  expect(context.pages().length).toBe(tabs);
});

test("without a Web Store id the gallery offers only the release download; with one, Add to Chrome", async ({ context }) => {
  const page = await context.newPage();
  await withIds(page, {});
  await page.goto(GALLERY);
  await expect(page.locator("#ext-status")).toHaveText("Not detected");
  await expect(page.getByRole("link", { name: "Add to Chrome" })).toBeHidden();
  await expect(page.locator("#unpacked-steps")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download the latest release" })).toHaveAttribute("href", "https://github.com/gosienna/Project14_ChromeLLMBackend/releases/latest");

  const store = "chhoefopddonlgkjdgcgkdmiofkpjmof";
  await page.unrouteAll();
  await withIds(page, { store });
  await page.reload();
  await expect(page.getByRole("link", { name: "Add to Chrome" })).toHaveAttribute("href", `https://chromewebstore.google.com/detail/${store}`);
  await expect(page.locator("#unpacked-steps")).toBeHidden();
  await expect(page.getByRole("link", { name: "Download the latest release" })).toBeVisible();
});
