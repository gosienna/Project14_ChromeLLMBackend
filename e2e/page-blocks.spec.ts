import type { BrowserContext, Frame, Page, Worker } from "@playwright/test";
import { expect, test } from "./fixtures";

// Page blocks: workflow blocks that run in a frame on the web pages their URL patterns match.
// The echo engine answers api.llm ("Echo #N: <text>"). The test build has host access to localhost.

const ARTICLE = "http://localhost:8790/article.html";
const STRICT = "http://localhost:8790/strict.html";

const TRANSLATE_UI = `<!doctype html><html><body style="margin:0">
<button id="go" data-page-drag style="padding:8px 14px;border-radius:999px">Translate</button>
<script>
document.getElementById("go").onclick = async () => {
  const ps = await api.page.query("p");
  for (const p of ps) {
    const t = await api.llm("translate: " + p.text);
    await api.page.insert(p.ref, '<em class="tr" onclick="alert(1)">' + t + '</em><script>window.pwned = 1<\\/script>');
  }
  await api.vars.set("count", ps.length);
  await api.page.fillForm({ "#name": "Ada" });
  const sel = await api.page.query("#pw", { fields: ["value"] });
  await api.vars.set("pw", sel[0].value);
  document.body.dataset.done = "1";
};
api.page.surface.fit();
</script></body></html>`;

interface Seed {
  id: string;
  untrusted?: boolean;
  matches: string[];
  start?: "auto" | "button";
  html?: string;
  enabled?: boolean;
}

function workflow(s: Seed) {
  const now = Date.now();
  return {
    id: s.id,
    name: `WF ${s.id}`,
    description: "",
    schema: 2,
    createdAt: now,
    updatedAt: now,
    view: { x: 0, y: 0, zoom: 1 },
    globals: [],
    blocks: [
      {
        id: `${s.id}_b`,
        title: `Translator ${s.id}`,
        instruction: "",
        position: { x: 0, y: 0 },
        mode: "live",
        location: "page",
        page: { matches: s.matches, start: s.start ?? "auto", enabled: s.enabled ?? true },
        components: [{ id: "c1", name: "index.html", kind: "html", content: s.html ?? TRANSLATE_UI, updatedAt: now }],
        vars: [{ id: "v1", name: "count", kind: "persistent", value: null, initial: null, description: "", updatedAt: now }],
      },
    ],
    edges: [],
    ...(s.untrusted ? { untrusted: true } : {}),
  };
}

/** Store workflows in the extension's IndexedDB from an extension page, and the index the worker reads. */
async function seed(context: BrowserContext, sw: Worker, seeds: Seed[], index?: unknown[]) {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/workflows.html`);
  await page.evaluate(async (wfs) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("local-llm-workflows", 2);
      r.onupgradeneeded = () => {
        r.result.createObjectStore("workflows", { keyPath: "id" });
        r.result.createObjectStore("files");
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const tx = db.transaction("workflows", "readwrite");
    for (const wf of wfs) tx.objectStore("workflows").put(wf);
    await new Promise((r) => (tx.oncomplete = r));
    db.close();
  }, seeds.map(workflow));
  const entries = index ?? seeds.filter((s) => s.enabled !== false).map((s) => ({ wf: s.id, block: `${s.id}_b`, title: `Translator ${s.id}`, matches: s.matches.length ? s.matches : ["https://*/*", "http://*/*"], start: s.start ?? "auto" }));
  await sw.evaluate(async (idx) => {
    await chrome.storage.local.set({ pageBlocks: idx });
    await (globalThis as any).__test.syncPageBlocks();
  }, entries);
  return page;
}

/** The block's own document: page-block frame → app sandbox → the block's srcdoc frame. */
async function blockDoc(page: Page): Promise<Frame> {
  let doc: Frame | undefined;
  await expect
    .poll(() => {
      const sandbox = page.frames().find((f) => f.url().includes("ui/app-sandbox.html"));
      doc = sandbox?.childFrames()[0];
      return !!doc && doc.url() !== "";
    }, { timeout: 15_000 })
    .toBe(true);
  await expect.poll(() => doc!.locator("#go").count(), { timeout: 10_000 }).toBe(1);
  return doc!;
}

async function readVar(context: BrowserContext, sw: Worker, wfId: string, name: string) {
  const extId = new URL(sw.url()).host;
  const page = context.pages().find((p) => p.url().startsWith(`chrome-extension://${extId}`)) ?? (await context.newPage());
  if (!page.url().startsWith("chrome-extension")) await page.goto(`chrome-extension://${extId}/ui/workflows.html`);
  return page.evaluate(async ({ wfId, name }) => {
    const db = await new Promise<IDBDatabase>((res) => {
      const r = indexedDB.open("local-llm-workflows", 2);
      r.onsuccess = () => res(r.result);
    });
    const wf = await new Promise<any>((res) => (db.transaction("workflows").objectStore("workflows").get(wfId).onsuccess = (e) => res((e.target as IDBRequest).result)));
    db.close();
    return wf.blocks[0].vars?.find((v: any) => v.name === name)?.value ?? null;
  }, { wfId, name });
}

