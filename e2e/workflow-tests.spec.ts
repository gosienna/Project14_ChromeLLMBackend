import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Workflow tests (run_tests): the LLM writes *.test.js components and runs them; every failure
// comes back with the component, line and source line. Echo engine: "/tool <name> <json>" calls a tool.

async function newWorkflow(context: BrowserContext, extId: string): Promise<Page> {
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New app" }).click()]);
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await expect(canvas.locator(".wf-canvas")).toBeVisible();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  return canvas;
}

async function say(page: Page, text: string) {
  const message = page.getByLabel("Message", { exact: true });
  await message.fill(text);
  await message.press("Enter");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
}

const write = (page: Page, name: string, kind: string, content: string) => say(page, `/tool component_write ${JSON.stringify({ name, kind, content })}`);

async function lastResult(page: Page): Promise<any> {
  const text = (await page.locator(".pg-tool-result").last().textContent())!;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function runTests(page: Page, args: Record<string, unknown> = {}) {
  await say(page, `/tool run_tests ${JSON.stringify(args)}`);
  return lastResult(page);
}

const APP_HTML = `<!doctype html><html><body>
<form id="f"><input id="item" placeholder="Item"><button id="add">Add</button></form>
<ul id="list"></ul>
<p id="note"></p>
<script src="app.js"></script>
</body></html>`;

const APP_JS = `const items = [];
document.getElementById("f").onsubmit = async (e) => {
  e.preventDefault();
  const v = document.getElementById("item").value;
  if (v === "crash") {
    const empty = null;
    empty.push(v);
  }
  items.push(v);
  document.getElementById("list").innerHTML = items.map((i) => "<li>" + i + "</li>").join("");
  await api.data.set("items", items);
  document.getElementById("note").textContent = await api.llm("Say something about " + v);
};`;

test("run_tests drives a UI block with faked calls and maps failures to their lines", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const canvas = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await write(canvas, "index.html", "html", APP_HTML);
  await write(canvas, "app.js", "script", APP_JS);
  await write(canvas, "app.test.js", "script", `test("adds an item", async (t) => {
  t.mock.llm({ milk: "Milk is white" });
  await t.block();
  await t.type("#item", "milk");
  await t.click("#add");
  await t.waitFor({ text: "Milk is white" });
  expect(await t.text("#list")).toContain("milk");
  expect(await t.writes.data("items")).toEqual(["milk"]);
  expect((await t.calls("llm")).length).toBe(1);
  expect(await t.outline("#f")).toContain("input#item");
});`);

  let r = await runTests(canvas);
  expect(r).toMatchObject({ passed: 1, failed: 0, total: 1 });
  // Writes were faked: the real workflow has no "items" dataset.
  await say(canvas, "/tool workflow_get {}");
  expect(JSON.stringify(await lastResult(canvas))).not.toContain('"items"');

  // A failing assertion points at the test file's line.
  await write(canvas, "app.test.js", "script", `test("wrong text", async (t) => {
  t.mock.llm(["ok"]);
  await t.block();
  expect(await t.text("#list")).toBe("something");
});`);
  r = await runTests(canvas);
  expect(r.results[0].status).toBe("fail");
  expect(r.results[0].error).toContain('expected "" to be "something"');
  expect(r.results[0].error).toContain('at app.test.js line 4:');

  // An error in the app's own script fails the test with the app's line.
  await write(canvas, "app.test.js", "script", `test("crash", async (t) => {
  await t.block();
  await t.type("#item", "crash");
  await t.press("Enter", "#item");
  await new Promise((r) => setTimeout(r, 100));
});`);
  r = await runTests(canvas);
  expect(r.results[0].status).toBe("fail");
  expect(r.results[0].appErrors.join("\n")).toContain("at app.js line 7:11: empty.push(v);");

  // A selector miss says what is on the page; api.llm without a mock says how to mock it.
  await write(canvas, "app.test.js", "script", `test("miss", async (t) => {
  await t.block();
  await t.click("#nope");
});
test("no mock", async (t) => {
  await t.block();
  await t.type("#item", "tea");
  await t.click("#add");
  await new Promise((r) => setTimeout(r, 200));
});`);
  r = await runTests(canvas);
  expect(r.results[0].error).toContain('No element matches "#nope" (on the page: input#item');
  expect(r.results[1].appErrors.join("\n")).toContain("no reply is mocked");
  // The failed call is in the logs too, as it would be if the app had caught it.
  expect(r.results[1].logs.join("\n")).toContain("error: api.llm: api.llm was called but no reply is mocked");

  // block_preview reports load errors with their location too.
  await write(canvas, "app.js", "script", "const a = 1;\nundefinedThing();");
  const message = canvas.getByLabel("Message", { exact: true });
  await message.fill("/tool block_preview {}");
  await message.press("Enter");
  // block_preview shows the App tab, with the located error.
  await expect(canvas.locator(".wf-frame-box:not(.wf-frame-hidden)")).toBeVisible();
  await expect(canvas.locator(".wf-app .wf-run-error")).toContainText("at app.js line 2:1: undefinedThing();");
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
  expect(await lastResult(canvas)).toContain("at app.js line 2:1: undefinedThing();");
});

