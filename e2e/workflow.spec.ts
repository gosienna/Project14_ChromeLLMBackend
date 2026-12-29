import { readFile } from "node:fs/promises";
import type { BrowserContext, Page } from "@playwright/test";
import { expect, PAGE, test } from "./fixtures";

// Workflow mode with the echo engine ("Echo #N: <text>"; "/tool <name> <json>" calls a tool).

async function newWorkflow(context: BrowserContext, extId: string): Promise<{ list: Page; canvas: Page }> {
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  await expect(list.locator("h1")).toHaveText("Build");
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await expect(canvas.locator(".wf-canvas")).toBeVisible();
  await expect(canvas.locator(".wf-global")).toContainText("Global");
  return { list, canvas };
}

/** The block UI on show (the App tab, or under its node on the canvas): its sandbox frame, then the document inside it. */
const shownApp = (page: Page, title?: string) =>
  (title ? page.locator(`.wf-frame-box:not(.wf-frame-hidden)[data-title="${title}"]`) : page.locator(".wf-frame-box:not(.wf-frame-hidden)")).frameLocator(".wf-block-frame").frameLocator("#app");

/** Import a workflow file on the list page: the install review opens, and Look at the code first opens it untrusted. */
async function importOnList(context: BrowserContext, list: Page, files: Parameters<Page["setInputFiles"]>[1]): Promise<Page> {
  await list.locator('input[type="file"]').setInputFiles(files);
  const review = list.getByRole("dialog", { name: "Review app" });
  const [page] = await Promise.all([context.waitForEvent("page"), review.getByRole("button", { name: "Look at the code first" }).click()]);
  return page;
}

async function say(page: Page, text: string) {
  const message = page.getByLabel("Message", { exact: true });
  await message.fill(text);
  await message.press("Enter");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
}

async function tab(page: Page, name: string) {
  // Runs, logs and tests are in the Chat tab, under Log.
  if (name === "Run") {
    await tab(page, "Chat");
    const log = page.locator(".wf-run-toggle");
    if ((await log.getAttribute("aria-expanded")) === "false") await log.click();
    return;
  }
  await page.locator(".wf-tabs").getByRole("tab", { name }).click();
}

async function addComponent(page: Page, name: string, kind: string, content: string) {
  await tab(page, "Components");
  await page.getByRole("button", { name: "Add component" }).click();
  await page.getByLabel("Component name").fill(name);
  await page.getByLabel("Kind").selectOption(kind);
  await page.getByLabel("Content", { exact: true }).fill(content);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".wf-comp-list").first()).toContainText(name);
}

/** Enable registry tools without the permission prompt (as playground-tools.spec does). */
async function enableTools(page: Page, names: string[], confirm = false) {
  await page.evaluate(async ({ names, confirm }) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("local-llm-tools", 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const tx = db.transaction("tools", "readwrite");
    const store = tx.objectStore("tools");
    for (const name of names) {
      const rec = await new Promise<any>((res) => (store.get(name).onsuccess = (e) => res((e.target as IDBRequest).result)));
      store.put({ ...rec, enabled: true, confirm });
    }
    await new Promise((res) => (tx.oncomplete = res));
    db.close();
  }, { names, confirm });
}

test("build, run, preview, export and import an app", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { list, canvas } = await newWorkflow(context, extId);

  // The model writes a global stylesheet through the workflow tools.
  await say(canvas, '/tool component_write {"name":"style.css","kind":"css","content":"h1 { color: rgb(255, 0, 0); }"}');
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
  await expect(canvas.locator(".wf-global")).toContainText("style.css");

  // Block 1, by hand: calls the LLM and stores a dataset.
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await expect(canvas.locator(".wf-block")).toHaveCount(1);
  await addComponent(canvas, "main.js", "script", 'api.log("calling"); const r = await api.llm("hello"); await api.data.set("result", { r }); return r;');
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run block" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText("Echo #1: hello");
  await expect(canvas.locator(".wf-block").first()).toContainText("result");

  // Block 2, by the model in the block's chat: uses block 1's output.
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await expect(canvas.locator(".wf-block")).toHaveCount(2);
  await tab(canvas, "Chat");
  await say(canvas, '/tool component_write {"name":"index.html","kind":"html","content":"<link rel=\\"stylesheet\\" href=\\"style.css\\"><h1 id=\\"t\\">App</h1><script src=\\"app.js\\"></script>"}');
  await expect(canvas.locator(".wf-block").nth(1)).toContainText("index.html");
  // Block 2 has its own index.html, so it's a UI block: running it shows the UI, which ends it.
  await say(canvas, '/tool component_write {"name":"app.js","kind":"script","content":"api.llm(\\"x\\").then((t) => { document.getElementById(\\"t\\").textContent = t; if (api.running) api.done(\\"got \\" + api.input); });"}');

  // Run the whole workflow: block 2 receives block 1's output.
  await canvas.locator(".wf-head").getByRole("button", { name: "Run app" }).click();
  await expect(canvas.locator(".wf-block").nth(1)).toContainText("ok");
  await tab(canvas, "Run");
  await expect(canvas.locator(".wf-run").first()).toContainText("got Echo #1: hello");

  // The UI renders in the sandbox with the global CSS and reaches the LLM.
  await canvas.locator(".wf-block").nth(1).getByRole("button", { name: "View" }).click();
  const heading = shownApp(canvas).locator("h1");
  await expect(heading).toHaveText("Echo #1: x");
  await expect(heading).toHaveCSS("color", "rgb(255, 0, 0)");

  // Export, then import a copy from the list.
  const [download] = await Promise.all([canvas.waitForEvent("download"), canvas.locator(".wf-head").getByRole("button", { name: "Export" }).click()]);
  expect(download.suggestedFilename()).toBe("untitled-app.workflow.json");
  const file = JSON.parse(await readFile((await download.path())!, "utf8"));
  expect(file.format).toBe("agent-browser-toolkit/workflow");
  expect(file.summary).toContain("## Blocks (run order)");
  expect(JSON.stringify(file)).not.toContain("lastRun");
  // Importing opens the copy.
  const copy = await importOnList(context, list, (await download.path())!);
  await expect(list.locator(".wf-add-status")).toContainText('Added "');
  await expect(list.locator(".wf-card")).toHaveCount(2);
  // The canvas may save again after the import, so find the copy by its badge, not its place.
  const imported = list.locator(".wf-card", { hasText: "scripts not allowed yet" });
  await expect(imported).toHaveCount(1);
  // It names no backends, so there is nothing to check.
  await expect(copy.locator(".wf-block").first()).toBeVisible();
  await expect(copy.getByRole("dialog")).toHaveCount(0);

  // An imported workflow doesn't run until scripts are allowed.
  await copy.locator(".wf-block").first().click();
  await tab(copy, "Run");
  await expect(copy.locator(".wf-panel .warn")).toContainText("Allow scripts");
  await expect(copy.getByRole("button", { name: "Run block" })).toBeDisabled();
  await copy.getByRole("button", { name: "Allow scripts" }).click();
  await expect(copy.getByRole("button", { name: "Run block" })).toBeEnabled();
});

test("export one block and import it into another app", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { list, canvas } = await newWorkflow(context, extId);
  await say(canvas, '/tool component_write {"name":"style.css","kind":"css","content":"h1 { color: red; }"}');
  await expect(canvas.locator(".wf-global")).toContainText("style.css");
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await addComponent(canvas, "main.js", "script", 'return "from the block";');

  const [download] = await Promise.all([canvas.waitForEvent("download"), canvas.getByRole("button", { name: "Export block" }).click()]);
  expect(download.suggestedFilename()).toBe("block-1.block.json");
  const file = JSON.parse(await readFile((await download.path())!, "utf8"));
  expect(file.format).toBe("agent-browser-toolkit/workflow-block");
  expect(file.globals.map((c: { name: string }) => c.name)).toEqual(["style.css"]);

  // A block file isn't a workflow file.
  await list.locator('input[type="file"]').setInputFiles((await download.path())!);
  await expect(list.locator(".wf-add-status")).toContainText("block file");

  // Import into a second workflow that already allows its scripts: it locks again.
  const [other] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
  await other.setViewportSize({ width: 1400, height: 900 });
  await other.getByRole("button", { name: "+ Block" }).click();
  await expect(other.locator(".wf-block")).toHaveCount(1);
  await other.locator(".wf-head input[type=file]").setInputFiles((await download.path())!);
  await expect(other.locator(".wf-block")).toHaveCount(2);
  await expect(other.locator(".wf-global")).toContainText("style.css");
  await tab(other, "Run");
  await expect(other.locator(".wf-panel .warn")).toContainText("Allow scripts");
  await expect(other.getByRole("button", { name: "Run block" })).toBeDisabled();
  await other.getByRole("button", { name: "Allow scripts" }).click();
  await other.getByRole("button", { name: "Run block" }).click();
  await expect(other.locator(".wf-run").first()).toContainText("from the block");
});

