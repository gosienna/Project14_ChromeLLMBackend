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
      const r = indexedDB.open("local-llm-workflows");
      r.onupgradeneeded = () => {
        // As store.ts makes it (the page may have made it already).
        const have = r.result.objectStoreNames;
        if (!have.contains("workflows")) r.result.createObjectStore("workflows", { keyPath: "id" });
        if (!have.contains("files")) r.result.createObjectStore("files");
        if (!have.contains("workspaces")) r.result.createObjectStore("workspaces", { keyPath: "id" });
        if (!have.contains("folders")) r.result.createObjectStore("folders", { keyPath: "id" });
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
      const r = indexedDB.open("local-llm-workflows");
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

test("api.page.on('pointer') gives the block where the mouse is in the window, throttled", async ({ context, sw }) => {
  const html = `<!doctype html><html><body style="margin:0"><button id="go">.</button><div id="o">-</div><script>
let n = 0;
api.page.on("pointer", (e) => { n++; const o = document.getElementById("o"); o.textContent = JSON.stringify(e); o.dataset.n = String(n); });
api.page.on("pointer", "p", () => {}).catch((e) => { document.body.dataset.err = e.message; });
api.page.surface.fit();
</script></body></html>`;
  await seed(context, sw, [{ id: "wfP", matches: ["http://localhost:*/article.html"], html }]);
  const page = await context.newPage();
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto(ARTICLE);
  const doc = await blockDoc(page);
  await expect(doc.locator("body")).toHaveAttribute("data-err", /pointer takes no selector/);
  // Many moves in a burst: a few events, the last one where the mouse ended up.
  await page.mouse.move(10, 10);
  for (let i = 0; i <= 20; i++) await page.mouse.move(400 + i * 5, 300);
  await expect.poll(async () => JSON.parse((await doc.locator("#o").textContent()) || "null"), { timeout: 5_000 }).toEqual({ x: 500, y: 300, w: 900, h: 600 });
  expect(Number(await doc.locator("#o").getAttribute("data-n"))).toBeLessThan(10);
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

test("frames without a valid token, and untrusted apps, run nothing", async ({ context, sw }) => {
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

test("Start on the canvas starts a page block on the matching tab, or asks to switch it on", async ({ context, sw }) => {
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

  // Not switched on: nothing starts, and the user is asked.
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfS`);
  await canvas.locator(".wf-block").getByRole("button", { name: "Start" }).click();
  await expect(canvas.getByRole("dialog", { name: "Switch on a page block" })).toContainText("This block runs on web pages and is off");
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

test("the app chat asks to switch a page block on; only the user's click in the dialog does it", async ({ context, sw }) => {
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

  // A normal edit prompts directly in chat, even without page_block_activate.
  await say('/tool component_write {"scope":"wfP_b","name":"index.html","kind":"html","content":"<p>Updated</p>"}');
  const update = canvas.getByRole("dialog", { name: "Switch on a page block" });
  await expect(update).toContainText("Active on pages", { timeout: 10_000 });
  await update.getByRole("button", { name: "Not now" }).click();
  expect(await index()).toBe(0);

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

test("✕ on a page block's badge stops it and switches it off, so reloads don't start it again", async ({ context, sw }) => {
  const PLACED = `<!doctype html><html><body style="margin:0;background:#ffe">
<button id="go">Inside the block</button>
<script>api.page.surface.move({ place: { top: "120px", left: "200px", width: "220px", height: "80px" } });</script></body></html>`;
  await seed(context, sw, [{ id: "wfOff", matches: ["http://localhost:*/article.html"], html: PLACED }]);
  const page = await context.newPage();
  await page.setViewportSize({ width: 700, height: 400 });
  await page.goto(ARTICLE);
  await blockDoc(page);
  await page.waitForTimeout(500);
  // The badge sits on the block's top-right corner (closed shadow root: real pointer input only).
  await page.mouse.move(300, 160);
  await page.mouse.move(419, 121);
  await page.mouse.click(419, 121);
  await expect.poll(() => page.frames().some((f) => f.url().includes("ui/page-block.html")), { timeout: 5000 }).toBe(false);

  // Switched off in the workflow, and gone from the index the worker matches pages with.
  await expect.poll(async () => ((await sw.evaluate(() => chrome.storage.local.get("pageBlocks"))) as any).pageBlocks?.length ?? 0, { timeout: 5000 }).toBe(0);
  const extId = new URL(sw.url()).host;
  const ext = context.pages().find((p) => p.url().startsWith(`chrome-extension://${extId}`))!;
  const enabled = await ext.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res) => {
      const r = indexedDB.open("local-llm-workflows");
      r.onsuccess = () => res(r.result);
    });
    const wf = await new Promise<any>((res) => (db.transaction("workflows").objectStore("workflows").get("wfOff").onsuccess = (e) => res((e.target as IDBRequest).result)));
    db.close();
    return wf.blocks[0].page.enabled ?? false;
  });
  expect(enabled).toBe(false);

  // A reload doesn't start it again.
  await page.reload();
  await page.waitForTimeout(2000);
  expect(page.frames().some((f) => f.url().includes("ui/page-block.html"))).toBe(false);
});

test("Stop on the canvas switches a page block off, and Turn off does when it isn't running", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  await seed(context, sw, [
    { id: "wfStop", matches: ["http://localhost:*/article.html"] },
    { id: "wfIdle", matches: ["http://localhost:*/strict.html"], start: "button" },
  ]);
  const index = async () => ((await sw.evaluate(() => chrome.storage.local.get("pageBlocks"))) as any).pageBlocks?.map((e: any) => e.wf).sort() ?? [];
  const page = await context.newPage();
  await page.goto(ARTICLE);
  await blockDoc(page);

  const canvas = await context.newPage();
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfStop`);
  await canvas.locator(".wf-block").getByRole("button", { name: "Stop" }).click();
  await expect.poll(() => page.frames().some((f) => f.url().includes("ui/page-block.html")), { timeout: 5000 }).toBe(false);
  await expect.poll(index, { timeout: 5000 }).toEqual(["wfIdle"]);
  await expect(canvas.locator(".wf-block .wf-url")).toContainText("off");
  await page.reload();
  await page.waitForTimeout(2000);
  expect(page.frames().some((f) => f.url().includes("ui/page-block.html"))).toBe(false);

  // Not running anywhere, but on: Turn off.
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfIdle`);
  await canvas.locator(".wf-block").getByRole("button", { name: "Turn off" }).click();
  await expect.poll(index, { timeout: 5000 }).toEqual([]);
  await expect(canvas.locator(".wf-block").getByRole("button", { name: "Turn off" })).toHaveCount(0);
});

