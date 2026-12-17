import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORIGIN, PAGE, expect, test } from "./fixtures";

// get_page_image's three methods on a page with a same-origin image, a cross-origin one (the
// fixture server on 127.0.0.1 sends no CORS headers), a canvas and a CSS background.
// The echo engine calls a tool for "/tool <name> <json>" and answers with the tool's result text.

const CROSS = "http://127.0.0.1:8790/pixel.png";

async function openPlayground(context: BrowserContext, extId: string) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  return page;
}

async function enableTools(page: Page, names: string[]) {
  await page.evaluate(async (names) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("local-llm-tools", 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const tx = db.transaction("tools", "readwrite");
    const store = tx.objectStore("tools");
    for (const name of names) {
      const rec = await new Promise<any>((res) => (store.get(name).onsuccess = (e) => res((e.target as IDBRequest).result)));
      store.put({ ...rec, enabled: true, confirm: false });
    }
    await new Promise((res) => (tx.oncomplete = res));
    db.close();
  }, names);
}

async function sitePage(context: BrowserContext) {
  const site = await context.newPage();
  await site.goto(PAGE);
  await site.evaluate(async (cross) => {
    document.body.innerHTML = `
      <img id="same" src="/pixel.png" alt="same pixel" style="width:40px;height:40px">
      <img id="cross" src="${cross}" alt="cross pixel" style="width:40px;height:40px">
      <canvas id="cv" width="30" height="20" style="width:30px;height:20px"></canvas>
      <div id="bg" style="width:50px;height:50px;background-image:url('${cross}')"></div>`;
    const ctx = (document.getElementById("cv") as HTMLCanvasElement).getContext("2d")!;
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 30, 20);
    await Promise.all([...document.images].map((i) => i.decode()));
  }, CROSS);
  return site;
}

/** Send a tool call and return the echo engine's answer, which repeats the tool's result. */
async function tool(page: Page, name: string, args: object): Promise<string> {
  const before = await page.locator(".pg-assistant").count();
  const message = page.getByLabel("Message", { exact: true });
  await message.fill(`/tool ${name} ${JSON.stringify(args)}`);
  await message.press("Enter");
  const text = page.locator(".pg-assistant").nth(before).locator(":scope > .pg-text").last();
  // Wait for the whole answer: it streams in word by word.
  await expect.poll(async () => {
    try {
      result((await text.textContent()) ?? "");
      return true;
    } catch {
      return false;
    }
  }).toBe(true);
  return (await text.textContent()) ?? "";
}

const result = (answer: string) => JSON.parse(answer.replace(/^Tool \S+ said: /, "").replace(/ \[image\/[a-z]+\]$/, ""));

test("list_page_images numbers the page's images and suggests a method for each", async ({ context, sw }) => {
  await sitePage(context);
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["list_page_images"]);
  const r = result(await tool(page, "list_page_images", {}));
  const by = Object.fromEntries(r.images.map((i: any) => [i.alt || i.kind, i]));
  expect(by["same pixel"]).toMatchObject({ kind: "img", sameOrigin: true, suggested: "dom" });
  expect(by["cross pixel"]).toMatchObject({ kind: "img", sameOrigin: false, suggested: "fetch" });
  expect(by.canvas).toMatchObject({ kind: "canvas", suggested: "dom", naturalWidth: 30 });
  expect(by.background).toMatchObject({ kind: "background", src: CROSS, suggested: "fetch" });
});

