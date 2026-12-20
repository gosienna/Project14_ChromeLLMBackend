import type { Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { PAGE, expect, test } from "./fixtures";

// The echo engine calls a tool when the message is "/tool <name> <json>" and the tool was offered.

async function openPlayground(context: import("@playwright/test").BrowserContext, extId: string) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  return page;
}

async function say(page: Page, text: string) {
  const message = page.getByLabel("Message", { exact: true });
  await message.fill(text);
  await message.press("Enter");
}

/** Enable registry tools by writing IndexedDB directly (the UI would ask Chrome for permissions). */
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

test("each reply's Raw view shows the request sent and the response", async ({ context, sw }) => {
  const page = await openPlayground(context, new URL(sw.url()).host);
  await say(page, "hello raw");
  const reply = page.locator(".pg-assistant").nth(0);
  await expect(reply.locator(":scope > .pg-text")).toHaveText("Echo #1: hello raw");
  await reply.getByRole("button", { name: "Raw" }).click();
  const raw = reply.locator(".pg-raw");
  await expect(raw).toContainText("Sent to dummy");
  await expect(raw.locator(".pg-raw-section").first()).toContainText('"hello raw"');
  await expect(raw.locator(".pg-raw-section").last()).toContainText("Echo #1: hello raw");
});

test("an edited request replaces the conversation for the next Send", async ({ context, sw }) => {
  const page = await openPlayground(context, new URL(sw.url()).host);
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Show raw" }).click();
  await page.getByRole("button", { name: "Edit JSON" }).click();
  const editor = page.getByLabel("Request JSON");
  await editor.fill(JSON.stringify({ messages: [{ role: "user", content: "a bad one" }, { role: "assistant", content: "x" }] }));
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator(".pg-pending-raw")).toContainText("last message must be the user turn");
  await editor.fill(JSON.stringify({ messages: [{ role: "system", content: "Be terse." }, { role: "user", content: "first" }, { role: "assistant", content: "ok" }, { role: "user", content: "edited turn" }] }));
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator(".pg-pending-raw")).toContainText("Custom request");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.locator(".pg-notice")).toContainText("edited request");
  // Two user turns in the edited history: the echo engine counts them.
  await expect(page.locator(".pg-assistant .pg-text").last()).toHaveText("Echo #2: edited turn");
  await expect(page.getByLabel("System prompt")).toHaveValue("Be terse.");
});

test("a custom tool from the Tools panel runs in the sandbox, after asking", async ({ context, sw }) => {
  const page = await openPlayground(context, new URL(sw.url()).host);
  await page.locator(".pg-advanced > summary").click();
  await page.locator(".pg-tools-box > summary").click();
  await page.getByRole("button", { name: "Add tool" }).click();
  await page.getByLabel("Tool name").fill("add");
  await page.getByLabel("Description").fill("Add a and b");
  await page.getByLabel("Code").fill("return { sum: args.a + args.b };");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.locator(".pg-tools")).toContainText("Saved add");

  await say(page, '/tool add {"a":2,"b":3}');
  const card = page.locator(".pg-toolcall").last();
  await expect(card).toContainText("Run add?");
  await card.getByRole("button", { name: "Run" }).click();
  await expect(page.locator(".pg-assistant > .pg-text").last()).toHaveText('Tool add said: {"sum":5}');

  await say(page, '/tool add {"a":1,"b":1}');
  await page.locator(".pg-toolcall").last().getByRole("button", { name: "Deny" }).click();
  await expect(page.locator(".pg-assistant > .pg-text").last()).toHaveText("Tool add said: Error: The user declined to run this tool");
});

test("registry tools let the model read the tool list", async ({ context, sw }) => {
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["list_tools"]);
  await say(page, '/tool list_tools {"group":"registry"}');
  await expect(page.locator(".pg-assistant > .pg-text").last()).toContainText('"name":"create_tool"');
});

test("browser tools read the most recently used web page", async ({ context, sw }) => {
  const site = await context.newPage();
  await site.goto(PAGE);
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["read_page", "list_tabs"]);
  await say(page, "/tool read_page {}");
  await expect(page.locator(".pg-assistant > .pg-text").last()).toHaveText("Tool read_page said: test page");
  await say(page, "/tool list_tabs {}");
  await expect(page.locator(".pg-assistant > .pg-text").last()).toContainText("e2e page");
});

test("press_key types, submits with Enter and delivers arrow keys to the page", async ({ context, sw }) => {
  const site = await context.newPage();
  await site.goto(PAGE);
  await site.evaluate(() => {
    document.body.innerHTML = `<form id="f"><input id="q" name="q"></form><ul id="log"></ul>`;
    const log = (t: string) => document.getElementById("log")!.insertAdjacentHTML("beforeend", `<li>${t}</li>`);
    document.getElementById("f")!.addEventListener("submit", (e) => (e.preventDefault(), log(`submit ${(document.getElementById("q") as HTMLInputElement).value}`)));
    document.addEventListener("keydown", (e) => e.key.startsWith("Arrow") && log(`key ${e.key}`));
  });
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["press_key"]);
  await say(page, '/tool press_key {"target":"#q","keys":["h","i","Enter"]}');
  await expect(site.locator("#log")).toContainText("submit hi");
  await expect(site.locator("#q")).toHaveValue("hi");
  await say(page, '/tool press_key {"key":"up","repeat":2}');
  await expect(site.locator("#log li")).toHaveText(["submit hi", "key ArrowUp", "key ArrowUp"]);
  await expect(page.locator(".pg-assistant > .pg-text").last()).toContainText("ArrowUp");
});

