// A local agent's own chat: the Agent side of an app's chat in Build (its files, the sandbox, Undo) and of Chat, with the real helper and its MCP server. The fake agent calls the tools a message names:
// "CALL <tool> <json>" per line; its answer holds each result as RESULT<…>.

import type { Page } from "@playwright/test";
import { expect, test, type Setup } from "./agent-fixtures";
import { PAGE } from "./fixtures";

const call = (tool: string, args: object) => `CALL ${tool} ${JSON.stringify(args)}`;
const MAIN = [
  { path: "blocks/main/block.json", content: '{ "title": "Main", "mode": "live" }' },
  { path: "blocks/main/index.html", content: '<button id="go">Go</button><p id="out">ready</p><script src="app.js"></script>' },
  { path: "blocks/main/app.js", content: 'const go = document.getElementById("go");\ngo.onclick = () => { count(); };\n' },
];

async function ready(x: Setup) {
  await x.installHelper();
  const page = await x.context.newPage();
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.goto(`chrome-extension://${x.id}/ui/workflows.html`);
  await page.evaluate(() => chrome.runtime.sendMessage({ type: "agents:check" }));
  return page;
}

/** A new app's canvas, with its chat on the Agent side. */
async function newApp(list: Page) {
  const [page] = await Promise.all([list.context().waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await agentSide(page);
  return page;
}

async function agentSide(page: Page) {
  await page.getByRole("group", { name: "Chat with" }).getByRole("button", { name: "Agent", exact: true }).click();
  await expect(page.getByLabel("Agent", { exact: true })).toHaveValue("grok-cli");
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
}

const box = (page: Page) => page.locator(".pg-composer textarea:visible");
const replies = (page: Page) => page.locator(".pg-assistant:visible");

/** Sends a message and waits for the turn to end; returns the reply's text. */
async function say(page: Page, ...lines: string[]) {
  const before = await replies(page).count();
  await box(page).fill(lines.join("\n"));
  await box(page).press("Enter");
  // The new reply, not the Stop button: a short turn can end before Stop is looked for.
  await expect(replies(page)).toHaveCount(before + 1);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0, { timeout: 30_000 });
  return (await replies(page).last().textContent())!;
}

test("builds an app: edits, runs it, reads the error, fixes it; the canvas follows; Undo", async ({ x }) => {
  const page = await newApp(await ready(x));
  const first = await say(page, call("list_files", {}), call("write_files", { files: MAIN }), call("run_app", { block: "main" }), call("app_action", { action: "click", target: "Go" }));
  expect(first).toContain("app.json (");
  expect(first).toContain("Saved: blocks/main/block.json");
  expect(first).toContain('button#go');
  // The error names the file and line.
  expect(first).toMatch(/New errors:[\s\S]*count is not defined[\s\S]*app\.js/);

  // The canvas beside the chat follows.
  await expect(page.locator(".wf-node")).toContainText(["Main"]);

  const second = await say(page,
    call("edit_file", { path: "blocks/main/app.js", old_text: "count();", new_text: 'document.getElementById("out").textContent = "clicked";' }),
    call("run_app", { block: "main" }), call("app_action", { action: "click", target: "#go" }), call("app_action", { action: "text", target: "#out" }));
  expect(second).toContain("Errors: none");
  expect(second).toContain("RESULT<clicked>");
  // The preview shows the running app, and the card what changed.
  await expect(page.locator(".ag-preview[open] iframe")).toBeVisible();
  await expect(page.locator(".ag-diff").last()).toContainText('+ go.onclick = () => { document.getElementById("out")');

  await page.getByRole("button", { name: "Undo last turn" }).click();
  await expect(page.locator(".pg-notice")).toContainText("Undid the agent's changes");
  expect(await say(page, call("read_file", { path: "blocks/main/app.js" }))).toContain("count();");
  await page.getByRole("button", { name: "Undo last turn" }).click();
  await expect(page.locator(".pg-notice")).toHaveCount(2);
  expect(await say(page, call("list_files", {}))).not.toContain("blocks/main");
  await expect(page.getByRole("button", { name: "Undo last turn" })).toBeDisabled();
});

test("tests run; AI calls are real; tabs ask first, and stopping declines the question", async ({ x }) => {
  const page = await newApp(await ready(x));
  const main = [
    { path: "blocks/main/block.json", content: '{ "title": "Main", "mode": "once" }' },
    { path: "blocks/main/main.js", content: 'const say = await api.llm("hi there");\nif (api.input?.tab) await api.tabs.open("http://localhost:8790/index.html");\nreturn say;' },
    { path: "blocks/main/main.test.js", content: 'test("answers", async (t) => {\n  t.mock.llm(["mocked"]);\n  await t.block();\n  expect(await t.done()).toBe("mocked");\n});' },
  ];
  const text = await say(page, call("write_files", { files: main }), call("run_app", { block: "main" }), call("app_action", { action: "wait_done" }), call("run_tests", {}));
  // The echo model, not a fake.
  expect(text).toMatch(/Echo #1: hi there/);
  expect(text).toContain('"passed": 1');
  const faked = await say(page, call("run_app", { block: "main", input: { tab: true } }), call("app_action", { action: "status" }));
  expect(faked).toContain('Call run_app with real: ["tabs"]');

  const tabs = () => x.context.pages().length;
  const before = tabs();
  await box(page).fill(call("run_app", { block: "main", input: { tab: true }, real: ["tabs"] }));
  await box(page).press("Enter");
  const ask = page.getByRole("group", { name: "Question" });
  await expect(ask).toContainText("open and use browser tabs for real");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(ask).toContainText("Denied.");
  await expect(replies(page).last()).toContainText("Stopped");
  expect(tabs()).toBe(before);

  // The chat goes on after Stop.
  expect(await say(page, "hello again")).toContain("prompt<hello again>");
});

test("a tool of the agent's own stops it, and the next message starts it again with the conversation", async ({ x }) => {
  const page = await newApp(await ready(x));
  expect(await say(page, "remember BANANA")).toContain("prompt 1");
  expect(await say(page, "TOOL")).toContain("tool of its own");
  const again = await say(page, "still there?");
  expect(again).toMatch(/\[User\]\s*remember BANANA/);
  expect(again).toContain("still there?");
});

test("one agent chat per app; an imported app must be allowed first; the prompt is shown", async ({ x }) => {
  const page = await newApp(await ready(x));
  await page.locator(".ag-context > summary").click();
  await expect(page.locator(".ag-told")).toContainText("Its tools (8): list_files, read_file");
  await expect(page.locator(".ag-told pre")).toContainText("browser__list_files");
  const other = await x.context.newPage();
  await other.goto(page.url());
  await expect(other.getByText("Another page already has an agent chat for this app")).toBeVisible();
  await page.evaluate(async () => {
    const id = new URLSearchParams(location.search).get("id")!;
    const db = await new Promise<IDBDatabase>((r) => { const q = indexedDB.open("local-llm-workflows"); q.onsuccess = () => r(q.result); });
    const s = db.transaction("workflows", "readwrite").objectStore("workflows");
    await new Promise<void>((r) => { const g = s.get(id); g.onsuccess = () => { s.put({ ...g.result, untrusted: true }).onsuccess = () => r(); }; });
    db.close();
  });
  await page.reload();
  await expect(page.getByText("its scripts aren't allowed yet")).toBeVisible();
});

test("Build's chat: Model and Agent keep their conversations; the preview survives other tabs; the agent hears of the selected block", async ({ x }) => {
  const page = await newApp(await ready(x));
  const side = (name: string) => page.getByRole("group", { name: "Chat with" }).getByRole("button", { name, exact: true }).click();
  await say(page, call("write_files", { files: MAIN }), call("run_app", { block: "main" }));
  const frame = page.locator(".ag-preview[open] iframe");
  const src = await frame.elementHandle();
  await side("Model");
  await expect(replies(page)).toHaveCount(0);
  await expect(page.getByLabel("Chat backend and model")).toBeVisible();
  await box(page).fill("to the model");
  await box(page).press("Enter");
  await expect(replies(page).last()).toContainText("to the model");
  // The agent's preview goes on while another side or tab is shown.
  await page.getByRole("tab", { name: "Data" }).click();
  await expect(page.locator(".wf-chat-tab")).toHaveCSS("visibility", "hidden");
  await page.getByRole("tab", { name: "Chat" }).click();
  await side("Agent");
  await expect(replies(page)).toHaveCount(1);
  await expect(frame).toBeVisible();
  expect(await src!.evaluate((f: HTMLIFrameElement) => f.isConnected)).toBe(true);
  expect(await say(page, call("app_action", { action: "status" }))).toContain("running (live)");
  await page.locator(".wf-node").getByText("Main", { exact: true }).first().click();
  expect(await say(page, "what is this?")).toContain('the block "Main" selected');
  // The side used last is shown after a reload.
  await page.reload();
  await expect(page.getByLabel("Agent", { exact: true })).toHaveValue("grok-cli");
});

test("the preview shows the block or component the user picks, apart from the agent's run", async ({ x }) => {
  const page = await newApp(await ready(x));
  await say(page, call("write_files", { files: [...MAIN,
    { path: "blocks/calc/block.json", content: '{ "title": "Calc", "mode": "once" }' },
    { path: "blocks/calc/main.js", content: 'api.log("adding");\nreturn 40 + 2;' },
    { path: "globals/card.html", content: '<link rel="stylesheet" href="look.css"><p id="card">A card</p>' },
    { path: "globals/look.css", content: "#card { color: rgb(1, 2, 3); }" },
  ] }), call("run_app", { block: "main" }));
  const pick = page.getByLabel("Show in the preview");
  const views = page.locator(".ag-preview-view");
  const inner = (i: number) => views.nth(i).frameLocator("iframe").frameLocator("iframe");
  const status = page.locator(".ag-preview-status");
  await expect(pick.locator("option").first()).toHaveText("What the agent runs: Main");
  await expect(pick.locator("optgroup")).toHaveCount(4);

  // A block of its own frame: its error shows, and the agent's run goes on.
  await pick.selectOption({ label: "Main" });
  await inner(1).locator("#go").click();
  await expect(status).toContainText("count is not defined");
  expect(await say(page, call("app_action", { action: "status" }))).toMatch(/running \(live\)[\s\S]*Errors: none/);
  await expect(views.nth(1)).toBeVisible();
  await expect(views.nth(0)).toHaveCSS("visibility", "hidden");

  // Code without a UI: its output and log.
  await pick.selectOption({ label: "Calc" });
  await expect(status).toContainText("Finished. Output: 42");
  await expect(status).toContainText("adding");

  // An html component as a page or as code; other components as text that follows the app.
  await pick.selectOption({ label: "card.html" });
  await expect(inner(1).locator("#card")).toHaveCSS("color", "rgb(1, 2, 3)");
  await say(page, call("write_files", { files: [{ path: "globals/look.css", content: "#card { color: rgb(4, 5, 6); }" }] }));
  await page.getByRole("button", { name: "Reload (changed)" }).click();
  await expect(inner(1).locator("#card")).toHaveCSS("color", "rgb(4, 5, 6)");
  await page.getByRole("button", { name: "Show code" }).click();
  await expect(page.getByLabel("Component content")).toContainText('<p id="card">');
  await pick.selectOption({ label: "look.css" });
  await expect(page.getByLabel("Component content")).toContainText("rgb(4, 5, 6)");
  await say(page, call("write_files", { files: [{ path: "globals/look.css", content: "/* new */" }] }));
  await expect(page.getByLabel("Component content")).toHaveText("/* new */");
  // A component that is gone: back to the agent's run, still there.
  await say(page, call("write_files", { files: [{ path: "globals/look.css", delete: true }] }));
  await expect(pick).toHaveValue("agent");
  await expect(inner(0).locator("#out")).toHaveText("ready");
});

test("Chat's Agent side: only enabled tools, Ask first asks, and each side keeps its conversation", async ({ x }) => {
  const page = await ready(x);
  await page.goto(`chrome-extension://${x.id}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((r) => { const q = indexedDB.open("local-llm-tools"); q.onsuccess = () => r(q.result); });
    const s = db.transaction("tools", "readwrite").objectStore("tools");
    const tool = (name: string, enabled: boolean, confirm: boolean) => s.put({ name, description: `Tool ${name}`, inputSchema: { type: "object", properties: {} }, kind: "custom", group: "custom", code: `return "${name} ran"`, enabled, confirm, updatedAt: 1 });
    tool("free_tool", true, false);
    tool("ask_tool", true, true);
    await new Promise((r) => (tool("off_tool", false, false).onsuccess = r));
    db.close();
  });
  await page.reload();
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  await box(page).fill("to the model");
  await box(page).press("Enter");
  await expect(replies(page).last()).toContainText("Echo #1: to the model");

  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await expect(replies(page)).toHaveCount(0);
  await page.locator(".ag-context > summary").click();
  await expect(page.locator(".ag-told")).toContainText("ask_tool");
  await expect(page.locator(".ag-told")).not.toContainText("off_tool");
  await expect(page.locator(".ag-told")).not.toContainText("write_files");
  expect(await say(page, call("free_tool", {}))).toContain("RESULT<free_tool ran>");
  for (const [button, result] of [["Run", "RESULT<ask_tool ran>"], ["Deny", "The user declined"]]) {
    await box(page).fill(call("ask_tool", {}));
    await box(page).press("Enter");
    await page.getByRole("button", { name: button, exact: true }).click();
    await expect(replies(page).last()).toContainText(result);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Model", exact: true }).click();
  await expect(replies(page)).toHaveCount(1);
  await expect(replies(page).last()).toContainText("Echo #1: to the model");
  // Antigravity has only its own chat: no backend picker lists it.
  await expect(page.locator("select[aria-label='Backend'] option[value^='antigravity']")).toHaveCount(0);
});

test("no other page can open the port, and no website or page block", async ({ x }) => {
  const page = await ready(x);
  const tryPort = (p: Page) => p.evaluate((id) => new Promise<string>((resolve) => {
    if (!(globalThis as any).chrome?.runtime?.connect) return resolve("no access");
    const port = chrome.runtime.connect(id, { name: "agent-chat" });
    port.onDisconnect.addListener(() => resolve("refused"));
    port.onMessage.addListener((m: { type: string }) => resolve(m.type));
    port.postMessage({ type: "chat-open", id: `t${Math.random()}`, agent: "grok-cli", system: "s", tools: [] });
  }), x.id);
  for (const name of ["playground", "workflow"]) {
    await page.goto(`chrome-extension://${x.id}/ui/${name}.html`);
    expect(await tryPort(page), name).toBe("chat-opened");
  }
  for (const name of ["options", "workflows", "page-block"]) {
    await page.goto(`chrome-extension://${x.id}/ui/${name}.html`);
    expect(await tryPort(page), name).toBe("refused");
  }
  await page.goto(PAGE);
  expect(await tryPort(page)).toMatch(/no access|refused/);
});