test("api.page reaches into the page's own frames, and only those", async ({ context, sw }) => {
  const html = `<!doctype html><html><body><button id="go">Go</button><script>
document.getElementById("go").onclick = async () => {
  const out = {}, F = "#PORTAL >>> ";
  out.frames = (await api.page.frames()).map((f) => [f.url, f.visible]);
  out.html = await api.page.html(F + "body");
  out.byRef = await api.page.text((await api.page.frames()).find((f) => f.visible).ref + " >>> #rel");
  out.pw = (await api.page.query(F + "#pw", { fields: ["value"] }))[0].value;
  out.other = await api.page.html(F + "#other >>> body").catch((e) => e.message);
  await api.page.fill(F + "#name", "Ada");
  await api.page.fill((await api.page.query(F + "#ok"))[0].ref, true);
  await api.page.fill(F + "#city", "Rome");
  await api.page.css("#rel{color:rgb(1, 2, 3)}", { frame: "#PORTAL" });
  await api.page.insert(F + "#rel", "<button data-x='7'>Pick</button>", { where: "append" });
  await api.page.on("click", F + "[data-x]", (e) => { document.body.dataset.clicked = e.data.x; });
  await api.vars.set("count", out);
  document.body.dataset.done = "1";
};
</script></body></html>`;
  await seed(context, sw, [{ id: "wfF", matches: ["http://localhost:*/portal.html"], html }]);
  const page = await context.newPage();
  await page.goto("http://localhost:8790/portal.html");
  const doc = await blockDoc(page);
  await doc.locator("#go").click();
  await expect(doc.locator("body")).toHaveAttribute("data-done", "1", { timeout: 15_000 });
  const f = page.frameLocator("#PORTAL");
  await expect(f.locator("#name")).toHaveValue("Ada");
  await expect(f.locator("#ok")).toBeChecked();
  await expect(f.locator("#city")).toHaveValue("2");
  await expect(f.locator("#rel")).toHaveCSS("color", "rgb(1, 2, 3)");
  await f.locator("[data-x]").click();
  await expect(doc.locator("body")).toHaveAttribute("data-clicked", "7");
  await expect.poll(() => readVar(context, sw, "wfF", "count")).toBeTruthy();
  const out = await readVar(context, sw, "wfF", "count");
  expect(out.frames).toEqual([["http://localhost:8790/portal-form.html", false], ["http://localhost:8790/portal-form.html", true]]);
  expect(out.html).toContain("Testism");
  expect(out.byRef).toBe("Testism");
  expect(out.pw).toBeNull();
  expect(out.other).toContain("page's own origin");

  // Stopping it cleans the frame too.
  const ext = await context.newPage();
  await ext.goto(`chrome-extension://${new URL(sw.url()).host}/ui/workflows.html`);
  await ext.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: "http://localhost:8790/portal.html" });
    await chrome.tabs.sendMessage(tab.id!, { type: "page-overlay:stop", wf: "wfF", block: "wfF_b" });
  });
  await expect(f.locator("[data-llm-block]")).toHaveCount(0);
});