test("a block opens its start URL in a new tab and browser tools act on it", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await enableTools(canvas, ["read_page"]);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await tab(canvas, "Components");
  const url = canvas.getByLabel("Start URL");
  await url.fill(PAGE);
  await url.press("Tab");
  await addComponent(canvas, "main.js", "script", 'const tab = await api.tabs.current(); const text = await api.tool("read_page", {}); return { tab, text };');
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run block" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText("test page");
  expect(context.pages().some((p) => p.url() === PAGE)).toBe(true);
});

test("auto-run lets an app's scripts call “Ask first” tools without the prompt", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await enableTools(canvas, ["read_page"], true);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await tab(canvas, "Components");
  const url = canvas.getByLabel("Start URL");
  await url.fill(PAGE);
  await url.press("Tab");
  await addComponent(canvas, "main.js", "script", 'return await api.tool("read_page", {});');
  await tab(canvas, "Run");
  const auto = canvas.getByLabel(/Auto-run/);
  await expect(auto).not.toBeChecked();
  await canvas.getByRole("button", { name: "Run block" }).click();
  const prompt = canvas.locator(".wf-confirms .warn");
  await expect(prompt).toContainText("read_page");
  await prompt.getByRole("button", { name: "Deny" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText("declined");

  await auto.check();
  await canvas.getByRole("button", { name: "Run block" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText("test page");
  await expect(prompt).toHaveCount(0);
  await expect(canvas.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  await canvas.reload();
  await tab(canvas, "Run");
  await expect(canvas.getByLabel(/Auto-run/)).toBeChecked();
});

test("the apps list page can't open the LLM port", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const dropped = await page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const port = chrome.runtime.connect({ name: "llm-playground" });
        port.onDisconnect.addListener(() => resolve(true));
        port.onMessage.addListener(() => resolve(false));
        port.postMessage({ backend: "local", req: { kind: "info", id: "x1" } });
      }),
  );
  expect(dropped).toBe(true);
});

test("the chat scrolls inside the panel and keeps the newest reply in view", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  for (let i = 0; i < 8; i++) await say(canvas, `message ${i} ${"word ".repeat(60)}`);
  const log = canvas.locator(".wf-log");
  const m = await log.evaluate((l) => ({ client: l.clientHeight, scroll: l.scrollHeight, top: l.scrollTop, panel: l.closest(".wf-panel")!.getBoundingClientRect().bottom, bottom: l.getBoundingClientRect().bottom }));
  expect(m.scroll).toBeGreaterThan(m.client); // overflows, so it scrolls
  expect(m.bottom).toBeLessThanOrEqual(m.panel + 1); // and stays inside the panel
  expect(m.top + m.client).toBeGreaterThanOrEqual(m.scroll - 2); // pinned to the end
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toBeInViewport();
  await log.evaluate((l) => (l.scrollTop = 0));
  await expect(canvas.locator(".wf-log .pg-user").first()).toBeInViewport();
});

test("the chat keeps answering after tool calls, a tools change and scope switches", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await say(canvas, "one");
  await say(canvas, '/tool block_create {"title":"A"}');
  await say(canvas, "two");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("two");
  // The Tools tab lists the built-ins on a first open; toggling one rebuilds the session.
  await tab(canvas, "Tools");
  await expect(canvas.getByLabel("Enable workflow_get")).toBeChecked();
  await canvas.getByLabel("Enable workflow_get").uncheck();
  await tab(canvas, "Chat");
  await say(canvas, "three");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("three");
  // The block's own chat, then back to the workflow's.
  await canvas.locator(".wf-block").first().click();
  await tab(canvas, "Chat");
  await say(canvas, "block one");
  await say(canvas, "block two");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("block two");
  await canvas.locator(".wf-global").click();
  await tab(canvas, "Chat");
  await say(canvas, "four");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("four");
});

test("the chat counts down tool rounds and asks at the limit whether to go on", async ({ context, sw }) => {
  await sw.evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...(settings as object), limits: { maxToolRounds: 2 } } });
  });
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  const chat = canvas.locator(".wf-chat");
  const message = canvas.getByLabel("Message", { exact: true });
  // The echo model calls var_list for as long as it is offered.
  await message.fill("/toolloop var_list {}");
  await message.press("Enter");
  const first = chat.locator(".pg-tool-limit").first();
  await expect(first).toContainText("used all 2 tool rounds");
  await expect(chat.locator(".pg-status")).toContainText("Waiting for you… · tool round 2 of 2");
  await expect(chat.locator(".pg-toolcall")).toHaveCount(2);
  await first.getByLabel("More tool rounds").fill("1");
  await first.getByRole("button", { name: "Continue for" }).click();
  await expect(first).toContainText("Continued for 1 more tool round.");
  const second = chat.locator(".pg-tool-limit").nth(1);
  await expect(second).toContainText("used all 3 tool rounds");
  await second.getByRole("button", { name: "Answer now" }).click();
  await expect(second).toContainText("Asked the model to answer without more tools.");
  await expect(chat.locator(".pg-assistant").last()).toContainText("Tool loop ended after 3 calls. Told to stop. Notes seen: 1.");
  await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
});

test("each new chat asks whether to auto-run scripts; secondary buttons fold behind More", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  const chat = canvas.locator(".wf-chat");
  const ask = chat.locator(".pg-ask");
  await expect(ask).toContainText("Run scripts without asking");
  await expect(chat.getByRole("button", { name: "New chat" })).toBeVisible();
  await expect(chat.getByRole("button", { name: "Diagnostics" })).toBeHidden();
  await chat.getByRole("button", { name: "More" }).click();
  await expect(chat.getByRole("button", { name: "Diagnostics" })).toBeVisible();
  await expect(chat.getByRole("button", { name: "Attach" })).toBeVisible();
  await expect(chat.getByRole("button", { name: "🎙 Record" })).toBeVisible();

  await ask.getByRole("button", { name: "Run without asking" }).click();
  await expect(ask).toHaveCount(0);
  await expect(chat).toContainText("Auto-run is on");
  await tab(canvas, "Run");
  await expect(canvas.getByLabel(/Auto-run/)).toBeChecked();

  // A new chat asks again, showing the current choice; sending a message dismisses it.
  await tab(canvas, "Chat");
  await chat.getByRole("button", { name: "New chat" }).click();
  await expect(ask).toContainText("Now: auto-run on");
  await say(canvas, "hi");
  await expect(ask).toHaveCount(0);
});

test("auto-run lets the chat's script tools run without asking", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  const chat = canvas.locator(".wf-chat");
  // A custom code tool: "Ask first" by default.
  await tab(canvas, "Tools");
  await canvas.getByRole("button", { name: "Add tool" }).click();
  await canvas.getByLabel("Tool name").fill("add");
  await canvas.getByLabel("Description").fill("Add a and b");
  await canvas.getByLabel("Code").fill("return { sum: args.a + args.b };");
  await canvas.getByRole("button", { name: "Create" }).click();
  await tab(canvas, "Chat");
  const message = canvas.getByLabel("Message", { exact: true });
  // Off: the call waits for the user.
  await message.fill('/tool add {"a":1,"b":1}');
  await message.press("Enter");
  await expect(chat.getByText("Run add?")).toBeVisible();
  await chat.getByRole("button", { name: "Deny" }).click();
  await expect(chat.getByRole("button", { name: "Send" })).toBeVisible();
  // On (from the new chat's question): it runs without a prompt.
  await chat.getByRole("button", { name: "New chat" }).click();
  await chat.locator(".pg-ask").getByRole("button", { name: "Run without asking" }).click();
  await say(canvas, '/tool add {"a":2,"b":3}');
  await expect(chat.locator(".wf-log .pg-assistant > .pg-text").last()).toHaveText('Tool add said: {"sum":5}');
  await expect(chat.getByText("Run add?")).toHaveCount(0);
  // Deleting parts of the workflow doesn't ask either.
  await say(canvas, '/tool component_write {"name":"notes.txt","kind":"text","content":"x"}');
  await say(canvas, '/tool component_delete {"name":"notes.txt"}');
  await expect(chat.locator(".pg-toolcall").last()).toContainText("done");
  await expect(canvas.locator(".wf-global")).not.toContainText("notes.txt");
  await expect(chat.locator(".pg-toolcall .row:not([hidden])").getByRole("button", { name: "Run" })).toHaveCount(0);
});

