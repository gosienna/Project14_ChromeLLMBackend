import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Workspace folders against the test build's fake folder (ui/workflow/folder-fs.ts, kept in
// chrome.storage.local under testFolderFake): this spec plays the IDE by editing that folder.

type Files = Record<string, { text?: string; t: number }>;
let t = Date.now();

const appJson = (name: string) => JSON.stringify({ format: "agent-browser-toolkit/app-folder", version: 1, name, edges: [] });

async function seed(page: Page, files: Record<string, string>) {
  await page.evaluate((files) => {
    const now = Date.now();
    const state = { ws: { permission: "granted", files: Object.fromEntries(Object.entries(files).map(([p, text]) => [p, { text, t: now }])) } };
    return chrome.storage.local.set({ testFolderFake: state, testFolderPick: "ws" });
  }, files);
}

async function folder(page: Page): Promise<Files> {
  return page.evaluate(() => chrome.storage.local.get("testFolderFake").then((v) => (v.testFolderFake as any).ws.files));
}

/** Write a file as the IDE would. */
async function put(page: Page, path: string, text: string) {
  await page.evaluate(
    ([path, text, t]) =>
      chrome.storage.local.get("testFolderFake").then((v) => {
        const s = v.testFolderFake as any;
        s.ws.files[path] = { text, t };
        return chrome.storage.local.set({ testFolderFake: s });
      }),
    [path, text, ++t + 1_000_000] as const,
  );
}

const fileText = async (page: Page, path: string) => (await folder(page))[path]?.text;

async function storedApps(page: Page): Promise<any[]> {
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

test("workspace folder: link, run, hot reload from disk, write back, report runs", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  await seed(list, {
    "ticker/app.json": appJson("Ticker"),
    "ticker/blocks/main/block.json": JSON.stringify({ title: "Main", mode: "live", vars: [{ name: "msg", kind: "persistent", io: "output", type: "text" }] }),
    "ticker/blocks/main/main.js": 'await api.out("msg", "v1");\n',
    "ticker/blocks/fail/block.json": JSON.stringify({ title: "Fail" }),
    "ticker/blocks/fail/main.js": 'const x = 1;\nthrow new Error("boom " + x);\n',
  });

  // Link: the extension's own confirmation, then the folder's app shows up, trusted, with its tag.
  await list.getByRole("button", { name: "Link workspace folder…" }).click();
  const dialog = list.getByRole("dialog", { name: "Link a workspace folder" });
  await expect(dialog).toContainText('Run code from the folder "ws"?');
  await dialog.getByRole("button", { name: "Allow & link" }).click();
  const card = list.locator(".wf-card", { hasText: "Ticker" });
  await expect(card).toBeVisible();
  await expect(card.locator(".wf-tag", { hasText: "ws/ticker" })).toBeVisible();
  await expect(card).not.toContainText("scripts not allowed yet");
  await expect.poll(() => fileText(list, "AGENTS.md")).toContain("# Building apps in this folder");
  await expect.poll(async () => JSON.parse((await fileText(list, "ticker/app.json")) ?? "{}").id).toMatch(/^wf_/);

  // Open it and start the live block.
  const [canvas] = await Promise.all([context.waitForEvent("page"), card.getByRole("button", { name: "Open" }).click()]);
  await expect(canvas.locator(".wf-head")).toContainText("ws/ticker");
  const main = canvas.locator(".wf-block", { hasText: "Main" });
  await main.getByRole("button", { name: "Start" }).click();
  const msg = async () => (await storedApps(list)).find((w) => w.name === "Ticker")?.blocks.find((b: any) => b.title === "Main")?.vars?.find((v: any) => v.name === "msg")?.value;
  await expect.poll(msg).toBe("v1");

  // The IDE changes main.js: the running block starts again with the new code.
  await put(list, "ticker/blocks/main/main.js", 'await api.out("msg", "v2");\n');
  await expect.poll(msg, { timeout: 10_000 }).toBe("v2");

  // A failing block: its run, with the error's location as a folder path, lands in .runs/.
  await canvas.locator(".wf-block", { hasText: "Fail" }).getByRole("button", { name: "Run" }).click();
  await expect.poll(async () => JSON.parse((await fileText(list, "ticker/.runs/blocks/fail.json")) ?? "{}").locations?.[0], { timeout: 10_000 }).toBe("blocks/fail/main.js:2:7");

  // An edit in the extension goes to disk.
  await canvas.locator(".wf-name").fill("Ticker 2");
  await canvas.locator(".wf-name").press("Enter");
  await expect.poll(async () => JSON.parse((await fileText(list, "ticker/app.json")) ?? "{}").name).toBe("Ticker 2");

  // Invalid JSON on disk: nothing applied, the reason in .runs/sync.json.
  await put(list, "ticker/blocks/main/block.json", "{ nope");
  await expect.poll(async () => JSON.parse((await fileText(list, "ticker/.runs/sync.json")) ?? "{}").ok).toBe(false);
  await expect(list.locator(".wf-card", { hasText: "Ticker 2" }).locator(".wf-tag", { hasText: "not read" })).toBeVisible();

  // A new app folder from the IDE becomes an app.
  await put(list, "second/app.json", appJson("Second"));
  await put(list, "second/blocks/one/main.js", "return 1;\n");
  await expect(list.locator(".wf-card", { hasText: "Second" })).toBeVisible();

  // Unlink: the apps stay, untagged.
  await list.locator(".wf-workspace").getByRole("button", { name: "Unlink" }).click();
  await expect(list.locator(".wf-card .wf-tag", { hasText: "ws/" })).toHaveCount(0);
  await expect(list.locator(".wf-card", { hasText: "Second" })).toBeVisible();
});

