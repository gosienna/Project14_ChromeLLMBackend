import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Apps with binary files: an export carries them, an import restores them, and leaving them out says so.

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const appFile = JSON.stringify({
  format: "agent-browser-toolkit/workflow",
  version: 2,
  exportedAt: "2026-12-21T00:00:00.000Z",
  summary: "",
  requires: { backends: [], tools: [], files: [{ scope: "pic", name: "dot.png", mime: "image/png", data: PNG }] },
  workflow: {
    name: "Picture", description: "", schema: 2, view: { x: 0, y: 0, zoom: 1 }, globals: [], edges: [],
    blocks: [{
      id: "pic", title: "Pic", instruction: "", position: { x: 100, y: 80 },
      components: [{ name: "index.html", kind: "html", content: "<img id=i><script>api.files.dataUrl('dot.png').then((u) => { document.getElementById('i').src = u; }, (e) => { document.body.append('No image: ' + e.message); });</script>" }],
    }],
    app: { mainBlock: "pic" },
  },
});
const shownApp = (page: Page) => page.locator(".wf-frame-box:not(.wf-frame-hidden)").frameLocator(".wf-block-frame").frameLocator("#app");
const width = (page: Page) => shownApp(page).locator("#i").evaluate((i) => (i as HTMLImageElement).naturalWidth);

async function add(page: Page, buffer: Buffer) {
  await page.getByLabel("App file", { exact: true }).setInputFiles({ name: "a.workflow.json", mimeType: "application/json", buffer });
  return page.getByRole("dialog", { name: "Review app" });
}

test("an exported app brings its image to another install, or says it was left out", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const apps = `chrome-extension://${extId}/ui/apps.html?panel=1`;
  const page = await context.newPage();
  await page.goto(apps);
  let review = await add(page, Buffer.from(appFile));
  await expect(review).toContainText("1 file (");
  await review.getByRole("button", { name: "Install & open" }).click();
  await expect.poll(() => width(page)).toBe(1);

  // Export with the files, then without.
  const build = await context.newPage();
  await build.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const exportIt = async (include: boolean) => {
    await build.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = build.getByRole("dialog", { name: "Export files" });
    await expect(dialog).toContainText("dot.png");
    if (!include) await dialog.getByLabel(/Include files/).uncheck();
    const [d] = await Promise.all([build.waitForEvent("download"), dialog.getByRole("button", { name: "Export" }).click()]);
    return readFile((await d.path())!);
  };
  const full = await exportIt(true);
  const bare = await exportIt(false);
  expect(JSON.parse(full.toString()).requires.files[0].data).toBe(PNG);
  expect(JSON.parse(bare.toString()).requires.files).toBeUndefined();

  // Added again as a new app, the full export brings its image.
  await page.goto(apps);
  review = await add(page, full);
  await review.getByRole("button", { name: "Install & open" }).click();
  await expect.poll(() => width(page)).toBe(1);

  await page.goto(apps);
  review = await add(page, bare);
  await expect(review.locator(".wf-review-missing")).toContainText("dot.png");
  await review.getByRole("button", { name: "Install & open" }).click();
  await expect(shownApp(page).locator("body")).toContainText("No image");
});

test("Upload to Drive asks about files, and Cancel uploads nothing", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/apps.html?panel=1`);
  await (await add(page, Buffer.from(appFile))).getByRole("button", { name: "Not now" }).click();
  await page.goto(`chrome-extension://${extId}/ui/drive.html`);
  await page.locator(".drive-chip").getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Link my Drive folder" }).click();
  await expect(page.getByText("No .workflow.json files here yet.")).toBeVisible();
  const upload = page.getByRole("button", { name: "Upload", exact: true });
  const dialog = page.getByRole("dialog", { name: "Upload files" });
  await upload.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("No .workflow.json files here yet.")).toBeVisible();
  await upload.click();
  await dialog.getByRole("button", { name: "Upload" }).click();
  await expect(page.getByRole("status")).toContainText('Uploaded "Picture.workflow.json"');
  const content = await page.evaluate(async () => {
    const s = (await chrome.storage.local.get("testDriveFake")).testDriveFake as { files: Record<string, { name: string; content?: string }> };
    return Object.values(s.files).find((f) => f.name === "Picture.workflow.json")!.content!;
  });
  expect(JSON.parse(content).requires.files[0].name).toBe("dot.png");
});
