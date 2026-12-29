import { expect, test } from "./fixtures";

// 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test("playground chats with the local backend and sends images", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");

  const message = page.getByLabel("Message", { exact: true });
  const replies = page.locator(".pg-assistant .pg-text");

  await message.fill("hello there");
  await message.press("Enter");
  await expect(replies.nth(0)).toHaveText("Echo #1: hello there");

  await page.locator('input[type="file"]').setInputFiles({ name: "dot.png", mimeType: "image/png", buffer: PNG });
  await expect(page.locator(".pg-thumb img")).toHaveCount(1);
  await message.fill("what is this");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(replies.nth(1)).toHaveText("Echo #2: what is this [image/png]");
  await expect(page.locator(".pg-user img")).toHaveCount(1);
  await expect(page.locator(".pg-thumb")).toHaveCount(0);

  await message.fill("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen");
  await message.press("Enter");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.locator(".pg-assistant").nth(2)).toContainText("Stopped");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();

  await page.getByRole("button", { name: "New chat" }).click();
  await message.fill("fresh");
  await message.press("Enter");
  await expect(replies.nth(0)).toHaveText("Echo #1: fresh");

  const usage = await sw.evaluate(() => (globalThis as any).__test.getUsage());
  expect(usage.at(-1).origin).toBe(`chrome-extension://${extId}`);
  expect(JSON.stringify(usage)).not.toContain("what is this");
});

test("the input box grows by dragging its top right corner up", async ({ context, sw }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${new URL(sw.url()).host}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  const message = page.getByLabel("Message", { exact: true });
  const grip = page.getByRole("separator", { name: "Resize the input box" }).filter({ visible: true });
  const box = async () => (await message.boundingBox())!;
  const drag = async (dy: number) => {
    const g = (await grip.boundingBox())!;
    const [x, y] = [g.x + g.width / 2, g.y + g.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + dy, { steps: 5 });
    await page.mouse.up();
  };

  const start = await box();
  await drag(-100);
  const grown = await box();
  expect(Math.abs(grown.height - start.height - 100)).toBeLessThanOrEqual(1);
  expect(Math.abs(grown.y + grown.height - start.y - start.height)).toBeLessThanOrEqual(1);

  // At most half the window, at least a line.
  await drag(-2000);
  const half = await page.evaluate(() => innerHeight / 2);
  expect(Math.abs((await box()).height - half)).toBeLessThanOrEqual(1);
  await drag(2000);
  expect((await box()).height).toBe(44);

  await grip.press("ArrowUp");
  expect((await box()).height).toBe(64);
  await grip.dblclick();
  expect((await box()).height).toBe(start.height);
});

/** A one-page PDF whose page says `text`, with a correct xref table. */
function pdfWith(text: string): Buffer {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 12 Tf 20 50 Td (${text}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** A short 8 kHz mono WAV (a quiet tone): the chat re-encodes it to 16 kHz. */
function wav(): Buffer {
  const n = 4000;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 4) * 3000), 44 + i * 2);
  return b;
}