test("the canvas chat sends images like the playground", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  await canvas.locator('.wf-chat input[type="file"]').setInputFiles({ name: "dot.png", mimeType: "image/png", buffer: png });
  await expect(canvas.locator(".wf-chat .pg-thumb img")).toHaveCount(1);
  await say(canvas, "what is this");
  await expect(canvas.locator(".wf-log .pg-assistant .pg-text").last()).toHaveText("Echo #1: what is this [image/png]");
  await expect(canvas.locator(".wf-log .pg-user img")).toHaveCount(1);
  await expect(canvas.locator(".wf-chat .pg-thumb")).toHaveCount(0);

  await canvas.locator('.wf-chat input[type="file"]').setInputFiles({ name: "spec.md", mimeType: "text/markdown", buffer: Buffer.from("# Spec\nmake it blue") });
  await expect(canvas.locator(".wf-chat .pg-tray .pg-chip")).toHaveCount(1);
  await say(canvas, "follow the spec");
  await expect(canvas.locator(".wf-log .pg-assistant .pg-text").last()).toContainText("make it blue");
  await expect(canvas.locator(".wf-log .pg-user .pg-chip")).toHaveCount(1);
});

test("the canvas chat streams reasoning and tool calls like the playground", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await say(canvas, "/think it over");
  const reply = canvas.locator(".wf-log .pg-assistant").last();
  await expect(reply.locator(":scope > .pg-text")).toHaveText("Echo #1: /think it over");
  await expect(reply.locator(".pg-thinking summary")).toHaveText("Thought");
  await expect(reply.locator(".pg-thinking .pg-text")).toHaveText("Thinking about: /think it over");
  await expect(reply.getByRole("button", { name: "Raw" })).toBeVisible();
  await expect(canvas.locator(".wf-chat")).toContainText(/Context [\d,]+ \/ [\d,]+ used/);

  // The call's arguments stream into a draft card, which then becomes the call's card.
  await canvas.evaluate(() => {
    const w = window as unknown as { sawDraft: string[] };
    w.sawDraft = [];
    new MutationObserver(() => {
      const pre = document.querySelector(".pg-draft .pg-tool-args");
      if (pre) w.sawDraft.push(pre.textContent ?? "");
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  const args = { name: "notes.txt", kind: "text", content: "streamed in pieces" };
  await say(canvas, `/tool component_write ${JSON.stringify(args)}`);
  const card = canvas.locator(".wf-log .pg-assistant").last().locator(".pg-toolcall");
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("done");
  await expect(card).not.toHaveClass(/pg-draft/);
  const seen = await canvas.evaluate(() => (window as unknown as { sawDraft: string[] }).sawDraft);
  expect(seen.length).toBeGreaterThan(1);
  expect(seen.at(-1)).toBe(JSON.stringify(args));
});

test("a model that stops responding fails with an error, and the chat goes on", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await say(canvas, "one");
  // The echo engine's "/hang" never answers; test builds give up on a silent model after 3 s.
  const message = canvas.getByLabel("Message", { exact: true });
  await message.fill("/hang");
  await message.press("Enter");
  await expect(canvas.getByRole("button", { name: "Stop" })).toBeVisible();
  const reply = canvas.locator(".wf-log .pg-assistant").last();
  await expect(reply).toContainText("OperationError: The model stopped responding", { timeout: 15_000 });
  await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
  await say(canvas, "two");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("Echo");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("two");
});

test("the chat answers after Chrome stops the idle service worker", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await say(canvas, "one");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("one");
  // What Chrome does to a worker left idle for 30 s while the user reads and types.
  const cdp = await context.newCDPSession(canvas);
  const { targetInfos } = await cdp.send("Target.getTargets");
  const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extId));
  expect(worker).toBeTruthy();
  await cdp.send("Target.closeTarget", { targetId: worker!.targetId });
  await canvas.waitForTimeout(1000);
  const message = canvas.getByLabel("Message", { exact: true });
  await message.fill("two");
  await message.press("Enter");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("two", { timeout: 15_000 });
});

test("the chat recovers from a dead port that never reported a disconnect", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await say(canvas, "one");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("one");
  // What a stopped worker can leave: the page's port stays open, and nothing sent on it arrives.
  await sw.evaluate(() => (globalThis as any).__test.deafenUiPorts());
  await canvas.waitForTimeout(2000);
  await say(canvas, "two");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("two", { timeout: 15_000 });
  await expect(canvas.locator(".wf-log .warn")).toHaveCount(0);
});

test("the chat starts its session again when the host no longer has it", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await say(canvas, "one");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("one");
  // The host drops every session of the extension's pages, as an eviction or a host restart would.
  await sw.evaluate((origin) => (globalThis as any).__test.admin({ op: "revokeOrigin", origin }), `chrome-extension://${extId}`);
  await say(canvas, "two");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("two");
  await expect(canvas.locator(".wf-log .warn")).toHaveCount(0);
});

test("block_run from the block's chat reports the error with the script line", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await tab(canvas, "Chat");
  const write = (name: string, content: string) => say(canvas, `/tool component_write ${JSON.stringify({ name, kind: "script", content })}`);
  const run = async () => {
    const message = canvas.getByLabel("Message", { exact: true });
    await message.fill("/tool block_run {}");
    await message.press("Enter");
    await canvas.locator(".pg-toolcall .row:not([hidden])").getByRole("button", { name: "Run" }).click();
    await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
    await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
    return JSON.parse((await canvas.locator(".pg-tool-result").last().textContent())!);
  };
  await write("main.js", 'api.log("before");\nconst x = null;\nreturn x.foo;');
  let r = await run();
  expect(r.status).toBe("error");
  expect(r.error).toContain("TypeError: Cannot read properties of null");
  expect(r.error).toContain("at main.js line 3:10: return x.foo;");
  expect(r.logs[0]).toBe("before");
  expect(r.logs[1]).toMatch(/^error: TypeError: Cannot read properties of null/);

  // Through a library, and from a failed api call.
  await write("helpers", "function parse(s) {\n  return JSON.parse(s);\n}\nreturn { parse };");
  await write("main.js", 'const { parse } = await api.lib("helpers");\n\nreturn parse("{bad");');
  r = await run();
  expect(r.error).toContain("at helpers line 2:15: return JSON.parse(s);");
  expect(r.error).toContain('at main.js line 3:8: return parse("{bad");');
  await write("main.js", 'return await api.tool("no_such_tool", {});');
  r = await run();
  expect(r.error).toContain("at main.js line 1:");
  await write("main.js", "const a = ;");
  r = await run();
  expect(r.error).toContain("SyntaxError");
  expect(r.error).toContain("(in main.js)");

  // A failed api call the block catches still shows in its logs; so does api.fail.
  await write("main.js", 'try { await api.llm({ prompt: "what is this?", images: ["missing.png"] }); } catch { api.log("caught"); }\nreturn 1;');
  r = await run();
  expect(r.status).toBe("ok");
  expect(r.logs.some((l: string) => /^error: api\.llm: .*missing\.png/.test(l))).toBe(true);
  expect(r.logs).toContain("caught");
  await write("main.js", 'api.fail("nope");');
  r = await run();
  expect(r.status).toBe("error");
  expect(r.logs).toContain("error: nope");
});

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function blobKeys(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const r = indexedDB.open("local-llm-workflows");
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const req = r.result.transaction("files").objectStore("files").getAllKeys();
          req.onsuccess = () => {
            r.result.close();
            resolve(req.result.map(String));
          };
        };
      }),
  );
}

