import { readFile } from "node:fs/promises";
import type { BrowserContext, Page } from "@playwright/test";
import { expect, PAGE, test } from "./fixtures";

// Workflow mode with the echo engine ("Echo #N: <text>"; "/tool <name> <json>" calls a tool).

async function newWorkflow(context: BrowserContext, extId: string): Promise<{ list: Page; canvas: Page }> {
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  await expect(list.locator("h1")).toHaveText("Workflows");
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New workflow" }).click()]);
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await expect(canvas.locator(".wf-canvas")).toBeVisible();
  await expect(canvas.locator(".wf-global")).toContainText("Global");
  return { list, canvas };
}

async function say(page: Page, text: string) {
  const message = page.getByLabel("Message", { exact: true });
  await message.fill(text);
  await message.press("Enter");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
}

async function tab(page: Page, name: string) {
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

test("build, run, preview, export and import a workflow", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { list, canvas } = await newWorkflow(context, extId);

  // The model writes a global stylesheet through the workflow tools.
  await say(canvas, '/tool component_write {"name":"style.css","kind":"css","content":"h1 { color: rgb(255, 0, 0); }"}');
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
  await expect(canvas.locator(".wf-global")).toContainText("style.css");

  // Step 1, by hand: calls the LLM and stores a dataset.
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await expect(canvas.locator(".wf-step")).toHaveCount(1);
  await addComponent(canvas, "main", "script", 'api.log("calling"); const r = await api.llm("hello"); await api.data.set("result", { r }); return r;');
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run step" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText("Echo #1: hello");
  await expect(canvas.locator(".wf-step").first()).toContainText("result");

  // Step 2, by the model in the step's chat: uses step 1's output.
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await expect(canvas.locator(".wf-step")).toHaveCount(2);
  await tab(canvas, "Chat");
  await say(canvas, '/tool component_write {"name":"main","kind":"script","content":"return \\"got \\" + api.input;"}');
  await expect(canvas.locator(".wf-step").nth(1)).toContainText("main");
  await say(canvas, '/tool component_write {"name":"index.html","kind":"html","content":"<link rel=\\"stylesheet\\" href=\\"style.css\\"><h1 id=\\"t\\">App</h1><script src=\\"app.js\\"></script>"}');
  // Step 2 has its own index.html, so it's an app step: running it shows the app, which ends it.
  await say(canvas, '/tool component_write {"name":"app.js","kind":"script","content":"workflowApi.llm(\\"x\\").then((t) => { document.getElementById(\\"t\\").textContent = t; const s = workflowApi.step.current(); if (s) workflowApi.step.done(s.input); });"}');

  // Run the whole workflow: step 2 receives step 1's output.
  await canvas.locator(".wf-head").getByRole("button", { name: "Run workflow" }).click();
  await expect(canvas.locator(".wf-step").nth(1)).toContainText("ok");
  await tab(canvas, "Run");
  await expect(canvas.locator(".wf-run").first()).toContainText("got Echo #1: hello");

  // The app renders in the sandbox with the global CSS and reaches the LLM.
  await canvas.locator(".wf-step").nth(1).getByRole("button", { name: "App" }).click();
  const heading = canvas.frameLocator(".wf-app-frame").frameLocator("#app").locator("h1");
  await expect(heading).toHaveText("Echo #1: x");
  await expect(heading).toHaveCSS("color", "rgb(255, 0, 0)");

  // Export, then import a copy from the list.
  const [download] = await Promise.all([canvas.waitForEvent("download"), canvas.locator(".wf-head").getByRole("button", { name: "Export" }).click()]);
  expect(download.suggestedFilename()).toBe("untitled-workflow.workflow.json");
  const file = JSON.parse(await readFile((await download.path())!, "utf8"));
  expect(file.format).toBe("agent-browser-toolkit/workflow");
  expect(file.summary).toContain("## Steps (run order)");
  expect(JSON.stringify(file)).not.toContain("lastRun");
  await list.locator('input[type="file"]').setInputFiles((await download.path())!);
  await expect(list.locator('[role="status"]')).toContainText("Imported");
  await expect(list.locator(".wf-card")).toHaveCount(2);
  // The canvas may save again after the import, so find the copy by its badge, not its place.
  const imported = list.locator(".wf-card", { hasText: "scripts not allowed yet" });
  await expect(imported).toHaveCount(1);

  // An imported workflow doesn't run until scripts are allowed.
  const [copy] = await Promise.all([context.waitForEvent("page"), imported.getByRole("button", { name: "Open" }).click()]);
  await copy.locator(".wf-step").first().click();
  await tab(copy, "Run");
  await expect(copy.locator(".warn")).toContainText("Allow scripts");
  await expect(copy.getByRole("button", { name: "Run step" })).toBeDisabled();
  await copy.getByRole("button", { name: "Allow scripts" }).click();
  await expect(copy.getByRole("button", { name: "Run step" })).toBeEnabled();
});