test("a page block starts on its page, reads and changes it through api.page, and cleans up", async ({ context, sw }) => {
  await seed(context, sw, [{ id: "wfA", matches: ["http://localhost:*/article.html"] }]);
  const page = await context.newPage();
  await page.goto(ARTICLE);
  const doc = await blockDoc(page);

  // The page sees neither the frame nor the shadow root.
  expect(await page.evaluate(() => ({ frames: document.querySelectorAll("iframe").length, shadow: document.querySelector("llm-page-blocks")?.shadowRoot ?? null }))).toEqual({ frames: 0, shadow: null });

  await doc.locator("#go").click();
  await expect(doc.locator("body")).toHaveAttribute("data-done", "1", { timeout: 15_000 });
  // Translations under each paragraph, sanitized: no handler, no script.
  await expect(page.locator("[data-llm-block] em.tr")).toHaveCount(2);
  await expect(page.locator("[data-llm-block] em.tr").first()).toContainText("Echo");
  expect(await page.evaluate(() => ({ handler: document.querySelector("em.tr")!.getAttribute("onclick"), scripts: document.querySelectorAll("[data-llm-block] script").length, pwned: (window as any).pwned ?? null }))).toEqual({ handler: null, scripts: 0, pwned: null });
  // fillForm went through the page's own input listener; password values are never read.
  await expect(page.locator("body")).toHaveAttribute("data-typed", "Ada");
  await expect.poll(() => readVar(context, sw, "wfA", "count")).toBe(2);
  expect(await readVar(context, sw, "wfA", "pw")).toBeNull();

  // Stopping it (the Site page's stop) removes what it inserted.
  const extId = new URL(sw.url()).host;
  const ext = await context.newPage();
  await ext.goto(`chrome-extension://${extId}/ui/workflows.html`);
  await ext.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    await chrome.tabs.sendMessage(tab.id!, { type: "page-overlay:stop", wf: "wfA", block: "wfA_b" });
  }, ARTICLE);
  await expect(page.locator("[data-llm-block]")).toHaveCount(0);
  await expect.poll(() => page.frames().some((f) => f.url().includes("page-block.html"))).toBe(false);
});