test("files: upload and preview images, scripts and apps save and read them, tools list them", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { list, canvas } = await newWorkflow(context, extId);

  // Upload an image and a PDF to the global scope.
  await tab(canvas, "Data");
  await canvas.getByLabel("Upload files").setInputFiles([
    { name: "red dot.png", mimeType: "image/png", buffer: Buffer.from(PNG_1PX, "base64") },
    { name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF\n") },
  ]);
  const dot = canvas.locator('.wf-file[data-file="red_dot.png"]');
  await expect(dot).toContainText("image/png");
  await expect.poll(() => dot.locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);
  await dot.locator(".wf-file-open").click();
  await expect.poll(() => canvas.locator(".wf-file-large").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);
  const pdf = canvas.locator('.wf-file[data-file="report.pdf"]');
  await expect(pdf).toContainText("application/pdf");
  await pdf.locator(".wf-file-open").click();
  await expect(canvas.locator(".wf-file-preview")).toContainText("coming later");
  const [download] = await Promise.all([canvas.waitForEvent("download"), pdf.getByText("Download").click()]);
  expect(download.suggestedFilename()).toBe("report.pdf");
  expect((await readFile((await download.path())!)).toString()).toContain("%PDF-1.4");

  // A block script saves a file, reads it back and lists what it sees.
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await addComponent(canvas, "main.js", "script", `
    const saved = await api.files.save("shot.png", "data:image/png;base64,${PNG_1PX}");
    const blob = await api.files.get("shot.png");
    const url = await api.files.dataUrl("red_dot.png");
    return { saved: saved.scope, size: blob.size, type: blob.type, url: url.slice(0, 22), names: (await api.files.list()).map((f) => f.name) };`);
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run block" }).click();
  const run = canvas.locator(".wf-run").first();
  await expect(run).toContainText('"saved": "private"');
  await expect(run).toContainText(`"size": ${Buffer.from(PNG_1PX, "base64").length}`);
  await expect(run).toContainText('"url": "data:image/png;base64,"');
  await expect(run).toContainText('"shot.png"');
  await tab(canvas, "Data");
  const shot = canvas.locator('.wf-file[data-file="shot.png"]');
  await expect.poll(() => shot.locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);

  // An app shows a stored image.
  await addComponent(canvas, "index.html", "html", '<img id="pic"><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", 'api.files.dataUrl("shot.png").then((u) => (document.getElementById("pic").src = u));');
  await canvas.locator(".wf-block").first().getByRole("button", { name: "View" }).click();
  const pic = shownApp(canvas).locator("#pic");
  await expect.poll(() => pic.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);

  // Make the block's file global, then the chat lists and deletes files.
  await tab(canvas, "Data");
  await shot.getByRole("button", { name: "Make global" }).click();
  await expect(canvas.locator(".wf-inherited")).toContainText("shot.png");
  await tab(canvas, "Chat");
  await say(canvas, "/tool file_list {}");
  await expect(canvas.locator(".pg-tool-result").last()).toContainText('"name":"shot.png"');
  await say(canvas, '/tool file_info {"name":"red_dot.png"}');
  await expect(canvas.locator(".pg-tool-result").last()).toContainText('"width":1');
  const message = canvas.getByLabel("Message", { exact: true });
  await message.fill('/tool file_delete {"name":"report.pdf"}');
  await message.press("Enter");
  await canvas.locator(".pg-toolcall .row:not([hidden])").getByRole("button", { name: "Run" }).click();
  await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
  await tab(canvas, "Data");
  await expect(canvas.locator('.wf-file[data-file="report.pdf"]')).toHaveCount(0);

  // Bytes: two files left; a duplicate copies them; deleting workflows removes them.
  await expect.poll(() => blobKeys(canvas).then((k) => k.length)).toBe(2);
  await list.reload();
  await expect(canvas.locator(".wf-head [role=status]")).toHaveText("Saved");
  await list.locator(".wf-card").first().getByRole("button", { name: "Duplicate" }).click();
  await expect(list.locator(".wf-card")).toHaveCount(2);
  await expect.poll(() => blobKeys(canvas).then((k) => k.length)).toBe(4);
  for (const left of [1, 0]) {
    const card = list.locator(".wf-card").first();
    await card.getByRole("button", { name: "Delete" }).click();
    await card.getByRole("button", { name: "Click again to delete" }).click();
    await expect(list.locator(".wf-card")).toHaveCount(left);
  }
  await expect.poll(() => blobKeys(list).then((k) => k.length)).toBe(0);
});

test("api.llm sends images from files, data: URLs and Blobs; apps can too", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await tab(canvas, "Data");
  await canvas.getByLabel("Upload files").setInputFiles({ name: "dot.png", mimeType: "image/png", buffer: Buffer.from(PNG_1PX, "base64") });
  await expect(canvas.locator('.wf-file[data-file="dot.png"]')).toBeVisible();
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await addComponent(canvas, "main.js", "script", `
    const blob = await api.files.get("dot.png");
    const a = await api.llm({ prompt: "what is this", images: ["dot.png", "data:image/png;base64,${PNG_1PX}", blob] });
    let err = "";
    try { await api.llm({ prompt: "x", images: [new Blob(["<svg/>"], { type: "image/svg+xml" })] }); } catch (e) { err = e.message; }
    return { a, err };`);
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run block" }).click();
  const run = canvas.locator(".wf-run").first();
  await expect(run).toContainText("Echo #1: what is this [image/png, image/png, image/png]");
  await expect(run).toContainText("not a PNG, JPEG, WebP or GIF image (it is image/svg+xml)");

  await addComponent(canvas, "index.html", "html", '<h1 id="t">…</h1><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", 'api.llm({ prompt: "seen", images: ["dot.png"] }).then((t) => (document.getElementById("t").textContent = t));');
  await canvas.locator(".wf-block").first().getByRole("button", { name: "View" }).click();
  await expect(shownApp(canvas).locator("#t")).toHaveText("Echo #1: seen [image/png]");
});

test("variables: the model defines them, scripts update them, dynamic ones reset, the user watches and edits them", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await tab(canvas, "Chat");
  await say(canvas, '/tool var_define {"name":"runs","kind":"persistent","initial":0,"scope":"global","description":"times the block ran"}');
  await say(canvas, '/tool var_define {"name":"g","initial":0,"scope":"global"}');
  await say(canvas, '/tool var_define {"name":"page","initial":1}');
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
  await addComponent(canvas, "main.js", "script", `
    const runs = (await api.vars.get("runs")) + 1; await api.vars.set("runs", runs);
    const page = (await api.vars.get("page")) + 1; await api.vars.set("page", page);
    const g = (await api.vars.get("g")) + 1; await api.vars.set("g", g);
    await api.vars.set("seen", "yes");
    return { runs, page, g };`);

  const runOnce = async (expected: string) => {
    await tab(canvas, "Run");
    await canvas.getByRole("button", { name: "Run block" }).click();
    await expect(canvas.locator(".wf-run").first()).toContainText(expected);
  };
  // page (dynamic, private) restarts at each run; runs (persistent) and g (global dynamic) keep counting.
  await runOnce('"runs": 1');
  await runOnce('"runs": 2');
  const run = canvas.locator(".wf-run").first();
  await expect(run).toContainText('"page": 2');
  await expect(run).toContainText('"g": 2');
  // Run workflow resets global dynamic variables.
  await canvas.locator(".wf-head").getByRole("button", { name: "Run app" }).click();
  await expect(run).toContainText('"runs": 3');
  await expect(run).toContainText('"g": 1');
  await expect(run).toContainText('"page": 2');

  // The Data tab shows them live, with the block's run info; an unknown name became a private dynamic one.
  await tab(canvas, "Data");
  await expect(canvas.locator('.wf-var[data-var="page"]')).toContainText("dynamic");
  await expect(canvas.locator('.wf-var[data-var="seen"]')).toContainText('"yes"');
  await expect(canvas.locator('.wf-inherited .wf-var[data-var="runs"]')).toContainText("3");
  await expect(canvas.locator('[data-info="status"]')).toContainText("ok");
  await expect(canvas.locator('[data-info="output"]')).toContainText('"runs":3');
  await expect(canvas.locator('[data-info="input"]')).toContainText("null");
  // The canvas cards show them.
  await expect(canvas.locator('.wf-block .wf-node-vars [data-var="page"]')).toHaveText("page = 2");
  await expect(canvas.locator('.wf-global .wf-node-vars [data-var="runs"]')).toHaveText("runs = 3");

  // The user edits a global value; the next run reads it.
  await canvas.locator(".wf-global").click();
  await tab(canvas, "Data");
  const runsRow = canvas.locator('.wf-var[data-var="runs"]');
  await runsRow.getByRole("button", { name: "Edit" }).click();
  const input = canvas.getByLabel("Value of runs");
  await input.fill("100");
  await input.press("Enter");
  await expect(runsRow.locator(".wf-var-value")).toHaveText("100");
  await canvas.locator(".wf-block").first().click();
  await runOnce('"runs": 101');

  // An app reads a variable.
  await addComponent(canvas, "index.html", "html", '<h1 id="t">…</h1><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", 'api.vars.get("runs").then((v) => (document.getElementById("t").textContent = "runs " + v));');
  await canvas.locator(".wf-block").first().getByRole("button", { name: "View" }).click();
  await expect(shownApp(canvas).locator("#t")).toHaveText("runs 101");
});

test("the chat's Context panel shows the system prompt, tools and last request, and flags an outdated prompt", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  const ctx = canvas.locator(".wf-ctx");
  await canvas.locator(".wf-chat").getByRole("button", { name: "More" }).click();
  await canvas.getByRole("button", { name: "Context" }).click();
  await expect(ctx).toBeVisible();
  await expect(ctx.locator(".wf-ctx-status")).toContainText("no session yet");
  // Before any message: what the next message would send.
  await ctx.locator("summary", { hasText: "System prompt" }).click();
  await expect(ctx.locator(".pg-prompt").first()).toContainText("You help the user build an app");
  await ctx.locator("summary", { hasText: /^Tools \(\d+\)/ }).click();
  await expect(ctx.locator(".wf-ctx-tools")).toContainText("workflow_get");
  await expect(ctx.locator("summary", { hasText: "Last request" })).toHaveText("Last request");

  // After a reply: the session's context and the engine's request.
  await say(canvas, "hello");
  await expect(ctx.locator(".wf-ctx-status")).toContainText("session started");
  await expect(ctx.locator("summary", { hasText: "Last request" })).toContainText("(");
  await ctx.locator("summary", { hasText: "Last request" }).click();
  await expect(ctx.locator(".wf-ctx-body").last()).toContainText("hello");

  // The chat adds a block: the session still has the old workflow summary.
  await say(canvas, '/tool block_create {"title":"Added"}');
  await expect(canvas.locator(".wf-block")).toHaveCount(1);
  await expect(ctx.locator(".wf-ctx-status")).toContainText("The app changed");
  await expect(ctx.locator("summary", { hasText: "System prompt" })).toContainText("outdated");
  await ctx.getByRole("button", { name: "Refresh context" }).click();
  await expect(ctx.locator(".wf-ctx-status")).toContainText("no session yet");
  await expect(ctx.locator(".pg-prompt").first()).toContainText("Added");

  // The next message starts a session with the current prompt and keeps the conversation.
  await say(canvas, "again");
  await expect(ctx.locator(".wf-ctx-status")).toContainText("4 earlier messages replayed");
  await expect(ctx.locator("summary", { hasText: "System prompt" })).not.toContainText("outdated");
});