test("export one step and import it into another workflow", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { list, canvas } = await newWorkflow(context, extId);
  await say(canvas, '/tool component_write {"name":"style.css","kind":"css","content":"h1 { color: red; }"}');
  await expect(canvas.locator(".wf-global")).toContainText("style.css");
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await addComponent(canvas, "main", "script", 'return "from the step";');

  const [download] = await Promise.all([canvas.waitForEvent("download"), canvas.getByRole("button", { name: "Export step" }).click()]);
  expect(download.suggestedFilename()).toBe("step-1.step.json");
  const file = JSON.parse(await readFile((await download.path())!, "utf8"));
  expect(file.format).toBe("agent-browser-toolkit/workflow-step");
  expect(file.globals.map((c: { name: string }) => c.name)).toEqual(["style.css"]);

  // A step file isn't a workflow file.
  await list.locator('input[type="file"]').setInputFiles((await download.path())!);
  await expect(list.locator('[role="status"]')).toContainText("step file");

  // Import into a second workflow that already allows its scripts: it locks again.
  const [other] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New workflow" }).click()]);
  await other.setViewportSize({ width: 1400, height: 900 });
  await other.getByRole("button", { name: "+ Step" }).click();
  await expect(other.locator(".wf-step")).toHaveCount(1);
  await other.locator(".wf-head input[type=file]").setInputFiles((await download.path())!);
  await expect(other.locator(".wf-step")).toHaveCount(2);
  await expect(other.locator(".wf-global")).toContainText("style.css");
  await tab(other, "Run");
  await expect(other.locator(".warn")).toContainText("Allow scripts");
  await expect(other.getByRole("button", { name: "Run step" })).toBeDisabled();
  await other.getByRole("button", { name: "Allow scripts" }).click();
  await other.getByRole("button", { name: "Run step" }).click();
  await expect(other.locator(".wf-run").first()).toContainText("from the step");
});

test("a step opens its start URL in a new tab and browser tools act on it", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await enableTools(canvas, ["read_page"]);
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await tab(canvas, "Components");
  const url = canvas.getByLabel("Start URL");
  await url.fill(PAGE);
  await url.press("Tab");
  await addComponent(canvas, "main", "script", 'const tab = await api.tabs.current(); const text = await api.tool("read_page", {}); return { tab, text };');
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run step" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText("test page");
  expect(context.pages().some((p) => p.url() === PAGE)).toBe(true);
});

