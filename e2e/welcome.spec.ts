import { expect, test } from "./fixtures";

// The first-run welcome page: a model suggestion for this device, the side panel, adding a workflow.

const workflowFile = {
  format: "agent-browser-toolkit/workflow",
  version: 2,
  exportedAt: new Date().toISOString(),
  summary: "",
  requires: { backends: [], tools: [] },
  workflow: {
    name: "Shared app",
    description: "",
    schema: 2,
    view: { x: 0, y: 0, zoom: 1 },
    globals: [],
    blocks: [{ id: "b1", title: "Hello", instruction: "", position: { x: 360, y: 80 }, components: [{ name: "main.js", kind: "script", content: "return 1;" }] }],
    edges: [],
  },
};

test("the welcome page suggests a model; an added file is reviewed and can be opened untrusted", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/welcome.html`);
  await expect(page.locator("h1")).toHaveText("Welcome to Chrome LLM platform");
  await expect(page.locator(".welcome-step h2")).toHaveText(["1Pick a model", "2Open the side panel", "3Add a workflow"]);

  // Headless Chromium has no WebGPU: the small CPU model is suggested, with its download size.
  const choice = page.locator(".welcome-choice").first();
  await expect(choice).toContainText("Qwen2.5 0.5B");
  await expect(choice).toContainText("MB download");
  await expect(choice.getByRole("button", { name: "Download" })).toBeVisible();

  // Adding a file opens the review first; Look at the code first opens it still untrusted.
  await page.getByLabel("Workflow file", { exact: true }).setInputFiles({ name: "shared.workflow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(workflowFile)) });
  const review = page.getByRole("dialog", { name: "Review workflow" });
  await expect(review).toContainText("Shared app");
  await expect(review).toContainText("1 block · 1 script written by the file's author");
  await expect(review).toContainText("It uses no models, tools or websites.");
  const [wf] = await Promise.all([context.waitForEvent("page"), review.getByRole("button", { name: "Look at the code first" }).click()]);
  await expect(page.locator(".wf-add-status")).toContainText('Added "Shared app" from a file');
  await expect(wf).toHaveURL(/ui\/workflow\.html\?id=/);
  await expect(wf.locator(".wf-block").first()).toBeVisible();
  await expect(wf.locator(".wf-head").getByRole("button", { name: "Run workflow" })).toBeDisabled();
  await page.goto(`chrome-extension://${extId}/ui/workflows.html`);
  await expect(page.locator(".wf-card", { hasText: "Shared app" })).toContainText("scripts not allowed yet");
});

test("a workflow added from a link shows what it uses, and Install & open allows its scripts", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/welcome.html`);
  const link = page.getByLabel("Workflow link");

  // Not a link, or not https: said plainly, nothing added.
  await link.fill("notes.workflow.json");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator(".wf-add-status")).toContainText("That isn't a link");
  await link.fill("http://example.com/x.workflow.json");
  await link.press("Enter");
  await expect(page.locator(".wf-add-status")).toContainText("Only https:// links");
  // A link to a web page, not a file.
  await link.fill("http://localhost:8790/index.html");
  await link.press("Enter");
  await expect(page.locator(".wf-add-status")).toContainText("opens a web page");

  await link.fill("http://localhost:8790/sample.workflow.json");
  await link.press("Enter");
  const review = page.getByRole("dialog", { name: "Review workflow" });
  await expect(review).toContainText("Page helper");
  await expect(review).toContainText("Reads the page and helps on docs pages.");
  await expect(review).toContainText("2 blocks · 2 scripts");
  await expect(review).toContainText("Extension tools: read_page");
  await expect(review).toContainText('"Docs helper" would run on https://docs.example.com/*');
  await expect(review).toContainText("Off until you switch it on");
  const [wf] = await Promise.all([context.waitForEvent("page"), review.getByRole("button", { name: "Install & open" }).click()]);
  await expect(page.locator(".wf-add-status")).toContainText('Installed "Page helper"');
  await expect(link).toHaveValue("");
  await wf.setViewportSize({ width: 1400, height: 900 });
  await expect(wf.locator(".wf-head").getByRole("button", { name: "Run workflow" })).toBeEnabled();
});

test("the Workflows list adds from a link too, and Remove and Not now do what they say", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  const link = list.getByLabel("Workflow link");
  const review = list.getByRole("dialog", { name: "Review workflow" });

  await link.fill("http://127.0.0.1:8790/sample.workflow.json");
  await link.press("Enter");
  await review.getByRole("button", { name: "Remove" }).click();
  await expect(list.locator(".wf-add-status")).toContainText('Removed "Page helper"');
  await expect(list.locator(".wf-card")).toHaveCount(0);

  await link.fill("http://127.0.0.1:8790/sample.workflow.json");
  await link.press("Enter");
  await review.getByRole("button", { name: "Not now" }).click();
  await expect(list.locator(".wf-add-status")).toContainText("not allowed to run yet");
  await expect(list.locator(".wf-card", { hasText: "Page helper" })).toContainText("scripts not allowed yet");
});

test("Settings links to the setup guide", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/options.html`);
  await expect(page.getByRole("link", { name: "Setup guide" })).toHaveAttribute("href", "welcome.html");
});