test("the app chat offers every enabled tool, listed one line each in a resizable Context panel", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  const browserTools = ["read_page", "get_links", "get_page_html", "list_tabs", "open_tab", "navigate", "click", "type_text", "press_key", "scroll"];
  await enableTools(canvas, browserTools);
  const ctx = canvas.locator(".wf-ctx");
  await canvas.locator(".wf-chat").getByRole("button", { name: "More" }).click();
  await canvas.getByRole("button", { name: "Context" }).click();
  const summary = ctx.locator("summary", { hasText: /^Tools \(/ });
  await summary.click();
  await expect(ctx.locator(".wf-ctx-tools")).toContainText("workflow_get");
  const count = Number((await summary.innerText()).match(/\((\d+)\)/)![1]);
  expect(count).toBeGreaterThan(32);
  await expect(ctx.locator(".wf-ctx-tools > li")).toHaveCount(count);
  for (const name of browserTools) await expect(ctx.locator(".wf-ctx-tools code", { hasText: new RegExp(`^${name}$`) })).toHaveCount(1);
  // One line per tool until opened; opening shows the description and schema.
  const row = ctx.locator(".wf-ctx-tools > li").first();
  await row.locator("summary").click();
  await expect(row.locator(".wf-ctx-desc")).toBeVisible();
  await expect(row.locator(".pg-tree")).not.toBeEmpty();
  expect(await ctx.evaluate((el) => getComputedStyle(el).resize)).toBe("vertical");
  // A session is created with all of them (the router accepts more than 32 from the extension's pages).
  await say(canvas, "hello");
  await expect(ctx.locator(".wf-ctx-status")).toContainText("session started");
  await expect(summary).toHaveText(`Tools (${count})`);
});

test("the side panel resizes by dragging its edge and widens to the full window", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  const panel = canvas.locator(".wf-panel");
  const width = async () => (await panel.boundingBox())!.width;
  const before = await width();

  // Drag the left edge 300 px to the left.
  const edge = (await canvas.locator(".wf-resizer").boundingBox())!;
  await canvas.mouse.move(edge.x + edge.width / 2, edge.y + 200);
  await canvas.mouse.down();
  await canvas.mouse.move(edge.x + edge.width / 2 - 150, edge.y + 200);
  await canvas.mouse.move(edge.x + edge.width / 2 - 300, edge.y + 200);
  await canvas.mouse.up();
  const dragged = await width();
  expect(dragged).toBeGreaterThan(before + 250);
  await expect(canvas.locator(".wf-canvas")).toBeVisible();

  // Full width hides the canvas; the button brings it back at the dragged width.
  await canvas.getByRole("button", { name: "Full width" }).click();
  await expect(canvas.locator(".wf-canvas")).toBeHidden();
  expect(await width()).toBeGreaterThan(1300);
  await canvas.getByRole("button", { name: "Show canvas" }).click();
  await expect(canvas.locator(".wf-canvas")).toBeVisible();
  expect(Math.abs((await width()) - dragged)).toBeLessThan(2);

  // The width is remembered across reloads; double-clicking the edge resets it.
  await canvas.reload();
  await expect(canvas.locator(".wf-canvas")).toBeVisible();
  expect(Math.abs((await width()) - dragged)).toBeLessThan(2);
  await canvas.locator(".wf-resizer").dblclick();
  expect(Math.abs((await width()) - before)).toBeLessThan(2);
});

test("clicking a component chip on a canvas node opens it in the editor", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await addComponent(canvas, "shared.js", "script", "const shared = 1;");
  await canvas.locator(".wf-toolbar").getByRole("button", { name: "+ Block" }).click();
  await expect(canvas.locator(".wf-block")).toHaveCount(1);
  await addComponent(canvas, "style.css", "css", "body { color: red; }");
  await tab(canvas, "Chat");

  // The block's chip: its Components tab, the editor open on it.
  const block = canvas.locator(".wf-block").first();
  await block.locator(".wf-chip", { hasText: "style.css" }).click();
  await expect(canvas.locator(".wf-tabs").getByRole("tab", { name: "Components" })).toHaveAttribute("aria-selected", "true");
  const content = canvas.getByLabel("Content", { exact: true });
  await expect(content).toHaveValue("body { color: red; }");
  await expect(content).toBeFocused();
  await content.fill("body { color: blue; }");
  await canvas.getByRole("button", { name: "Save" }).click();
  await expect(content).toBeHidden();
  await expect(block.locator(".wf-chip", { hasText: "style.css" })).toHaveAttribute("title", /21 chars/);

  // The Global node's chip switches to the global scope and opens that one.
  await canvas.locator(".wf-global .wf-chip", { hasText: "shared.js" }).click();
  await expect(canvas.locator(".wf-panel-title")).toContainText("global scope");
  await expect(canvas.getByLabel("Content", { exact: true })).toHaveValue("const shared = 1;");
});

/** Create a block through the model, write its components, and define its variables. */
async function blockByTools(canvas: Page, title: string, opts: { mode?: "live"; location?: string; components: Record<string, string>; vars?: Array<Record<string, unknown>> }) {
  await tab(canvas, "Chat");
  await say(canvas, `/tool block_create ${JSON.stringify({ title, ...(opts.mode ? { mode: opts.mode } : {}), ...(opts.location ? { location: opts.location } : {}) })}`);
  for (const [name, content] of Object.entries(opts.components)) {
    const kind = name.endsWith(".html") ? "html" : name.endsWith(".css") ? "css" : "script";
    await say(canvas, `/tool component_write ${JSON.stringify({ scope: title, name, kind, content })}`);
  }
  for (const v of opts.vars ?? []) await say(canvas, `/tool var_define ${JSON.stringify({ scope: title, ...v })}`);
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
}

const node = (page: Page, title: string) => page.locator(".wf-block", { has: page.locator(".wf-block-title", { hasText: title }) });

/** Run ▾ on a block's node: run (or move) it at another location. */
async function runIn(page: Page, title: string, item: RegExp) {
  const n = node(page, title);
  await n.locator(".wf-run-menu > summary").click();
  await n.locator(".wf-run-menu-list").getByRole("button", { name: item }).click();
}

/** I/O cards under canvas nodes. */
const canvasCards = (page: Page) => page.locator(".wf-frame-box.wf-canvas-card:not(.wf-frame-hidden)");