const QUILL = { 1: fileURLToPath(import.meta.resolve("quill1/dist/quill.js")), 2: fileURLToPath(import.meta.resolve("quill/dist/quill.js")) };

/** A web page with a Quill editor (version 1 like gemini.google.com's prompt box, or 2) holding "Hello". */
async function quillPage(context: import("@playwright/test").BrowserContext, version: 1 | 2) {
  const site = await context.newPage();
  await site.goto(PAGE);
  await site.evaluate(() => (document.body.innerHTML = `<div id="ed"><p>Hello</p></div>`));
  await site.addScriptTag({ path: QUILL[version] });
  await site.evaluate(() => {
    const w = window as any;
    w.q = new w.Quill("#ed");
    w.pastes = 0;
    document.addEventListener("paste", () => w.pastes++, true);
  });
  return { site, text: () => site.evaluate(() => (window as any).q.getText() as string), ops: () => site.evaluate(() => (window as any).q.getContents().ops as any[]) };
}

const lastReply = (page: Page) => page.locator(".pg-assistant > .pg-text").last();

/** Call type_text through the echo engine and wait for the finished reply, so the next message isn't sent mid-turn. */
async function typeText(page: Page, args: Record<string, unknown>) {
  const replies = page.locator(".pg-assistant > .pg-text:not(.pg-live)");
  const before = await replies.count();
  await say(page, `/tool type_text ${JSON.stringify(args)}`);
  await expect(replies).toHaveCount(before + 1);
  return (await replies.last().innerText()).replace(/^Tool type_text said: /, "");
}

test("type_text writes into a Quill 1 editor (as on Gemini) as typed text", async ({ context, sw }) => {
  const { site, text } = await quillPage(context, 1);
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["type_text"]);
  expect(JSON.parse(await typeText(page, { target: ".ql-container", text: "line 1\nline 2" }))).toMatchObject({ ok: true, editor: "quill", mode: "text", text: "line 1\nline 2" });
  await expect.poll(text).toBe("line 1\nline 2\n");
  await typeText(page, { target: ".ql-editor", text: " END", at: "end" });
  await expect.poll(text).toBe("line 1\nline 2 END\n");
  await typeText(page, { target: ".ql-editor", text: "START ", at: "start" });
  await expect.poll(text).toBe("START line 1\nline 2 END\n");
  // HTML: no script-made paste reaches Quill 1 (it would drop the selection); the text goes in.
  await typeText(page, { target: ".ql-editor", html: "<p>more <b>bold</b></p>", at: "end" });
  await expect.poll(text).toContain("more bold");
  expect(await text()).toContain("START line 1");
  expect(await site.evaluate(() => (window as any).pastes)).toBe(0);
});

test("type_text pastes HTML into a Quill 2 editor, which keeps its formatting", async ({ context, sw }) => {
  const { ops } = await quillPage(context, 2);
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["type_text"]);
  await typeText(page, { target: "#ed", html: "<h1>Title</h1><p>Some <strong>bold</strong></p><ul><li>one</li></ul>", at: "end" });
  await expect(lastReply(page)).toContainText('"mode":"html"');
  await expect.poll(async () => JSON.stringify(await ops())).toContain('"header":1');
  const delta = JSON.stringify(await ops());
  expect(delta).toContain('"bold":true');
  expect(delta).toContain('"list":"bullet"');
  expect(delta.indexOf("Hello")).toBeLessThan(delta.indexOf("Title"));
});

test("type_text appends to inputs and plain editable elements, and refuses other elements", async ({ context, sw }) => {
  const site = await context.newPage();
  await site.goto(PAGE);
  await site.evaluate(() => {
    document.body.innerHTML = `<input id="i" value="abc"><div id="ce" contenteditable="true">one</div><p id="p">text</p>`;
    (window as any).inputs = 0;
    document.getElementById("ce")!.addEventListener("input", () => (window as any).inputs++);
  });
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["type_text"]);
  await typeText(page, { selector: "#i", text: "xyz" });
  await expect(site.locator("#i")).toHaveValue("xyz");
  await typeText(page, { target: "#i", text: "!", at: "end" });
  await expect(site.locator("#i")).toHaveValue("xyz!");
  await typeText(page, { target: "#ce", text: " two", at: "end" });
  await expect(site.locator("#ce")).toHaveText("one two");
  expect(await site.evaluate(() => (window as any).inputs)).toBeGreaterThan(0);
  await typeText(page, { target: "#p", text: "x" });
  await expect(lastReply(page)).toContainText("is not a text field or editor");
  await expect(site.locator("#p")).toHaveText("text");
});

test("web_search results with images show a thumbnail grid", async ({ context, sw }) => {
  const results = [{ title: "Pixel", url: "http://localhost:8790/index.html", snippet: "A pixel", score: null }];
  const images = [
    { url: "http://localhost:8790/pixel.png", description: "One pixel", sourceUrl: "http://localhost:8790/index.html" },
    { url: "http://localhost:8790/pixel.png?2", description: "Another" },
  ];
  await sw.evaluate(([r, i]) => (globalThis as any).__test.setSearchStub(r, i), [results, images] as const);
  const page = await openPlayground(context, new URL(sw.url()).host);
  await enableTools(page, ["web_search"]);
  await say(page, '/tool web_search {"query":"pixel","include_images":true}');
  const card = page.locator(".pg-toolcall").last();
  await expect(card.locator(".pg-tool-images img")).toHaveCount(2);
  await expect(card.locator(".pg-tool-images img").first()).toHaveAttribute("src", /^blob:/);
  await expect(card.locator(".pg-tool-images a").first()).toHaveAttribute("href", "http://localhost:8790/index.html");
  await expect(page.locator(".pg-assistant > .pg-text").last()).toContainText("pixel.png");
});