test("run_tests runs block scripts with mocked replies, and real calls ask first", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const canvas = await newWorkflow(context, extId);
  await canvas.getByRole("button", { name: "+ Block" }).click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await write(canvas, "main.js", "script", `const reply = await api.llm("Summarize: " + api.input);\nawait api.vars.set("last", reply);\nreturn { summary: reply.trim() };`);
  await write(canvas, "block.test.js", "script", `test("summarizes", async (t) => {
  t.mock.llm(["  short  "]);
  await t.block({ input: "long text" });
  expect(await t.done()).toEqual({ summary: "short" });
  expect(await t.writes.vars("last")).toBe("  short  ");
});
test("needs a mock", async (t) => {
  await t.block({ input: "x" });
  await t.done();
});`);
  let r = await runTests(canvas);
  expect(r.results.map((x: { status: string }) => x.status)).toEqual(["pass", "error"]);
  expect(r.results[1].error).toContain("no reply is mocked");
  expect(r.results[1].error).toContain("at main.js line 1:");
  expect(r.results[1].error).toContain("at block.test.js line 9:");
  // The test file is never what the block runs.
  await say(canvas, "/tool workflow_get {}");
  expect((await lastResult(canvas)).blocks[0].runs).toBe("main.js");

  // A live block: set its input, its watcher writes the output.
  await say(canvas, '/tool block_create {"title":"Upper","mode":"live"}');
  await say(canvas, `/tool component_write ${JSON.stringify({ scope: "Upper", name: "main.js", kind: "script", content: 'api.vars.watch("text", (t) => api.out("upper", String(t ?? "").toUpperCase()));' })}`);
  await say(canvas, `/tool component_write ${JSON.stringify({ scope: "Upper", name: "upper.test.js", kind: "script", content: 'test("upper-cases", async (t) => {\n  await t.block();\n  await t.setInput("text", "abc");\n  await t.wait(50);\n  expect(await t.output("upper")).toBe("ABC");\n});' })}`);
  r = await runTests(canvas, { scope: "Upper" });
  expect(r).toMatchObject({ passed: 1, total: 1 });
  await canvas.locator(".wf-block").first().click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();

  // Real calls ask in the Chat tab.
  await write(canvas, "block.test.js", "script", `test("live", async (t) => {
  await t.real("llm");
  await t.block({ input: "hello" });
  expect((await t.done()).summary).toContain("Echo");
});`);
  const message = canvas.getByLabel("Message", { exact: true });
  await message.fill("/tool run_tests {}");
  await message.press("Enter");
  const ask = canvas.locator(".wf-confirms .warn");
  await expect(ask).toContainText("A test wants to make");
  await ask.getByRole("button", { name: "Run" }).click();
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
  r = await lastResult(canvas);
  expect(r).toMatchObject({ passed: 1, total: 1 });

  // The last report is under the Chat tab's Log.
  await canvas.locator(".wf-tabs").getByRole("tab", { name: "Chat" }).click();
  await canvas.locator(".wf-run-toggle").click();
  await expect(canvas.locator(".wf-tests")).toContainText("1/1 passed");
  await expect(canvas.locator(".wf-tests").getByRole("button", { name: "Run tests (1)" })).toBeVisible();
});