test("a UI block shows in the App tab and ends the block with what the user entered", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await enableTools(canvas, ["read_page"]);

  // Block 1: headless code prepares the UI's input. Block 2: a UI asks the user.
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await addComponent(canvas, "main.js", "script", 'return { hint: "pick one" };');
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await addComponent(canvas, "index.html", "html", '<p id="hint"></p><form><input id="name"><input id="pw" type="password"><button>OK</button></form><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", `
    const hint = document.getElementById("hint");
    if (api.running) hint.textContent = api.input.hint;
    else api.tool("read_page", {}).catch((e) => (hint.textContent = "preview: " + e.message));
    document.querySelector("form").onsubmit = async (e) => {
      e.preventDefault();
      const name = document.getElementById("name").value;
      const pw = document.getElementById("pw").value;
      const r = await api.llm("hi " + name);
      api.done({ name, pwLen: pw.length, r });
    };`);
  await expect(canvas.locator(".wf-block").nth(1)).toContainText("UI");
  // Block 3: code that uses the UI's output.
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await addComponent(canvas, "main.js", "script", 'return "got " + api.input.name;');

  // A preview isn't a run: tools refuse.
  const app = shownApp(canvas);
  await canvas.locator(".wf-block").nth(1).getByRole("button", { name: "View" }).click();
  await expect(app.locator("#hint")).toContainText("preview:");

  // Run the workflow: block 2 waits for the user in the App tab.
  await canvas.locator(".wf-head").getByRole("button", { name: "Run app" }).click();
  await expect(canvas.locator(".wf-block").nth(1)).toContainText("waiting");
  await expect(app.locator("#hint")).toHaveText("pick one");
  await expect(canvas.locator(".wf-app-run")).toContainText("Running: Block 2");
  await app.locator("#name").fill("Ada");
  await app.locator("#pw").fill("secret1");
  await app.getByRole("button", { name: "OK" }).click();
  await expect(canvas.locator(".wf-block").nth(2)).toContainText("ok");

  await canvas.locator(".wf-block").nth(2).click();
  await tab(canvas, "Run");
  await expect(canvas.locator(".wf-run").first()).toContainText("got Ada");
  await canvas.locator(".wf-block").nth(1).click();
  await tab(canvas, "Run");
  const run = canvas.locator(".wf-run").first();
  await expect(run).toContainText('"pwLen": 7');
  await expect(run).toContainText("Echo #1: hi Ada");
  await expect(run).not.toContainText("secret1");
});

test("a UI block can fail or be stopped", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await addComponent(canvas, "index.html", "html", '<button id="ok">Done</button><button id="no">Fail</button><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", `
    document.getElementById("ok").onclick = () => api.done("finished");
    document.getElementById("no").onclick = () => api.fail("nope");`);
  const app = shownApp(canvas);
  const run = canvas.locator(".wf-run").first();
  const runBlock = async () => {
    await tab(canvas, "Run");
    await canvas.getByRole("button", { name: "Run block" }).click();
    await expect(canvas.locator(".wf-app-run")).toBeVisible();
  };

  await runBlock();
  await app.locator("#no").click();
  await tab(canvas, "Run");
  await expect(run).toContainText("nope");
  await expect(canvas.locator(".wf-block").first()).toContainText("error");

  await runBlock();
  await canvas.locator(".wf-app-run").getByRole("button", { name: "Stop" }).click();
  await expect(canvas.locator(".wf-block").first()).toContainText("stopped");
  await expect(canvas.locator(".wf-frame-box")).toHaveCount(0);

  await runBlock();
  await app.locator("#ok").click();
  await expect(canvas.locator(".wf-block").first()).toContainText("ok");
  await tab(canvas, "Run");
  await expect(run).toContainText("finished");
});

test("canvas: live blocks show their I/O cards under their nodes, follow their inputs, and Stop all ends them", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.setViewportSize({ width: 1600, height: 1000 });
  // The workflow runs its blocks on the canvas unless they say otherwise.
  await say(canvas, `/tool workflow_update ${JSON.stringify({ blockLocation: "canvas" })}`);
  await blockByTools(canvas, "Clock", {
    mode: "live",
    components: {
      "main.js": 'let tz = await api.in("timezone"); api.vars.watch("timezone", (v) => (tz = v)); const tick = () => api.out("time", tz + " " + new Date().toLocaleTimeString("en-US", { timeZone: tz || "UTC" })); tick(); const t = setInterval(tick, 200); api.onStop(() => clearInterval(t));',
    },
    vars: [
      { name: "timezone", io: "input", type: "select", options: ["Asia/Tokyo", "Europe/Paris"], initial: "Asia/Tokyo" },
      { name: "time", io: "output", type: "text" },
    ],
  });
  await blockByTools(canvas, "Grammar", {
    mode: "live",
    components: {
      "main.js": 'let timer; api.vars.watch("text", (t) => { clearTimeout(timer); timer = setTimeout(async () => { if (!t) return api.out("suggestions", ""); api.out("suggestions", await api.llm({ system: "Fix the grammar.", prompt: t })); }, 300); });',
    },
    vars: [
      { name: "text", io: "input", type: "longtext" },
      { name: "suggestions", io: "output", type: "longtext" },
    ],
  });
  await expect(node(canvas, "Clock")).toContainText("canvas");
  await canvas.locator(".wf-toolbar").getByRole("button", { name: "Fit" }).click();
  // Their cards show under their nodes before they run, so inputs can be set first.
  await expect(canvasCards(canvas)).toHaveCount(2);
  const timezone = canvasCards(canvas).getByLabel("timezone");
  await expect(timezone).toHaveValue("Asia/Tokyo");
  const slot = await node(canvas, "Clock").locator(".wf-node-ui-slot").boundingBox();
  const card = await canvasCards(canvas).filter({ has: canvas.getByLabel("timezone") }).boundingBox();
  expect(Math.abs(card!.x - slot!.x)).toBeLessThan(2);
  expect(Math.abs(card!.y - slot!.y)).toBeLessThan(2);

  // Run workflow starts every live block, here on the canvas.
  await canvas.locator(".wf-head").getByRole("button", { name: "Run app" }).click();
  const time = canvasCards(canvas).getByRole("status", { name: "time" });
  await expect(time).toContainText(/Asia\/Tokyo \d+:\d\d/);
  await timezone.selectOption("Europe/Paris");
  await expect(time).toContainText(/Europe\/Paris \d+:\d\d/, { timeout: 2000 });
  // Headless blocks have no frame on show.
  await expect(canvas.locator(".wf-frame-box:not(.wf-frame-hidden):not(.wf-canvas-card)")).toHaveCount(0);

  // Typing fast in the card: the debounced listener calls the model once, with the last text.
  const text = canvasCards(canvas).getByLabel("text", { exact: true });
  await text.pressSequentially("this are bad", { delay: 20 });
  await expect(canvasCards(canvas).getByRole("status", { name: "suggestions" })).toHaveText(/^Echo #1: this are bad$/);
  await expect(text).toBeFocused();

  // Stop all ends both; nothing keeps running.
  await canvas.locator(".wf-head").getByRole("button", { name: /Stop all/ }).click();
  await expect(node(canvas, "Clock").getByRole("button", { name: "Start", exact: true })).toBeVisible();
  const before = await time.textContent();
  await canvas.waitForTimeout(500);
  expect(await time.textContent()).toBe(before);
  await expect(canvas.locator(".wf-head [role=status]")).toHaveText("Saved");
});

test("a live block with its own UI moves between the canvas and the side panel without reloading", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.setViewportSize({ width: 1600, height: 1000 });
  await blockByTools(canvas, "Counter", {
    mode: "live",
    components: {
      "index.html": '<p id="n">0</p><p id="loaded"></p><script src="app.js"></script>',
      "app.js": 'document.getElementById("loaded").textContent = String(Math.random()); let n = 0; setInterval(() => (document.getElementById("n").textContent = String(++n)), 100);',
    },
  });
  await canvas.locator(".wf-toolbar").getByRole("button", { name: "Fit" }).click();
  // Its location is the side panel (the default), but Run ▾ starts it on the canvas this time.
  await runIn(canvas, "Counter", /Start in canvas/);
  await expect(node(canvas, "Counter")).toContainText("live");
  await expect(node(canvas, "Counter").locator(".wf-node-ui-slot")).toBeVisible();
  const app = shownApp(canvas, "Counter");
  await expect(app.locator("#n")).not.toHaveText("0");
  const loaded = await app.locator("#loaded").textContent();
  const box = await canvas.locator('.wf-frame-box:not(.wf-frame-hidden)[data-title="Counter"]').boundingBox();
  const slot = await node(canvas, "Counter").locator(".wf-node-ui-slot").boundingBox();
  expect(Math.abs(box!.x - slot!.x)).toBeLessThan(2);
  expect(Math.abs(box!.y - slot!.y)).toBeLessThan(2);

  // The App tab says where it runs; Show here moves it to the panel, still the same document.
  await node(canvas, "Counter").locator(".wf-node-head").click();
  await tab(canvas, "App");
  await expect(canvas.locator(".wf-app-run")).toContainText("Running on the canvas");
  await canvas.locator(".wf-app-run").getByRole("button", { name: "Show here" }).click();
  await expect(canvas.locator(".wf-app-run")).toContainText("Live: Counter");
  await expect(node(canvas, "Counter").locator(".wf-node-ui-slot")).toHaveCount(0);
  const n1 = Number(await app.locator("#n").textContent());
  await expect.poll(async () => Number(await app.locator("#n").textContent())).toBeGreaterThan(n1);
  expect(await app.locator("#loaded").textContent()).toBe(loaded);

  // And back to the canvas.
  await canvas.locator(".wf-app-run").getByRole("button", { name: "To canvas" }).click();
  await expect(node(canvas, "Counter").locator(".wf-node-ui-slot")).toBeVisible();
  await expect(shownApp(canvas, "Counter").locator("#loaded")).toHaveText(loaded!);
  await node(canvas, "Counter").getByRole("button", { name: "Stop" }).click();
  await expect(canvas.locator(".wf-frame-box")).toHaveCount(0);
});

test("a block runs in a tab of its own, in one place at a time; Run app waits for it", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.setViewportSize({ width: 1600, height: 1000 });
  // A once UI block that lives in its own tab, feeding a headless block.
  await blockByTools(canvas, "Ask", {
    location: "tab",
    components: { "index.html": '<input id="name"><button id="ok">OK</button><script src="app.js"></script>', "app.js": 'document.getElementById("ok").onclick = () => api.done({ name: document.getElementById("name").value });' },
  });
  await blockByTools(canvas, "Use", { components: { "main.js": 'return "got " + api.input.name;' } });
  await expect(node(canvas, "Ask")).toContainText("its own tab");

  const [askTab] = await Promise.all([context.waitForEvent("page"), canvas.locator(".wf-head").getByRole("button", { name: "Run app" }).click()]);
  await expect(askTab.locator(".wf-block-view-title")).toHaveText("Ask");
  const askApp = askTab.locator(".wf-frame-box:not(.wf-frame-hidden)").frameLocator(".wf-block-frame").frameLocator("#app");
  await askApp.locator("#name").fill("Ada");
  await expect(node(canvas, "Ask")).toContainText("in its tab");
  // It runs there only: the workflow tab has no frame of it.
  await expect(canvas.locator(".wf-frame-box")).toHaveCount(0);
  await askApp.locator("#ok").click();
  await expect(node(canvas, "Use")).toContainText("ok");
  await node(canvas, "Use").click();
  await tab(canvas, "Run");
  await expect(canvas.locator(".wf-run").first()).toContainText("got Ada");
  // The tab recorded its run, and the workflow tab got it.
  await node(canvas, "Ask").click();
  await expect(canvas.locator(".wf-run").first()).toContainText('"name": "Ada"');

  // A live block started in its tab; moving it to the canvas stops it there first.
  await blockByTools(canvas, "Counter", {
    mode: "live",
    components: { "index.html": '<p id="n">0</p><script>let n = 0; setInterval(() => (document.getElementById("n").textContent = String(++n)), 100);</script>' },
  });
  await canvas.locator(".wf-toolbar").getByRole("button", { name: "Fit" }).click();
  const [counterTab] = await Promise.all([context.waitForEvent("page"), runIn(canvas, "Counter", /Start in its own tab/)]);
  await expect(counterTab.locator(".wf-frame-box:not(.wf-frame-hidden)").frameLocator(".wf-block-frame").frameLocator("#app").locator("#n")).not.toHaveText("0");
  await expect(node(canvas, "Counter")).toContainText("in its tab");
  await expect(node(canvas, "Counter").getByRole("button", { name: "Focus tab" })).toBeVisible();
  await runIn(canvas, "Counter", /Move to canvas/);
  await expect(counterTab.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await expect(counterTab.locator(".wf-frame-box")).toHaveCount(0);
  await expect(shownApp(canvas, "Counter").locator("#n")).not.toHaveText("0");
  await expect(node(canvas, "Counter")).not.toContainText("in its tab");

  // Back to its tab; closing the tab ends it.
  const [again] = await Promise.all([context.waitForEvent("page"), runIn(canvas, "Counter", /Move to its own tab/)]);
  await expect(node(canvas, "Counter")).toContainText("in its tab");
  await expect(canvas.locator('.wf-frame-box[data-title="Counter"]')).toHaveCount(0);
  await again.close();
  await expect(node(canvas, "Counter")).not.toContainText("in its tab");
  await expect(node(canvas, "Counter").getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await counterTab.close();
});

test("an imported app starts nothing in a block's tab until scripts are allowed", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { list, canvas } = await newWorkflow(context, extId);
  await blockByTools(canvas, "Clock", { mode: "live", location: "tab", components: { "main.js": 'api.out("time", "tick");' }, vars: [{ name: "time", io: "output", type: "text" }] });
  const [download] = await Promise.all([canvas.waitForEvent("download"), canvas.locator(".wf-head").getByRole("button", { name: "Export" }).click()]);
  const copy = await importOnList(context, list, (await download.path())!);
  await expect(copy.locator(".wf-head").getByRole("button", { name: "Run app" })).toBeDisabled();
  const blockId = await copy.evaluate(() => (document.querySelector(".wf-block") as HTMLElement).dataset.scope);
  const page = await context.newPage();
  await page.goto(`${copy.url().split("?")[0]}?id=${new URL(copy.url()).searchParams.get("id")}&block=${blockId}`);
  await expect(page.locator(".wf-block-view-title")).toHaveText("Clock");
  await expect(page.locator(".wf-block-view > .warn")).toContainText("Allow scripts");
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeDisabled();
  await expect(page.locator(".wf-frame-box")).toHaveCount(0);
});

test("a version 1 app file imports as blocks and runs", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { list } = await newWorkflow(context, extId);
  const v1 = {
    format: "agent-browser-toolkit/workflow",
    version: 1,
    exportedAt: "2026-01-01T00:00:00.000Z",
    summary: "",
    requires: { backends: [], tools: [] },
    workflow: {
      name: "Old one",
      description: "",
      schema: 1,
      globals: [],
      edges: [],
      steps: [{
        id: "s1",
        title: "Ask",
        instruction: "",
        entry: "prep",
        appSize: "full",
        components: [
          { name: "prep", kind: "script", content: 'return "from the script";' },
          { name: "index.html", kind: "html", content: '<p id="in"></p><button id="ok">OK</button><script src="app.js"></script>' },
          { name: "app.js", kind: "script", content: 'const s = workflowApi.step.current(); document.getElementById("in").textContent = s ? s.input : ""; document.getElementById("ok").onclick = () => workflowApi.step.done("ok: " + s.input);' },
        ],
      }],
    },
  };
  const old = await importOnList(context, list, { name: "old.workflow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(v1)) });
  await expect(list.locator(".wf-card", { hasText: "Old one" })).toContainText("2 blocks");
  await old.setViewportSize({ width: 1400, height: 900 });
  await expect(old.locator(".wf-block")).toHaveCount(2);
  await old.locator(".wf-block").first().click();
  await tab(old, "Run");
  await old.locator(".wf-panel").getByRole("button", { name: "Allow scripts" }).click();
  await old.locator(".wf-head").getByRole("button", { name: "Run app" }).click();
  const app = shownApp(old);
  await expect(app.locator("#in")).toHaveText("from the script");
  await app.locator("#ok").click();
  await expect(old.locator(".wf-block").nth(1)).toContainText("ok");
  await old.locator(".wf-block").nth(1).click();
  await tab(old, "Run");
  await expect(old.locator(".wf-run").first()).toContainText("ok: from the script");
});

test("LLM roles: the chat sets them, the node's LLMs ▾ and the chat header pick backends, api.llm({ use }) follows", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await tab(canvas, "Chat");
  const result = async () => JSON.parse((await canvas.locator(".pg-tool-result").last().textContent())!);

  // The chat lists the backends set up here and gives the block a role.
  await say(canvas, "/tool llm_backends {}");
  const { backends } = await result();
  const id = (backends as Array<{ id: string }>)[0].id;
  expect(id).toMatch(/^local/);
  await say(canvas, `/tool block_update ${JSON.stringify({ llms: { fast: id } })}`);
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
  await say(canvas, `/tool block_update ${JSON.stringify({ llms: { slow: "anthropic:not-set-up" } })}`);
  await expect(canvas.locator(".pg-tool-result").last()).toContainText("is not set up");

  await say(canvas, `/tool component_write ${JSON.stringify({ name: "main.js", kind: "script", content: `
    const roles = await api.llm.roles();
    const a = await api.llm({ prompt: "via role", use: "fast" });
    let err = "";
    try { await api.llm({ prompt: "x", use: "missing" }); } catch (e) { err = e.message; }
    return { roles, a, err };` })}`);
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run block" }).click();
  const run = canvas.locator(".wf-run").first();
  await expect(run).toContainText("via role");
  await expect(run).toContainText('No LLM role \\"missing\\"');
  await expect(run).toContainText(`"fast": "${id}"`);

  // The node's LLMs ▾ shows the role; it stays open across re-renders and removes it.
  const n = node(canvas, "Block");
  await n.locator(".wf-llms > summary").click();
  const pop = n.locator(".wf-llm-pop");
  await expect(pop.getByLabel("LLM for role fast")).toHaveValue(id);
  await expect(pop.getByLabel("LLM for role chat")).toHaveValue("");
  await pop.getByRole("button", { name: "Remove role fast" }).click();
  await expect(pop.getByLabel("LLM for role fast")).toHaveCount(0);
  // Add it back from the picker.
  await pop.getByLabel("New role name").fill("fast");
  await pop.getByRole("button", { name: "Add role" }).click();
  await expect(pop.getByLabel("LLM for role fast")).toHaveValue(id);

  // The chat header picks what this block's chat runs on (its chat role), and the chat still answers.
  await tab(canvas, "Chat");
  await canvas.getByLabel("Chat backend and model").selectOption(id);
  await expect(pop.getByLabel("LLM for role chat")).toHaveValue(id);
  await say(canvas, "hello roles");
  await expect(canvas.locator(".pg-msg").last()).toContainText("hello roles");
});

test("importing an app that needs other backends asks to turn them on, or uses defaults", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { list } = await newWorkflow(context, extId);
  const file = {
    format: "agent-browser-toolkit/workflow",
    version: 2,
    exportedAt: new Date().toISOString(),
    summary: "",
    requires: { backends: ["anthropic:claude-opus-5-5", "local:not-downloaded"], tools: [] },
    workflow: {
      name: "Needs Claude",
      description: "",
      schema: 2,
      view: { x: 0, y: 0, zoom: 1 },
      globals: [],
      blocks: [{
        id: "b1",
        title: "Extract",
        instruction: "",
        position: { x: 360, y: 80 },
        backend: "anthropic:claude-opus-5-5",
        llms: { extract: "anthropic:claude-opus-5-5", fast: "local:not-downloaded" },
        components: [{ name: "main.js", kind: "script", content: 'return [await api.llm({ prompt: "via extract", use: "extract" }), await api.llm({ prompt: "via fast", use: "fast" })];' }],
      }],
      edges: [],
    },
  };
  const wf = await importOnList(context, list, { name: "needs.workflow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) });
  await wf.setViewportSize({ width: 1400, height: 900 });

  // The check opens by itself and says what each backend needs and where it is used.
  const dialog = wf.getByRole("dialog", { name: "LLM backends this app needs" });
  await expect(dialog).toBeVisible();
  const claude = dialog.locator('[data-backend="anthropic:claude-opus-5-5"]');
  await expect(claude).toContainText("Anthropic is off");
  await expect(claude).toContainText('Block "Extract" · backend; Block "Extract" · role extract');
  await expect(claude.getByRole("button", { name: "Turn on Anthropic" })).toBeVisible();
  const local = dialog.locator('[data-backend="local:not-downloaded"]');
  await expect(local).toContainText("isn't downloaded");
  await expect(local.getByRole("button", { name: "Use Local" })).toBeVisible();

  // Refuse: the workflow is rewritten to defaults.
  await dialog.getByRole("button", { name: "Use defaults for the rest" }).click();
  await expect(dialog).toHaveCount(0);
  await wf.locator(".wf-block").first().click();
  await tab(wf, "Components");
  await expect(wf.getByLabel("Backend", { exact: true })).toHaveValue("");
  await expect(wf.getByLabel("LLM for role fast")).toHaveValue("local");
  const extract = await wf.getByLabel("LLM for role extract").inputValue();
  expect(extract).toMatch(/^local/);
  await expect(wf.locator(".wf-backend-banner")).toBeHidden();

  // Its code runs on them once scripts are allowed.
  await tab(wf, "Run");
  await wf.getByRole("button", { name: "Allow scripts" }).click();
  await wf.getByRole("button", { name: "Run block" }).click();
  await expect(wf.locator(".wf-run").first()).toContainText("via extract");
  await expect(wf.locator(".wf-run").first()).toContainText("via fast");

  // Reviewed: opening it again (once saved) shows no dialog and no banner.
  await expect(wf.locator(".wf-head [role=status]").first()).toHaveText("Saved");
  await wf.reload();
  await expect(wf.locator(".wf-block")).toHaveCount(1);
  await wf.waitForTimeout(600);
  await expect(wf.getByRole("dialog")).toHaveCount(0);
  await expect(wf.locator(".wf-backend-banner")).toBeHidden();

  // A block file asks only about that block's backends; Close keeps them and leaves the banner.
  const block = {
    format: "agent-browser-toolkit/workflow-block",
    version: 2,
    exportedAt: new Date().toISOString(),
    summary: "",
    requires: { backends: ["openai:gpt-6-luna"], tools: [] },
    block: { id: "x", title: "Writer", instruction: "", position: { x: 700, y: 80 }, llms: { write: "openai:gpt-6-luna" }, components: [] },
    globals: [],
  };
  await wf.locator(".wf-head input[type=file]").setInputFiles({ name: "writer.block.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(block)) });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".wf-bc-row")).toHaveCount(1);
  await expect(dialog.locator('[data-backend="openai:gpt-6-luna"]')).toContainText('Block "Writer" · role write');
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(wf.locator(".wf-backend-banner")).toContainText("1 LLM backend this app uses isn't ready");
  await wf.locator(".wf-backend-banner").click();
  await expect(dialog.locator('[data-backend="openai:gpt-6-luna"]')).toContainText("OpenAI is off");
});

test("Chat tab: run and restart a block, its error and log stay, and Ask to fix puts them in the message box", async ({ context, sw }) => {
  const { canvas } = await newWorkflow(context, new URL(sw.url()).host);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await addComponent(canvas, "main.js", "script", 'api.log("before it breaks"); undefinedThing();');
  await tab(canvas, "Chat");
  await expect(canvas.locator(".wf-tabs").getByRole("tab")).toHaveText(["Chat", "Components", "Data", "Modules", "Skills", "App", "Tools"]);
  await canvas.getByRole("button", { name: "Run block" }).click();
  const problem = canvas.getByRole("group", { name: "Errors" });
  await expect(problem).toContainText("undefinedThing is not defined");
  await problem.getByRole("button", { name: "Ask to fix" }).click();
  const box = canvas.getByLabel("Message", { exact: true });
  await expect(box).toHaveValue(/fails when I run it[\s\S]*undefinedThing is not defined[\s\S]*Log:\n[\s\S]*before it breaks/);
  // Nothing is sent by itself.
  await expect(canvas.locator(".pg-user")).toHaveCount(0);
  await problem.getByRole("button", { name: "Dismiss" }).click();
  await expect(problem).toHaveCount(0);
  await tab(canvas, "Run");
  await expect(canvas.locator(".wf-run-log")).toContainText("before it breaks");
  // It fails again: shown again.
  await canvas.getByRole("button", { name: "Run block" }).click();
  await expect(problem).toBeVisible();

  // A live block: started, restarted with new code, stopped.
  await say(canvas, '/tool block_update {"block":"1","mode":"live"}');
  await say(canvas, '/tool component_write {"scope":"1","name":"main.js","kind":"script","content":"api.log(\\"version one\\");"}');
  await canvas.getByRole("button", { name: "Start block" }).click();
  await expect(canvas.locator(".wf-run-log")).toContainText("version one");
  await expect(problem).toHaveCount(0);
  await say(canvas, '/tool component_write {"scope":"1","name":"main.js","kind":"script","content":"api.log(\\"version two\\");"}');
  await canvas.getByRole("button", { name: "Restart block" }).click();
  await expect(canvas.locator(".wf-run-log")).toContainText("version two");
  await expect(canvas.locator(".wf-run-log")).not.toContainText("version one");
  await canvas.getByRole("button", { name: "Stop block" }).click();
  await expect(canvas.getByRole("button", { name: "Start block" })).toBeVisible();
});