test("a launcher starts a button page block; strict CSP pages work too", async ({ context, sw }) => {
  await seed(context, sw, [{ id: "wfB", matches: ["http://localhost:*/strict.html"], start: "button" }]);
  const page = await context.newPage();
  await page.goto(STRICT);
  // Nothing runs until the launcher is clicked (it is in a closed shadow root: use the Site page's start message).
  await page.waitForTimeout(800);
  expect(page.frames().some((f) => f.url().includes("page-block.html"))).toBe(false);
  const extId = new URL(sw.url()).host;
  const ext = await context.newPage();
  await ext.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const listed = await ext.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    const r = await chrome.tabs.sendMessage(tab.id!, { type: "page-overlay:list" });
    await chrome.tabs.sendMessage(tab.id!, { type: "page-overlay:start", wf: "wfB", block: "wfB_b" });
    return r;
  }, STRICT);
  expect(listed.blocks).toEqual([{ wf: "wfB", block: "wfB_b", title: "Translator wfB", running: false }]);
  const doc = await blockDoc(page);
  await doc.locator("#go").click();
  await expect(page.locator("[data-llm-block] em.tr")).toHaveCount(1, { timeout: 15_000 });
});

test("frames without a valid token, and untrusted workflows, run nothing", async ({ context, sw }) => {
  // An imported workflow forced into the index still doesn't run: the frame checks it too.
  await seed(context, sw, [{ id: "wfU", untrusted: true, matches: ["http://localhost:*/article.html"] }]);
  const page = await context.newPage();
  await page.goto(ARTICLE);
  await expect.poll(() => page.frames().some((f) => f.url().includes("page-block.html")), { timeout: 10_000 }).toBe(true);
  await page.waitForTimeout(1500);
  expect(page.frames().some((f) => f.url().includes("app-sandbox.html"))).toBe(false);

  // A site framing the block page itself, with a made-up token.
  const extId = new URL(sw.url()).host;
  const other = await context.newPage();
  await other.goto("http://localhost:8790/index.html");
  await other.evaluate((src) => {
    const f = document.createElement("iframe");
    f.src = src;
    document.body.append(f);
  }, `chrome-extension://${extId}/ui/page-block.html#AAAAAAAAAAAAAAAAAAAAAAAA`);
  await other.waitForTimeout(1500);
  expect(other.frames().some((f) => f.url().includes("app-sandbox.html"))).toBe(false);
});

test("the user switches a page block on in its settings; the index follows", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  // Seeded off and without an index entry: nothing runs yet.
  await seed(context, sw, [{ id: "wfC", matches: ["http://localhost:*/article.html"], enabled: false }], []);
  const canvas = await context.newPage();
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfC`);
  await expect(canvas.locator(".wf-block")).toHaveCount(1);
  await expect(canvas.locator(".wf-block")).toContainText("⧉ off");
  await canvas.locator(".wf-block .wf-block-title").click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Components" }).click();
  await expect(canvas.getByLabel("Page URL patterns")).toHaveValue("http://localhost:*/article.html");
  await canvas.getByLabel("Active on pages", { exact: false }).check();
  await expect(canvas.locator(".wf-page-settings")).toContainText("Active");
  await expect.poll(() => sw.evaluate(async () => (((await chrome.storage.local.get("pageBlocks")).pageBlocks as unknown[] | undefined) ?? []).length), { timeout: 10_000 }).toBe(1);
  await sw.evaluate(() => (globalThis as any).__test.syncPageBlocks());
  const page = await context.newPage();
  await page.goto(ARTICLE);
  await blockDoc(page);
  // Switching it off takes it out of the index.
  await canvas.getByLabel("Active on pages", { exact: false }).uncheck();
  await expect.poll(() => sw.evaluate(async () => (((await chrome.storage.local.get("pageBlocks")).pageBlocks as unknown[] | undefined) ?? []).length), { timeout: 10_000 }).toBe(0);
});

test("with the user's setting on, a page block they set up by hand is switched on at once", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const indexSize = () => sw.evaluate(async () => (((await chrome.storage.local.get("pageBlocks")).pageBlocks as unknown[] | undefined) ?? []).length);
  const setSetting = (on: boolean) => sw.evaluate(async (on) => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...(settings ?? {}), autoActivatePageBlocks: on } });
  }, on);
  // Seeded off, for localhost (the test build has access there).
  await seed(context, sw, [{ id: "wfU", matches: ["http://localhost:*/article.html"], enabled: false }], []);
  const canvas = await context.newPage();
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfU`);
  await canvas.locator(".wf-block .wf-block-title").click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Components" }).click();
  const active = canvas.getByLabel("Active on pages", { exact: false });
  const runsIn = canvas.locator(".wf-settings").getByLabel("Runs in");

  // Setting off: making it a page block leaves it off, as before.
  await setSetting(false);
  await runsIn.selectOption("panel");
  await runsIn.selectOption("page");
  await canvas.waitForTimeout(500);
  await expect(active).not.toBeChecked();

  // Setting on: making it a page block switches it on; the index follows and it runs on its page.
  await setSetting(true);
  await runsIn.selectOption("panel");
  await runsIn.selectOption("page");
  await expect(active).toBeChecked({ timeout: 10_000 });
  await expect(canvas.locator("body")).toContainText("switched on, as your Settings say");
  await expect.poll(indexSize, { timeout: 10_000 }).toBe(1);
  await sw.evaluate(() => (globalThis as any).__test.syncPageBlocks());
  const page = await context.newPage();
  await page.goto(ARTICLE);
  await blockDoc(page);

  // New patterns by hand keep it on (access granted); with the setting off they switch it off.
  await canvas.getByLabel("Page URL patterns").fill("http://localhost:*/article.html\nhttp://localhost:*/strict.html");
  await canvas.getByLabel("Page URL patterns").blur();
  await canvas.waitForTimeout(500);
  await expect(active).toBeChecked();
  await setSetting(false);
  await canvas.getByLabel("Page URL patterns").fill("http://localhost:*/strict.html");
  await canvas.getByLabel("Page URL patterns").blur();
  await expect(active).not.toBeChecked({ timeout: 10_000 });
  await expect.poll(indexSize, { timeout: 10_000 }).toBe(0);
});