test("workspace folder: linking saves the apps made here into the folder", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
  await canvas.close();
  await seed(list, {});

  await list.getByRole("button", { name: "Link workspace folder…" }).click();
  const dialog = list.getByRole("dialog", { name: "Link a workspace folder" });
  const box = dialog.getByLabel(/Also save my 1 app into this folder \(Untitled app\)/);
  await expect(box).toBeChecked();
  await dialog.getByRole("button", { name: "Allow & link" }).click();
  await expect(list.getByRole("status")).toContainText("saved 1 app into it");
  await expect(list.locator(".wf-card", { hasText: "Untitled app" }).locator(".wf-tag", { hasText: "ws/untitled-app" })).toBeVisible();
  await expect.poll(async () => JSON.parse((await fileText(list, "untitled-app/app.json")) ?? "{}").name).toBe("Untitled app");
  // No starter app: the folder has the user's own.
  expect(Object.keys(await folder(list)).some((p) => p.startsWith("hello-app/"))).toBe(false);
});

test("workspace folder: a real folder handle, edited again and again, stays one app", async ({ context, sw }) => {
  // The browser's origin-private file system gives a real FileSystemDirectoryHandle (the fake folder
  // can't show its rules, such as a File that can't be read once its file changed).
  const extId = new URL(sw.url()).host;
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const write = (path: string, text: string) =>
    list.evaluate(
      async ([path, text]) => {
        let d = await (await navigator.storage.getDirectory()).getDirectoryHandle("real-ws", { create: true });
        const parts = path.split("/");
        const name = parts.pop()!;
        for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
        const w = await (await d.getFileHandle(name, { create: true })).createWritable();
        await w.write(text);
        await w.close();
      },
      [path, text] as const,
    );
  const read = (path: string) =>
    list.evaluate(async (path) => {
      let d = await (await navigator.storage.getDirectory()).getDirectoryHandle("real-ws");
      const parts = path.split("/");
      const name = parts.pop()!;
      for (const p of parts) d = await d.getDirectoryHandle(p);
      return (await (await d.getFileHandle(name)).getFile()).text();
    }, path);
  await write("ticker/app.json", appJson("Ticker"));
  await write("ticker/blocks/main/block.json", JSON.stringify({ title: "Main" }));
  await write("ticker/blocks/main/main.js", "return 0;\n");
  // Linked as the picker would (a real picker can't be driven here).
  await list.evaluate(
    () =>
      new Promise<void>(async (resolve, reject) => {
        const handle = await (await navigator.storage.getDirectory()).getDirectoryHandle("real-ws");
        const r = indexedDB.open("local-llm-workflows");
        r.onsuccess = () => {
          const tx = r.result.transaction("workspaces", "readwrite");
          tx.objectStore("workspaces").put({ id: "ws_real", name: "real-ws", handle, settings: { hotReload: true, runTestsOnChange: false }, createdAt: Date.now() });
          tx.oncomplete = () => (r.result.close(), resolve());
          tx.onerror = () => reject(tx.error);
        };
      }),
  );
  await list.reload();
  await expect(list.locator(".wf-card", { hasText: "Ticker" })).toBeVisible();
  await expect.poll(async () => JSON.parse(await read("ticker/app.json")).id, { timeout: 10_000 }).toMatch(/^wf_/);
  const ticker = async () => (await storedApps(list)).filter((w) => w.name === "Ticker");
  for (let i = 1; i <= 4; i++) {
    await write("ticker/blocks/main/main.js", `return ${i};\n`);
    await expect.poll(async () => (await ticker())[0]?.blocks[0].components.find((c: any) => c.name === "main.js")?.content, { timeout: 10_000 }).toBe(`return ${i};\n`);
  }
  expect(await ticker()).toHaveLength(1);
  expect(JSON.parse(await read("ticker/app.json")).id).toBe((await ticker())[0].id);
});
