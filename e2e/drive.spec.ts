import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// The Drive view against the test build's fake Drive (ui/drive/client.ts FakeDrive, kept in
// chrome.storage.local under testDriveFake): connect, host repos (shared with this user, or not),
// the private folder, upload, pull, conflicts, disconnect.

const HOST = "hostfolder0001";
const DENIED = "deniedfolder01";

const workflowFile = (name: string) =>
  JSON.stringify({
    format: "agent-browser-toolkit/workflow",
    version: 2,
    exportedAt: "2026-12-01T00:00:00.000Z",
    summary: `# ${name}\n\nShared for the team.`,
    requires: { backends: [], tools: [] },
    workflow: { name, description: "", schema: 2, view: { x: 0, y: 0, zoom: 1 }, globals: [], blocks: [], edges: [] },
  });

/** Folders someone else owns: only visible with drive.readonly, and one this user may not open. */
async function seed(page: Page) {
  await page.evaluate(
    ([host, denied, content]) => {
      const t = "2026-12-01T00:00:00.000Z";
      return chrome.storage.local.set({
        testDriveFake: {
          account: { name: "Test User", email: "test@example.com" },
          granted: [],
          counter: 0,
          files: {
            [host]: { id: host, name: "Team flows", mimeType: "application/vnd.google-apps.folder", parents: ["other"], modifiedTime: t, owner: "Host" },
            shared000001: { id: "shared000001", name: "shared.workflow.json", mimeType: "application/json", parents: [host], content, modifiedTime: t, owner: "Host" },
            notes0000001: { id: "notes0000001", name: "notes.txt", mimeType: "text/plain", parents: [host], content: "hi", modifiedTime: t, owner: "Host" },
            [denied]: { id: denied, name: "Private", mimeType: "application/vnd.google-apps.folder", parents: ["other"], modifiedTime: t, owner: "Someone", denied: true },
          },
        },
      });
    },
    [HOST, DENIED, workflowFile("Shared flow")] as const,
  );
}

async function workflowsInStore(page: Page): Promise<Array<{ name: string; description?: string; untrusted?: boolean; drive?: { where: string } }>> {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const r = indexedDB.open("local-llm-workflows");
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const req = r.result.transaction("workflows").objectStore("workflows").getAll();
          req.onsuccess = () => {
            r.result.close();
            resolve(req.result);
          };
        };
      }),
  );
}

test("Drive: connect, import from a host repo, upload and pull the private folder, conflicts, disconnect", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/drive.html`);
  await seed(page);

  // Connect.
  await page.locator(".drive-chip").getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator(".drive-account")).toContainText("Signed in as test@example.com");

  // A folder not shared with this user says so; a shared one lists its workflow files only.
  const link = page.getByLabel("Host repo folder link");
  await link.fill(`https://drive.google.com/drive/folders/${DENIED}`);
  await page.getByRole("button", { name: "Add host repo" }).click();
  await expect(page.getByRole("status")).toContainText("You don't have access");
  await link.fill(`https://drive.google.com/drive/folders/${HOST}?usp=sharing`);
  await page.getByRole("button", { name: "Add host repo" }).click();
  const host = page.locator(".wf-card", { hasText: "Team flows" });
  await expect(host.locator(".drive-entry")).toHaveCount(1);
  await expect(host.locator(".drive-entry")).toContainText("shared");
  await host.getByRole("button", { name: "Summary" }).click();
  await expect(host.locator(".drive-summary")).toContainText("Shared for the team.");

  // Import: a new workflow, untrusted, opened in a tab.
  const [opened] = await Promise.all([context.waitForEvent("page"), host.getByRole("button", { name: "Import" }).click()]);
  await expect(opened).toHaveURL(/\/ui\/workflow\.html\?id=/);
  await opened.close();
  let all = await workflowsInStore(page);
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ name: "Shared flow", untrusted: true, drive: { where: "host" } });

  // The private folder: link it, upload, and the listing knows the local copy is current.
  await page.getByRole("button", { name: "Link my Drive folder" }).click();
  await expect(page.getByText("No .workflow.json files here yet.")).toBeVisible();
  await page.getByLabel("App to upload").selectOption({ label: "Shared flow" });
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await expect(page.getByRole("status")).toContainText('Uploaded "Shared flow.workflow.json"');
  const mine = page.locator("section", { hasText: "My Drive" });
  await expect(mine.locator(".drive-entry")).toContainText("here, up to date");

  // Someone changes it in Drive: Upload asks first; Keep both makes a second file.
  await page.evaluate(() =>
    chrome.storage.local.get("testDriveFake").then((v) => {
      const s = v.testDriveFake as any;
      const f = Object.values<any>(s.files).find((x) => x.name === "Shared flow.workflow.json" && !x.trashed);
      f.content = f.content.replace('"name": "Shared flow"', '"name": "Edited elsewhere"');
      return chrome.storage.local.set({ testDriveFake: s });
    }),
  );
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("changed in Drive since this browser last uploaded or pulled it");
  await page.getByRole("status").getByRole("button", { name: "Keep both" }).click();
  await expect(page.getByRole("status")).toContainText("Uploaded as a new file");
  await expect(mine.locator(".drive-entry")).toHaveCount(2);

  // The edited file pulls in untrusted under its new name.
  await mine.getByRole("button", { name: "Refresh" }).click();
  const edited = mine.locator(".drive-entry").filter({ hasNotText: "here," });
  await expect(edited).toHaveCount(1);
  const [opened2] = await Promise.all([context.waitForEvent("page"), edited.getByRole("button", { name: "Pull" }).click()]);
  await opened2.close();
  all = await workflowsInStore(page);
  expect(all.find((w) => w.name === "Edited elsewhere")).toMatchObject({ untrusted: true, drive: { where: "private" } });

  // Trash asks twice.
  const first = mine.locator(".drive-entry").first();
  await first.getByRole("button", { name: "Move to trash" }).click();
  await first.getByRole("button", { name: "Click again to trash" }).click();
  await expect(page.getByRole("status")).toContainText("Moved");
  await expect(mine.locator(".drive-entry")).toHaveCount(1);

  // Disconnect: the sign-in is gone, Drive keeps the files.
  await page.locator(".drive-chip").getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator(".drive-chip").getByRole("button", { name: "Sign in" })).toBeVisible();
});