test("a label the block inserted is typed in on the page, as plain text only", async ({ context, sw }) => {
  const html = `<!doctype html><html><body><button id="go">Go</button><script>
document.getElementById("go").onclick = async () => {
  const seen = []; window.seen = seen;
  await api.page.on("input", "#name, [data-tag]", async (e) => { seen.push([e.value, e.data ?? null]); await api.vars.set("count", seen); });
  await api.page.insert("body", "<span id='x' data-tag='7' contenteditable='plaintext-only'>old</span><b data-tag='8' contenteditable='true'>no</b><input data-tag='9'>", { where: "append" });
  document.body.dataset.done = "1";
};
</script></body></html>`;
  await seed(context, sw, [{ id: "wfT", matches: ["http://localhost:*/article.html"], html }]);
  const page = await context.newPage();
  await page.goto(ARTICLE);
  const doc = await blockDoc(page);
  await doc.locator("#go").click();
  await expect(doc.locator("body")).toHaveAttribute("data-done", "1");
  await expect(page.locator("[data-tag='8']")).not.toHaveAttribute("contenteditable");
  await expect(page.locator("[data-tag='9']")).toHaveCount(0);
  await page.locator("[data-tag='7']").fill("new");
  await expect.poll(async () => (await readVar(context, sw, "wfT", "count"))?.at(-1)).toEqual(["new", { tag: "7" }]);
  // The page's own field: its value, never its data-*.
  await page.locator("#name").evaluate((e) => e.setAttribute("data-secret", "1"));
  await page.locator("#name").fill("Ada");
  await expect.poll(async () => (await readVar(context, sw, "wfT", "count"))?.at(-1)).toEqual(["Ada", null]);
});

test("a page block that is off: Test here runs it without a page, and Turn on asks instead of failing", async ({ context, sw }) => {
  await seed(context, sw, [{ id: "wfOff", matches: ["http://localhost:*/article.html"], enabled: false }]);
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(ARTICLE);
  const canvas = await context.newPage();
  await canvas.goto(`chrome-extension://${extId}/ui/workflow.html?id=wfOff`);
  await canvas.locator(".wf-block .wf-block-title").click();
  await canvas.getByRole("button", { name: "Test here" }).click();
  await expect(canvas.getByRole("button", { name: "Restart block" })).toBeVisible();
  await canvas.getByRole("button", { name: "Show UI" }).click();
  await expect(canvas.locator(".wf-app-run")).toContainText("Live: Translator wfOff");
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await canvas.getByRole("button", { name: "Stop block" }).click();

  const dialog = canvas.getByRole("dialog", { name: "Switch on a page block" });
  await canvas.getByRole("button", { name: "Turn on for pages…" }).click();
  await expect(dialog).toContainText("This block runs on web pages and is off");
  await dialog.getByRole("button", { name: "Not now" }).click();
  await expect(canvas.getByRole("group", { name: "Errors" })).toHaveCount(0);
  await canvas.locator(".wf-block").getByRole("button", { name: "Start", exact: true }).click();
  await dialog.getByRole("button", { name: "Allow and switch on" }).click();
  await blockDoc(page);
});

test("a page block opens and reuses its own tab without moving the page UI", async ({ context, sw }) => {
  const html = `<button id="go">Open</button><script>
    const go = document.querySelector('#go');
    if (api.input?.pageTab) go.textContent = 'In tab';
    else go.onclick = () => api.page.openTab();
  </script>`;
  await seed(context, sw, [{ id: "wfData", matches: ["http://localhost:*/article.html"], html }]);
  const page = await context.newPage();
  await page.goto(ARTICLE);
  const doc = await blockDoc(page);
  const opened = context.waitForEvent("page");
  await doc.locator("#go").click();
  const tab = await opened;
  await expect((await blockDoc(tab)).locator("#go")).toHaveText("In tab");
  await page.bringToFront();
  await doc.locator("#go").click();
  await expect.poll(() => tab.evaluate(() => document.visibilityState)).toBe("visible");
  await expect(doc.locator("#go")).toHaveText("Open");
  expect(context.pages().filter(p => p.url().includes("pageTab=1"))).toHaveLength(1);
});