test("with the setting on, a page block for sites Chrome hasn't granted stays off", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await sw.evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...(settings ?? {}), autoActivatePageBlocks: true } });
  });
  // No patterns: every website, which the test build has no access to.
  await seed(context, sw, [{ id: "wfV", matches: [], enabled: false }], []);
  const canvas = await context.newPage();
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfV`);
  await canvas.locator(".wf-block .wf-block-title").click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Components" }).click();
  const runsIn = canvas.locator(".wf-settings").getByLabel("Runs in");
  await runsIn.selectOption("panel");
  await runsIn.selectOption("page");
  await canvas.waitForTimeout(1000);
  await expect(canvas.getByLabel("Active on pages", { exact: false })).not.toBeChecked();
  await expect(canvas.locator(".wf-page-settings")).toContainText("No access yet to: every website");
});

test("Start on the canvas starts a page block on the matching tab, or says how to switch it on", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await seed(context, sw, [
    { id: "wfR", matches: ["http://localhost:*/strict.html"], start: "button" },
    { id: "wfS", matches: ["http://localhost:*/strict.html"], enabled: false },
  ]);
  const page = await context.newPage();
  await page.goto(STRICT);
  await page.waitForTimeout(500);
  expect(page.frames().some((f) => f.url().includes("page-block.html"))).toBe(false);

  const canvas = await context.newPage();
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfR`);
  await canvas.locator(".wf-block").getByRole("button", { name: "Start" }).click();
  const doc = await blockDoc(page);
  await doc.locator("#go").click();
  await expect(page.locator("[data-llm-block] em.tr")).toHaveCount(1, { timeout: 15_000 });

  // Not switched on: nothing starts, and the message says what to do.
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfS`);
  await canvas.locator(".wf-block").getByRole("button", { name: "Start" }).click();
  await expect(canvas.locator("body")).toContainText('Tick "Active on pages"', { timeout: 10_000 });
  expect(page.frames().filter((f) => f.url().includes("page-block.html"))).toHaveLength(1);
});

test("Run ▾ offers a page block the current web page", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await seed(context, sw, [{ id: "wfM", matches: ["http://localhost:*/article.html"], start: "button" }]);
  const page = await context.newPage();
  await page.goto(ARTICLE);
  const canvas = await context.newPage();
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfM`);
  const node = canvas.locator(".wf-block");
  await node.getByLabel("Run in…").click();
  await expect(node.locator(".wf-run-menu-list button")).toHaveText([/canvas/, /side panel/, /own tab/, "Start on the current web page (default)"]);
  await node.getByRole("button", { name: "Start on the current web page (default)" }).click();
  await blockDoc(page);
});