test("a refresh of the Drive page in the middle of a click on Add host repo doesn't lose the click", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/drive.html`);
  await seed(page);
  await page.locator(".drive-chip").getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator(".drive-account")).toContainText("Signed in as test@example.com");
  await page.getByLabel("Host repo folder link").fill(`https://drive.google.com/drive/folders/${HOST}`);
  await page.getByRole("button", { name: "Add host repo" }).hover();
  await page.mouse.down();
  // Another page changes the library's state while the button is held: this page renders again.
  await page.evaluate(async () => {
    const s = (await chrome.storage.local.get("driveLibrary")).driveLibrary as object;
    await chrome.storage.local.set({ driveLibrary: { ...s, touched: 1 } });
  });
  await page.waitForTimeout(500);
  await page.mouse.up();
  await expect(page.locator(".wf-card", { hasText: "Team flows" }).locator(".drive-entry")).toHaveCount(1);
});

test("Drive is a tab of Build in the side panel; the list uploads to Drive", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.setViewportSize({ width: 420, height: 900 });
  await page.goto(`chrome-extension://${extId}/ui/sidepanel.html`);
  const nav = page.locator(".sp-nav");
  // No Drive button of its own in the panel's nav.
  await expect(nav.getByRole("button", { name: "Drive" })).toHaveCount(0);
  await nav.getByRole("button", { name: "Build" }).click();
  const wf = page.frameLocator('iframe[title="Build"]');
  await wf.getByRole("button", { name: "New app" }).click();
  await expect(wf.locator(".wf-head")).toBeVisible();
  // Back to the list (the new workflow opened in the panel's frame).
  await page.goto(`chrome-extension://${extId}/ui/sidepanel.html`);
  await nav.getByRole("button", { name: "Build" }).click();

  // Not connected: Upload to Drive points to the Drive tab, in the same frame.
  await wf.getByRole("button", { name: "Upload to Drive" }).click();
  await wf.getByRole("status").getByRole("link", { name: "Open Drive" }).click();
  const tabs = wf.getByRole("navigation", { name: "Build" });
  await expect(tabs.getByRole("link", { name: "Drive" })).toHaveAttribute("aria-current", "page");
  await wf.locator(".drive-chip").getByRole("button", { name: "Sign in" }).click();
  await wf.getByRole("button", { name: "Link my Drive folder" }).click();
  await expect(wf.getByText("No .workflow.json files here yet.")).toBeVisible();

  // Back to the list through the Apps tab.
  await tabs.getByRole("link", { name: "Apps" }).click();
  await wf.getByRole("button", { name: "Upload to Drive" }).click();
  await expect(wf.getByRole("status")).toContainText("Uploaded");
  await expect(wf.locator(".wf-card")).toContainText("in your Drive");
  // A second upload of the unchanged workflow updates the same file.
  await wf.getByRole("button", { name: "Upload to Drive" }).click();
  await expect(wf.getByRole("status")).toContainText("Updated");
});

/** Change a fake Drive file's JSON text (as someone editing it in Drive would). */
async function editRemote(page: Page, id: string, from: string, to: string) {
  await page.evaluate(
    ([id, from, to]) =>
      chrome.storage.local.get("testDriveFake").then((v) => {
        const s = v.testDriveFake as any;
        s.files[id].content = s.files[id].content.replace(from, to);
        return chrome.storage.local.set({ testDriveFake: s });
      }),
    [id, from, to] as const,
  );
}