test("playground attaches text, SVG, PDF and audio", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  const message = page.getByLabel("Message", { exact: true });
  const replies = page.locator(".pg-assistant .pg-text");
  const file = page.locator('input[type="file"]');

  await file.setInputFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello from a text file") },
    { name: "logo.svg", mimeType: "image/svg+xml", buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>') },
    { name: "doc.pdf", mimeType: "application/pdf", buffer: pdfWith("Quarterly numbers") },
    { name: "tone.wav", mimeType: "audio/wav", buffer: wav() },
  ]);
  const chips = page.locator(".pg-tray .pg-chip");
  await expect(chips).toHaveCount(4);
  await expect(chips.nth(2)).toContainText("1 p · sent as PDF");
  await expect(chips.nth(3)).toContainText("0:01");
  await expect(page.locator(".pg-tray .warn")).toHaveCount(0);
  await message.fill("what are these");
  await message.press("Enter");
  // Text files go inline; the echo engine reads PDFs and audio, so they go as their own parts.
  await expect(replies.nth(0)).toContainText('<file name="notes.txt">');
  await expect(replies.nth(0)).toContainText("hello from a text file");
  await expect(replies.nth(0)).toContainText("<circle r=\"4\"/>");
  await expect(replies.nth(0)).toContainText("what are these [application/pdf, audio/wav]");
  await expect(page.locator(".pg-user .pg-chip")).toHaveCount(3);
  await expect(page.locator(".pg-user audio")).toHaveCount(1);
  await expect(page.locator(".pg-user")).not.toContainText("hello from a text file");

  // A backend that can't read PDFs gets the text pdf.js found; one that can't hear audio warns.
  await file.setInputFiles([
    { name: "doc.pdf", mimeType: "application/pdf", buffer: pdfWith("Quarterly numbers") },
    { name: "tone.wav", mimeType: "audio/wav", buffer: wav() },
  ]);
  await expect(chips).toHaveCount(2);
  await page.evaluate(() => (globalThis as any).__attachments.setAccepts(["text"]));
  await expect(chips.nth(0)).toContainText("sent as text");
  await expect(page.locator(".pg-tray .warn")).toContainText("can't hear audio");
  await page.locator(".pg-tray .pg-chip").nth(1).getByRole("button", { name: "Remove tone.wav" }).click();
  await message.fill("summarize");
  await message.press("Enter");
  await expect(replies.nth(1)).toContainText('<file name="doc.pdf" pages="1">');
  await expect(replies.nth(1)).toContainText("Quarterly numbers");
  await expect(replies.nth(1)).not.toContainText("application/pdf");

  await file.setInputFiles({ name: "x.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
  await expect(page.locator(".pg-note")).toContainText("the chat takes images");
});

test("playground shows a reasoning model's thinking apart from the answer", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("/think hard");
  await message.press("Enter");
  const reply = page.locator(".pg-assistant").nth(0);
  await expect(reply.locator(":scope > .pg-text")).toHaveText("Echo #1: /think hard");
  await expect(reply.locator(".pg-thinking summary")).toHaveText("Thought");
  await expect(reply.locator(".pg-thinking .pg-text")).toHaveText("Thinking about: /think hard");
});

test("playground shows what a streaming reply is doing until it ends", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  const message = page.getByLabel("Message", { exact: true });
  // The echo engine's "/hang" never answers: the status row stays up until Stop.
  await message.fill("/hang");
  await message.press("Enter");
  const reply = page.locator(".pg-assistant").last();
  await expect(reply.locator(".pg-status")).toContainText("Waiting for the model");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(reply).toContainText("Stopped");
  await expect(reply.locator(".pg-status")).toHaveCount(0);
  await expect(reply).not.toHaveClass(/pg-pending/);
});

test("only the playground page may open a playground port", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  // A port named like the playground's but opened by any other page is dropped by the router.
  const dropped = await page.evaluate(async () => {
    const frame = document.createElement("iframe");
    frame.src = chrome.runtime.getURL("ui/site.html");
    document.body.append(frame);
    await new Promise((r) => frame.addEventListener("load", r, { once: true }));
    const port = (frame.contentWindow as typeof window).chrome.runtime.connect({ name: "llm-playground" });
    return new Promise<boolean>((resolve) => {
      port.onDisconnect.addListener(() => resolve(true));
      port.postMessage({ backend: "local", req: { kind: "info", id: "x1" } });
      port.onMessage.addListener(() => resolve(false));
    });
  });
  expect(dropped).toBe(true);
});

test("the transcript keeps the newest reply in view, also with panels open", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  const message = page.getByLabel("Message", { exact: true });
  const atEnd = () => page.locator(".pg-log").evaluate((l) => {
    const last = [...l.querySelectorAll(".pg-assistant")].at(-1)!;
    return l.clientHeight >= 150 && last.getBoundingClientRect().bottom <= l.getBoundingClientRect().bottom + 1;
  });
  for (let i = 0; i < 6; i++) {
    await message.fill(`message ${i} ${"word ".repeat(40)}`);
    await message.press("Enter");
    await expect(page.locator(".pg-assistant > .pg-text").nth(i)).toContainText("Echo");
    await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  }
  await expect.poll(atEnd).toBe(true);
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Show raw" }).click();
  await page.locator(".pg-advanced > summary").click();
  await page.locator(".pg-tools-box > summary").click();
  await expect.poll(atEnd).toBe(true);
});

