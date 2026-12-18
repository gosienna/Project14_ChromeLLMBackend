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

test("the welcome page suggests a model and adds a workflow as untrusted", async ({ context, sw }) => {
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

  // Adding a file imports it untrusted and opens its page, where scripts wait for Allow scripts.
  const [wf] = await Promise.all([
    context.waitForEvent("page"),
    page.locator('.welcome-step input[type="file"]').setInputFiles({ name: "shared.workflow.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(workflowFile)) }),
  ]);
  await expect(page.getByRole("status").last()).toContainText('Added "Shared app"');
  await expect(wf).toHaveURL(/ui\/workflow\.html\?id=/);
  await expect(wf.locator(".wf-block").first()).toBeVisible();
  // In the list it's marked as not allowed to run yet.
  await page.goto(`chrome-extension://${extId}/ui/workflows.html`);
  await expect(page.locator(".wf-card", { hasText: "Shared app" })).toContainText("scripts not allowed yet");
});

test("Settings links to the setup guide", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/options.html`);
  await expect(page.getByRole("link", { name: "Setup guide" })).toHaveAttribute("href", "welcome.html");
});