/** Change a stored workflow here, as editing it on its canvas would. */
async function editLocal(page: Page, name: string, description: string) {
  await page.evaluate(
    ([name, description]) =>
      new Promise<void>((resolve, reject) => {
        const r = indexedDB.open("local-llm-workflows");
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const tx = r.result.transaction("workflows", "readwrite");
          const store = tx.objectStore("workflows");
          const all = store.getAll();
          all.onsuccess = () => {
            const wf = all.result.find((w: any) => w.name === name);
            store.put({ ...wf, description });
          };
          tx.oncomplete = () => {
            r.result.close();
            resolve();
          };
        };
      }),
    [name, description] as const,
  );
}

test("the Build list tags where each app comes from and refreshes pulled ones, asking when both sides changed", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/drive.html`);
  await seed(page);
  await page.locator(".drive-chip").getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel("Host repo folder link").fill(HOST);
  await page.getByRole("button", { name: "Add host repo" }).click();
  const [opened] = await Promise.all([context.waitForEvent("page"), page.locator(".wf-card", { hasText: "Team flows" }).getByRole("button", { name: "Import" }).click()]);
  await opened.close();

  // One made here, one pulled from the host repo.
  await page.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const [mineTab] = await Promise.all([context.waitForEvent("page"), page.getByRole("button", { name: "New app" }).click()]);
  await mineTab.close();
  const shared = page.locator(".wf-card", { hasText: "Shared flow" });
  const mine = page.locator(".wf-card", { hasText: "Untitled app" });
  await expect(shared.locator(".wf-tag")).toHaveText("From Team flows · by Host");
  await expect(mine.locator(".wf-tag")).toHaveText("Mine");
  await expect(mine.getByRole("button", { name: "Refresh" })).toHaveCount(0);
  await expect(shared.getByRole("button", { name: "Upload to Drive" })).toHaveCount(0);

  // Nothing new in Drive.
  await shared.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("status")).toContainText("is up to date with Drive");

  // Changed in Drive, not here: the local copy takes it, and is untrusted again.
  await editRemote(page, "shared000001", '"description":""', '"description":"v2"');
  await shared.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("status")).toContainText('Updated "Shared flow" from Drive');
  let all = await workflowsInStore(page);
  expect(all.find((w) => w.name === "Shared flow")).toMatchObject({ description: "v2", untrusted: true });

  // Changed on both sides: it asks; Keep both keeps the edits under a new name, unlinked.
  await editLocal(page, "Shared flow", "my local notes");
  await editRemote(page, "shared000001", '"description":"v2"', '"description":"v3"');
  await page.reload();
  await shared.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("status")).toContainText('You edited "Shared flow" here, and its Drive file changed too');
  await page.getByRole("status").getByRole("button", { name: "Keep both" }).click();
  await expect(page.getByRole("status")).toContainText('Kept your edits as "Shared flow (my edits)"');
  const edits = page.locator(".wf-card", { hasText: "Shared flow (my edits)" });
  await expect(edits.locator(".wf-tag")).toHaveText("Mine");
  all = await workflowsInStore(page);
  expect(all.find((w) => w.name === "Shared flow (my edits)")).toMatchObject({ description: "my local notes" });
  expect(all.find((w) => w.name === "Shared flow")).toMatchObject({ description: "v3", untrusted: true, drive: { where: "host" } });

  // Both changed again: Replace my edits takes the Drive version into the same workflow.
  await editLocal(page, "Shared flow", "more local notes");
  await editRemote(page, "shared000001", '"description":"v3"', '"description":"v4"');
  await page.reload();
  await page.locator(".wf-card", { hasText: "Shared flow" }).filter({ hasNotText: "my edits" }).getByRole("button", { name: "Refresh" }).click();
  await page.getByRole("status").getByRole("button", { name: "Replace my edits" }).click();
  await expect(page.getByRole("status")).toContainText('Updated "Shared flow" from Drive');
  all = await workflowsInStore(page);
  expect(all.filter((w) => w.name.startsWith("Shared flow"))).toHaveLength(2);
  expect(all.find((w) => w.name === "Shared flow")).toMatchObject({ description: "v4" });
});

test("the Add-an-app box takes a Drive file link (review, then opened) and a folder link (host repo)", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/workflows.html`);
  await seed(page);
  const link = page.getByLabel("App link");

  await link.fill("https://drive.google.com/file/d/shared000001/view?usp=sharing");
  await link.press("Enter");
  const review = page.getByRole("dialog", { name: "Review app" });
  await expect(review).toContainText("Shared flow");
  const [wf] = await Promise.all([context.waitForEvent("page"), review.getByRole("button", { name: "Look at the code first" }).click()]);
  await expect(wf).toHaveURL(/ui\/workflow\.html\?id=/);
  await expect(page.locator(".wf-add-status")).toContainText('Added "Shared flow" from Google Drive');
  const [stored] = await workflowsInStore(page);
  expect(stored).toMatchObject({ name: "Shared flow", untrusted: true, drive: { where: "host" } });

  // A folder link becomes a host repo in the Drive library.
  await link.fill(`https://drive.google.com/drive/folders/${HOST}`);
  await link.press("Enter");
  await expect(page.locator(".wf-add-status")).toContainText('Added "Team flows" to your Drive library');
  await expect(page.getByRole("button", { name: "Open Drive library" })).toBeVisible();
});