test("get_page_image: dom, fetch, screenshot and auto, with the image sent to the model", async ({ context, sw }) => {
  await sitePage(context);
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["get_page_image"]);

  // dom reads a same-origin image and a canvas; the image goes with the result, not in the text.
  let answer = await tool(page, "get_page_image", { selector: "#same", method: "dom" });
  expect(answer).toMatch(/\[image\/png\]$/);
  expect(answer).not.toContain("base64,");
  expect(result(answer)).toMatchObject({ ok: true, method: "dom", kind: "img", width: 1, height: 1, image: "[image 1 (image/png) attached to this tool result]" });
  await expect(page.locator(".pg-toolcall").last().locator("img.pg-tool-img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  expect(result(await tool(page, "get_page_image", { selector: "#cv", method: "dom" }))).toMatchObject({ ok: true, width: 30, height: 20 });

  // A cross-origin image without CORS taints the canvas; fetch gets it.
  const tainted = result(await tool(page, "get_page_image", { selector: "#cross", method: "dom" }));
  expect(tainted).toMatchObject({ ok: false, hint: expect.stringContaining("fetch") });
  expect(tainted.tried[0].error).toContain("SecurityError");
  expect(result(await tool(page, "get_page_image", { selector: "#cross", method: "fetch" }))).toMatchObject({ ok: true, method: "fetch", src: CROSS });
  expect(result(await tool(page, "get_page_image", { selector: "#bg", method: "fetch" }))).toMatchObject({ ok: true, kind: "background" });

  // auto starts with fetch for a cross-origin image.
  expect(result(await tool(page, "get_page_image", { selector: "#cross" }))).toMatchObject({ ok: true, method: "fetch" });

  // screenshot needs <all_urls>, which the test build doesn't hold (see the test below).
  const denied = result(await tool(page, "get_page_image", { selector: "#same", method: "screenshot" }));
  expect(denied.tried[0].error).toContain("<all_urls>");

  // A url with no element: fetch only.
  expect(result(await tool(page, "get_page_image", { url: `${ORIGIN}/pixel.png` }))).toMatchObject({ ok: true, kind: "url", method: "fetch" });
});

test("a custom tool's script gets the image as a data URL through api.callTool", async ({ context, sw }) => {
  await sitePage(context);
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["get_page_image"]);
  await page.locator(".pg-tools-box > summary").click();
  await page.getByRole("button", { name: "Add tool" }).click();
  await page.getByLabel("Tool name").fill("peek");
  await page.getByLabel("Description").fill("Peek at an image");
  await page.getByLabel("Code").fill('const r = JSON.parse(await api.callTool("get_page_image", { selector: "#same", method: "dom" })); return { head: r.image.slice(0, 22), long: r.image.length > 40 };');
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.locator(".pg-tools")).toContainText("Saved peek");
  await enableTools(page, ["peek"]);
  expect(result(await tool(page, "peek", {}))).toEqual({ head: "data:image/png;base64,", long: true });
});

// captureVisibleTab needs <all_urls> (or activeTab), which an optional permission can't get without
// a user's click; a copy of the test build holds it as a required host permission instead.
test("get_page_image screenshot crops the visible tab to the element and brings the chat back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llm-ext-"));
  const ext = join(dir, "ext");
  cpSync(join(import.meta.dirname, "..", "dist-test"), ext, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(ext, "manifest.json"), "utf8"));
  manifest.host_permissions = [...manifest.host_permissions, "<all_urls>"];
  writeFileSync(join(ext, "manifest.json"), JSON.stringify(manifest));
  const preinstalled = "/opt/pw-browsers/chromium-1194/chrome-linux/chrome";
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    executablePath: process.env.PW_CHROMIUM || (existsSync(preinstalled) ? preinstalled : undefined),
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    let [sw] = context.serviceWorkers();
    sw ??= await context.waitForEvent("serviceworker");
    await expect.poll(() => sw.evaluate(() => typeof (globalThis as any).__test), { timeout: 10_000 }).toBe("object");
    await sw.evaluate(() => chrome.storage.local.set({ settings: { local: { modelId: "echo-test", enginePin: {} } } }));
    await sitePage(context);
    const page = await openPlayground(context, new URL(sw.url()).host);
    await enableTools(page, ["get_page_image"]);

    const shot = result(await tool(page, "get_page_image", { selector: "#same", method: "screenshot" }));
    expect(shot, JSON.stringify(shot)).toMatchObject({ ok: true, method: "screenshot", note: expect.stringContaining("screen") });
    // 40 CSS px at the device scale (1 or 2).
    expect([40, 80]).toContain(shot.width);
    expect(shot.height).toBe(shot.width);
    // The canvas, captured from the screen, and the whole visible page with no target.
    expect(result(await tool(page, "get_page_image", { selector: "#cv", method: "screenshot" }))).toMatchObject({ ok: true });
    expect(result(await tool(page, "get_page_image", { method: "screenshot" }))).toMatchObject({ ok: true, kind: "viewport" });
    // The chat's tab is in front again after the capture.
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("visible");
  } finally {
    await context.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