test("replies render Markdown and LaTeX, with a plain-text option", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  const failed: string[] = [];
  page.on("requestfailed", (r) => failed.push(r.url()));
  page.on("response", (r) => r.status() >= 400 && failed.push(r.url()));
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  await page.getByLabel("Message", { exact: true }).fill("intro\n# Title\nSee [site](https://example.com) and $E = mc^2$.\n$$\\frac{a}{b}$$");
  await page.getByRole("button", { name: "Send" }).click();
  const answer = page.locator(".pg-assistant > .pg-text").last();
  await expect(answer.locator("h1")).toHaveText("Title");
  await expect(answer.locator('a[href="https://example.com"]')).toHaveAttribute("target", "_blank");
  await expect(answer.locator(".katex")).toHaveCount(2);
  await expect(answer.locator(".katex-display")).toHaveCount(1);
  // KaTeX's bundled fonts load (from the extension, never a CDN).
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.fonts.check("16px KaTeX_Main"))).toBe(true);
  expect(failed).toEqual([]);

  await page.locator(".pg-advanced > summary").click();
  await page.getByLabel("Render Markdown and math in replies").uncheck();
  await expect(answer.locator("h1")).toHaveCount(0);
  await expect(answer).toContainText("# Title");
  await expect(answer).toContainText("$$\\frac{a}{b}$$");
});

test("Markdown images load through the playground, not as remote <img> loads", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  await page.getByLabel("Message", { exact: true }).fill("look ![pixel](http://localhost:8790/pixel.png) and ![gone](http://localhost:8790/missing.png)");
  await page.getByRole("button", { name: "Send" }).click();
  const answer = page.locator(".pg-assistant > .pg-text").last();
  await expect(answer.locator("img.pg-md-img")).toHaveAttribute("src", /^blob:/);
  await expect(answer.locator("img.pg-md-img")).toHaveAttribute("alt", "pixel");
  expect(await answer.locator("img.pg-md-img").evaluate((img: HTMLImageElement) => img.decode().then(() => img.naturalWidth))).toBe(1);
  // A missing image becomes a link.
  await expect(answer.locator(".pg-img-failed a")).toHaveAttribute("href", "http://localhost:8790/missing.png");
});

test("the chat lists every provider; one that isn't set up shows its setup under the picker and Send waits", async ({ context, sw }) => {
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/ui/playground.html`);
  await expect(page.locator(".pg-head")).toContainText("on dummy");
  const picker = page.getByLabel("Backend", { exact: true });
  const setup = page.locator(".pg-setup");
  const sendBtn = page.getByRole("button", { name: "Send" });
  await expect(setup).toBeHidden();

  // A cloud provider that is off: listed, with Turn on, and Send disabled.
  await expect(picker.locator('optgroup[label="Anthropic (needs setup)"]')).toHaveCount(1);
  await picker.selectOption("anthropic");
  await expect(setup).toBeVisible();
  await expect(setup.getByRole("button", { name: "Turn on Anthropic" })).toBeVisible();
  await expect(sendBtn).toBeDisabled();

  // Enter doesn't send either; it says why.
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("hello");
  await message.press("Enter");
  await expect(page.locator(".pg-composer .pg-note")).toContainText("isn't set up yet");
  await expect(page.locator(".pg-assistant")).toHaveCount(0);

  // Back to a backend that is ready: the setup goes, and Send works.
  await picker.selectOption({ index: 0 });
  await expect(setup).toBeHidden();
  await expect(sendBtn).toBeEnabled();
  await message.fill("hello");
  await message.press("Enter");
  await expect(page.locator(".pg-assistant .pg-text").first()).toHaveText("Echo #1: hello");
});