test("the workflow chat asks to switch a page block on; only the user's click in the dialog does it", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await seed(context, sw, [{ id: "wfP", matches: ["http://localhost:*/article.html"], enabled: false }], []);
  const canvas = await context.newPage();
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfP`);
  await expect(canvas.locator(".wf-block")).toContainText("⧉ off");
  const say = async (text: string) => {
    const message = canvas.getByLabel("Message", { exact: true });
    await message.fill(text);
    await message.press("Enter");
  };
  const index = () => sw.evaluate(async () => (((await chrome.storage.local.get("pageBlocks")).pageBlocks as unknown[] | undefined) ?? []).length);
  const ask = '/tool page_block_activate {"block":"Translator wfP","reason":"Adds a Translate button"}';

  // Not now: it stays off.
  await say(ask);
  const dialog = canvas.getByRole("dialog", { name: "Switch on a page block" });
  await expect(dialog).toContainText("http://localhost:*/article.html");
  await expect(dialog).toContainText("Adds a Translate button");
  await dialog.getByRole("button", { name: "Not now" }).click();
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("The user said no", { timeout: 10_000 });
  expect(await index()).toBe(0);

  // Allow (the test build already has access to localhost, so Chrome doesn't prompt): it's on.
  await canvas.reload();
  await say(ask);
  await canvas.getByRole("dialog", { name: "Switch on a page block" }).getByRole("button", { name: "Allow and switch on" }).click();
  await expect(canvas.locator(".pg-toolcall").last()).toContainText('"activeOnPages":true', { timeout: 10_000 });
  await expect(canvas.locator(".wf-block")).not.toContainText("⧉ off");
  await expect.poll(index, { timeout: 10_000 }).toBe(1);
});

test("a page block without URL patterns is for every website, and needs access to all of them", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await seed(context, sw, [{ id: "wfA", matches: [] }]);
  const canvas = await context.newPage();
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfA`);
  await expect(canvas.locator(".wf-block")).toContainText("⧉ every website");
  await canvas.locator(".wf-block .wf-block-title").click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Components" }).click();
  await expect(canvas.getByLabel("Page URL patterns")).toHaveValue("");
  await expect(canvas.getByLabel("Active on pages", { exact: false })).toBeChecked();
  // The test build has access to localhost only: the settings say what's missing, and the worker
  // registers the overlay only where it has access (so nothing appears on the test page).
  await expect(canvas.locator(".wf-page-settings")).toContainText("No access yet to: every website");
  const page = await context.newPage();
  await page.goto(ARTICLE);
  await page.waitForTimeout(1000);
  expect(page.frames().some((f) => f.url().includes("page-block.html"))).toBe(false);
});

test("Settings → Page blocks shows the switch, and says when access to all websites is missing", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await sw.evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...(settings ?? {}), autoActivatePageBlocks: true } });
  });
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extId}/ui/options.html`);
  const section = options.locator("#page-blocks");
  await expect(section.getByLabel("Switch on page blocks I set up myself")).toBeChecked();
  // The test build has no access to all websites.
  await expect(section).toContainText("Access to all websites was removed in Chrome");
  await section.getByLabel("Switch on page blocks I set up myself").uncheck();
  await expect.poll(() => sw.evaluate(async () => ((await chrome.storage.local.get("settings")).settings as { autoActivatePageBlocks?: boolean } | undefined)?.autoActivatePageBlocks ?? false)).toBe(false);
  await expect(section).not.toContainText("was removed in Chrome");
});