test("auto-run lets a workflow's scripts call “Ask first” tools without the prompt", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await enableTools(canvas, ["read_page"], true);
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await tab(canvas, "Components");
  const url = canvas.getByLabel("Start URL");
  await url.fill(PAGE);
  await url.press("Tab");
  await addComponent(canvas, "main", "script", 'return await api.tool("read_page", {});');
  await tab(canvas, "Run");
  const auto = canvas.getByLabel(/Auto-run/);
  await expect(auto).not.toBeChecked();
  await canvas.getByRole("button", { name: "Run step" }).click();
  const prompt = canvas.locator(".wf-confirms .warn");
  await expect(prompt).toContainText("read_page");
  await prompt.getByRole("button", { name: "Deny" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText("declined");

  await auto.check();
  await canvas.getByRole("button", { name: "Run step" }).click();
  await expect(canvas.locator(".wf-run").first()).toContainText("test page");
  await expect(prompt).toHaveCount(0);
  await expect(canvas.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  await canvas.reload();
  await tab(canvas, "Run");
  await expect(canvas.getByLabel(/Auto-run/)).toBeChecked();
});

test("the workflows list page can't open the LLM port", async ({ context, sw }) => {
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
  await say(canvas, '/tool step_create {"title":"A"}');
  await say(canvas, "two");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("two");
  // The Tools tab lists the built-ins on a first open; toggling one rebuilds the session.
  await tab(canvas, "Tools");
  await expect(canvas.getByLabel("Enable workflow_get")).toBeChecked();
  await canvas.getByLabel("Enable workflow_get").uncheck();
  await tab(canvas, "Chat");
  await say(canvas, "three");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("three");
  // The step's own chat, then back to the workflow's.
  await canvas.locator(".wf-step").first().click();
  await tab(canvas, "Chat");
  await say(canvas, "step one");
  await say(canvas, "step two");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("step two");
  await canvas.locator(".wf-global").click();
  await tab(canvas, "Chat");
  await say(canvas, "four");
  await expect(canvas.locator(".wf-log .pg-assistant").last()).toContainText("four");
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
  await expect(chat.getByRole("button", { name: "Add image" })).toBeVisible();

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

test("step_run from the step's chat reports the error with the script line", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await tab(canvas, "Chat");
  const write = (name: string, content: string) => say(canvas, `/tool component_write ${JSON.stringify({ name, kind: "script", content })}`);
  const run = async () => {
    const message = canvas.getByLabel("Message", { exact: true });
    await message.fill("/tool step_run {}");
    await message.press("Enter");
    await canvas.locator(".pg-toolcall .row:not([hidden])").getByRole("button", { name: "Run" }).click();
    await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
    await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
    return JSON.parse((await canvas.locator(".pg-tool-result").last().textContent())!);
  };
  await write("main", 'api.log("before");\nconst x = null;\nreturn x.foo;');
  let r = await run();
  expect(r.status).toBe("error");
  expect(r.error).toContain("TypeError: Cannot read properties of null");
  expect(r.error).toContain("at main line 3:10: return x.foo;");
  expect(r.logs).toEqual(["before"]);

  // Through a library, and from a failed api call.
  await write("helpers", "function parse(s) {\n  return JSON.parse(s);\n}\nreturn { parse };");
  await write("main", 'const { parse } = await api.lib("helpers");\n\nreturn parse("{bad");');
  r = await run();
  expect(r.error).toContain("at helpers line 2:15: return JSON.parse(s);");
  expect(r.error).toContain('at main line 3:8: return parse("{bad");');
  await write("main", 'return await api.tool("no_such_tool", {});');
  r = await run();
  expect(r.error).toContain("at main line 1:");
  await write("main", "const a = ;");
  r = await run();
  expect(r.error).toContain("(in main)");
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

  // A step script saves a file, reads it back and lists what it sees.
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await addComponent(canvas, "main", "script", `
    const saved = await api.files.save("shot.png", "data:image/png;base64,${PNG_1PX}");
    const blob = await api.files.get("shot.png");
    const url = await api.files.dataUrl("red_dot.png");
    return { saved: saved.scope, size: blob.size, type: blob.type, url: url.slice(0, 22), names: (await api.files.list()).map((f) => f.name) };`);
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run step" }).click();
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
  await addComponent(canvas, "app.js", "script", 'workflowApi.files.dataUrl("shot.png").then((u) => (document.getElementById("pic").src = u));');
  await canvas.locator(".wf-step").first().getByRole("button", { name: "App" }).click();
  const pic = canvas.frameLocator(".wf-app-frame").frameLocator("#app").locator("#pic");
  await expect.poll(() => pic.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);

  // Make the step's file global, then the chat lists and deletes files.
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
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await addComponent(canvas, "main", "script", `
    const blob = await api.files.get("dot.png");
    const a = await api.llm({ prompt: "what is this", images: ["dot.png", "data:image/png;base64,${PNG_1PX}", blob] });
    let err = "";
    try { await api.llm({ prompt: "x", images: [new Blob(["<svg/>"], { type: "image/svg+xml" })] }); } catch (e) { err = e.message; }
    return { a, err };`);
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run step" }).click();
  const run = canvas.locator(".wf-run").first();
  await expect(run).toContainText("Echo #1: what is this [image/png, image/png, image/png]");
  await expect(run).toContainText("not a PNG, JPEG, WebP or GIF image (it is image/svg+xml)");

  await addComponent(canvas, "index.html", "html", '<h1 id="t">…</h1><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", 'workflowApi.llm({ prompt: "seen", images: ["dot.png"] }).then((t) => (document.getElementById("t").textContent = t));');
  await canvas.locator(".wf-step").first().getByRole("button", { name: "App" }).click();
  await expect(canvas.frameLocator(".wf-app-frame").frameLocator("#app").locator("#t")).toHaveText("Echo #1: seen [image/png]");
});

test("variables: the model defines them, scripts update them, dynamic ones reset, the user watches and edits them", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await tab(canvas, "Chat");
  await say(canvas, '/tool var_define {"name":"runs","kind":"persistent","initial":0,"scope":"global","description":"times the step ran"}');
  await say(canvas, '/tool var_define {"name":"g","initial":0,"scope":"global"}');
  await say(canvas, '/tool var_define {"name":"page","initial":1}');
  await expect(canvas.locator(".pg-toolcall").last()).toContainText("done");
  await addComponent(canvas, "main", "script", `
    const runs = (await api.vars.get("runs")) + 1; await api.vars.set("runs", runs);
    const page = (await api.vars.get("page")) + 1; await api.vars.set("page", page);
    const g = (await api.vars.get("g")) + 1; await api.vars.set("g", g);
    await api.vars.set("seen", "yes");
    return { runs, page, g };`);

  const runOnce = async (expected: string) => {
    await tab(canvas, "Run");
    await canvas.getByRole("button", { name: "Run step" }).click();
    await expect(canvas.locator(".wf-run").first()).toContainText(expected);
  };
  // page (dynamic, private) restarts at each run; runs (persistent) and g (global dynamic) keep counting.
  await runOnce('"runs": 1');
  await runOnce('"runs": 2');
  const run = canvas.locator(".wf-run").first();
  await expect(run).toContainText('"page": 2');
  await expect(run).toContainText('"g": 2');
  // Run workflow resets global dynamic variables.
  await canvas.locator(".wf-head").getByRole("button", { name: "Run workflow" }).click();
  await expect(run).toContainText('"runs": 3');
  await expect(run).toContainText('"g": 1');
  await expect(run).toContainText('"page": 2');

  // The Data tab shows them live, with the step's run info; an unknown name became a private dynamic one.
  await tab(canvas, "Data");
  await expect(canvas.locator('.wf-var[data-var="page"]')).toContainText("dynamic");
  await expect(canvas.locator('.wf-var[data-var="seen"]')).toContainText('"yes"');
  await expect(canvas.locator('.wf-inherited .wf-var[data-var="runs"]')).toContainText("3");
  await expect(canvas.locator('[data-info="status"]')).toContainText("ok");
  await expect(canvas.locator('[data-info="output"]')).toContainText('"runs":3');
  await expect(canvas.locator('[data-info="input"]')).toContainText("null");
  // The canvas cards show them.
  await expect(canvas.locator('.wf-step .wf-node-vars [data-var="page"]')).toHaveText("page = 2");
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
  await canvas.locator(".wf-step").first().click();
  await runOnce('"runs": 101');

  // An app reads a variable.
  await addComponent(canvas, "index.html", "html", '<h1 id="t">…</h1><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", 'workflowApi.vars.get("runs").then((v) => (document.getElementById("t").textContent = "runs " + v));');
  await canvas.locator(".wf-step").first().getByRole("button", { name: "App" }).click();
  await expect(canvas.frameLocator(".wf-app-frame").frameLocator("#app").locator("#t")).toHaveText("runs 101");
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
  await expect(ctx.locator(".pg-prompt").first()).toContainText("You help the user build a workflow");
  await ctx.locator("summary", { hasText: /^Tools \(\d+\)/ }).click();
  await expect(ctx.locator(".wf-ctx-tools")).toContainText("workflow_get");
  await expect(ctx.locator("summary", { hasText: "Last request" })).toHaveText("Last request");

  // After a reply: the session's context and the engine's request.
  await say(canvas, "hello");
  await expect(ctx.locator(".wf-ctx-status")).toContainText("session started");
  await expect(ctx.locator("summary", { hasText: "Last request" })).toContainText("(");
  await ctx.locator("summary", { hasText: "Last request" }).click();
  await expect(ctx.locator(".wf-ctx-body").last()).toContainText("hello");

  // The chat adds a step: the session still has the old workflow summary.
  await say(canvas, '/tool step_create {"title":"Added"}');
  await expect(canvas.locator(".wf-step")).toHaveCount(1);
  await expect(ctx.locator(".wf-ctx-status")).toContainText("The workflow changed");
  await expect(ctx.locator("summary", { hasText: "System prompt" })).toContainText("outdated");
  await ctx.getByRole("button", { name: "Refresh context" }).click();
  await expect(ctx.locator(".wf-ctx-status")).toContainText("no session yet");
  await expect(ctx.locator(".pg-prompt").first()).toContainText("Added");

  // The next message starts a session with the current prompt and keeps the conversation.
  await say(canvas, "again");
  await expect(ctx.locator(".wf-ctx-status")).toContainText("4 earlier messages replayed");
  await expect(ctx.locator("summary", { hasText: "System prompt" })).not.toContainText("outdated");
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

test("an app opens in its own tab, per step, and keeps using the workflow's data and the LLM", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  // A global app, and a step with its own app.
  await say(canvas, '/tool component_write {"scope":"global","name":"index.html","kind":"html","content":"<h1>Global app</h1>"}');
  await say(canvas, '/tool step_create {"title":"Viewer"}');
  await say(canvas, '/tool component_write {"scope":"1","name":"index.html","kind":"html","content":"<h1 id=t>…</h1><script src=\\"app.js\\"></script>"}');
  await say(canvas, '/tool component_write {"scope":"1","name":"app.js","kind":"script","content":"(async () => { const r = await workflowApi.llm(\\"tab\\"); await workflowApi.data.set(\\"fromTab\\", { r }); document.getElementById(\\"t\\").textContent = r; })();"}');

  // The step's app, from the App tab's button.
  await canvas.locator(".wf-step").first().getByRole("button", { name: "App" }).click();
  const [appTab] = await Promise.all([context.waitForEvent("page"), canvas.getByRole("button", { name: "Open in new tab" }).click()]);
  await expect(appTab).toHaveURL(/ui\/app\.html\?id=.+&scope=s_/);
  await expect(appTab.frameLocator(".app-tab-frame").frameLocator("#app").locator("h1")).toHaveText(/^Echo #\d+: tab$/);
  await expect(appTab.locator(".app-tab-head")).toContainText("Viewer");
  // What the app saved reaches the canvas.
  await expect(canvas.locator(".wf-step").first()).toContainText("fromTab");

  // The global app, opened by the model.
  await tab(canvas, "Chat");
  const [global] = await Promise.all([context.waitForEvent("page"), say(canvas, '/tool app_open_tab {"scope":"global"}')]);
  await expect(global.frameLocator(".app-tab-frame").frameLocator("#app").locator("h1")).toHaveText("Global app");
});

test("an app step shows its app in the panel, which ends the step with what the user entered", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await enableTools(canvas, ["read_page"]);

  // Step 1: a script prepares the app's input, and its app asks the user.
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await addComponent(canvas, "main", "script", 'return { hint: "pick one" };');
  await canvas.getByLabel("Entry script").selectOption("main");
  await addComponent(canvas, "index.html", "html", '<p id="hint"></p><form><input id="name"><input id="pw" type="password"><button>OK</button></form><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", `
    const hint = document.getElementById("hint");
    const s = workflowApi.step.current();
    if (s) hint.textContent = s.input.hint;
    else workflowApi.tool("read_page", {}).catch((e) => (hint.textContent = "preview: " + e.message));
    document.querySelector("form").onsubmit = async (e) => {
      e.preventDefault();
      const name = document.getElementById("name").value;
      const pw = document.getElementById("pw").value;
      const r = await workflowApi.llm("hi " + name);
      workflowApi.step.done({ name, pwLen: pw.length, r });
    };`);
  await expect(canvas.locator(".wf-step").first()).toContainText("app");

  // Step 2: a plain script that uses the app's output.
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await addComponent(canvas, "main", "script", 'return "got " + api.input.name;');

  // A preview isn't a run: the step-only methods refuse.
  const app = canvas.frameLocator(".wf-app-frame").frameLocator("#app");
  await canvas.locator(".wf-step").first().getByRole("button", { name: "App" }).click();
  await expect(app.locator("#hint")).toContainText("preview: workflowApi.tool works only while the app runs as its step");

  // Run the workflow: step 1 waits for the user in the side panel.
  await canvas.locator(".wf-head").getByRole("button", { name: "Run workflow" }).click();
  await expect(canvas.locator(".wf-step").first()).toContainText("waiting for you");
  await expect(app.locator("#hint")).toHaveText("pick one");
  await expect(canvas.locator(".wf-app-run")).toContainText("Running: Step 1");
  await app.locator("#name").fill("Ada");
  await app.locator("#pw").fill("secret1");
  await app.getByRole("button", { name: "OK" }).click();
  await expect(canvas.locator(".wf-step").nth(1)).toContainText("ok");

  await canvas.locator(".wf-step").nth(1).click();
  await tab(canvas, "Run");
  await expect(canvas.locator(".wf-run").first()).toContainText("got Ada");
  await canvas.locator(".wf-step").first().click();
  const run = canvas.locator(".wf-run").first();
  await expect(run).toContainText('"pwLen": 7');
  await expect(run).toContainText("Echo #1: hi Ada");
  await expect(run).toContainText("app finished");
  await expect(run).not.toContainText("secret1");
});

test("an app step can fail, be cancelled or stopped, and run in its own tab", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const { canvas } = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Step" }).click();
  await addComponent(canvas, "index.html", "html", '<button id="ok">Done</button><button id="no">Fail</button><button id="big">Tab</button><script src="app.js"></script>');
  await addComponent(canvas, "app.js", "script", `
    document.getElementById("ok").onclick = () => workflowApi.step.done("finished in " + (location.ancestorOrigins.length ? "frame" : "?"));
    document.getElementById("no").onclick = () => workflowApi.step.fail("nope");
    document.getElementById("big").onclick = () => workflowApi.step.resize("tab");`);
  const app = canvas.frameLocator(".wf-app-frame").frameLocator("#app");
  const run = canvas.locator(".wf-run").first();
  const runStep = async () => {
    await tab(canvas, "Run");
    await canvas.getByRole("button", { name: "Run step" }).click();
    await expect(canvas.locator(".wf-app-run")).toBeVisible();
  };

  // fail(message) → error.
  await runStep();
  await app.locator("#no").click();
  await tab(canvas, "Run");
  await expect(run).toContainText("nope");
  await expect(canvas.locator(".wf-step").first()).toContainText("error");

  // Cancel → stopped.
  await runStep();
  await canvas.getByRole("button", { name: "Cancel step" }).click();
  await expect(canvas.locator(".wf-step").first()).toContainText("stopped");

  // Stop → stopped.
  await runStep();
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Stop" }).click();
  await expect(canvas.locator(".wf-step").first()).toContainText("stopped");

  // The app moves itself to its own tab; done there ends the step on the canvas and closes the tab.
  await runStep();
  const [appTab] = await Promise.all([context.waitForEvent("page"), app.locator("#big").click()]);
  await expect(appTab).toHaveURL(/ui\/app\.html\?id=.+&scope=s_.+&run=/);
  const inTab = appTab.frameLocator(".app-tab-frame").frameLocator("#app");
  await inTab.locator("#ok").click();
  await expect(canvas.locator(".wf-step").first()).toContainText("ok");
  await expect.poll(() => appTab.isClosed()).toBe(true);
  await tab(canvas, "Run");
  await expect(run).toContainText("finished in frame");

  // appSize "tab" opens it there from the start; closing the tab brings it back to the panel.
  await tab(canvas, "Components");
  await canvas.getByLabel("Where the app opens").selectOption("tab");
  await tab(canvas, "Run");
  const [second] = await Promise.all([context.waitForEvent("page"), canvas.getByRole("button", { name: "Run step" }).click()]);
  await expect(second.frameLocator(".app-tab-frame").frameLocator("#app").locator("#ok")).toBeVisible();
  await second.close();
  await app.locator("#ok").click();
  await expect(canvas.locator(".wf-step").first()).toContainText("ok");

  // appSize "full": the app covers the whole workflow page, without the panel's header and tabs.
  await tab(canvas, "Components");
  await canvas.getByLabel("Where the app opens").selectOption("full");
  await tab(canvas, "Run");
  await canvas.getByRole("button", { name: "Run step" }).click();
  await expect(canvas.locator(".wf-app-run")).toBeVisible();
  await expect(canvas.locator(".wf-tabs")).toBeHidden();
  const viewport = canvas.viewportSize()!;
  await expect.poll(async () => (await canvas.locator(".wf-app-frame").boundingBox())?.height ?? 0).toBeGreaterThan(viewport.height * 0.8);
  expect((await canvas.locator(".wf-app-frame").boundingBox())!.width).toBeGreaterThan(viewport.width * 0.95);
  await app.locator("#ok").click();
  await expect(canvas.locator(".wf-step").first()).toContainText("ok");
  await expect(canvas.locator(".wf-tabs")).toBeVisible();
});
