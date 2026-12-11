// The workflow chat against real backends, to catch replies that hang. Opt-in and slow:
//
//   npm run test:live                                  # Ollama on localhost:11434, if running
//   ANTHROPIC_API_KEY=… npm run test:live              # also Claude
//
// Environment: LIVE_TURNS (default 12), LIVE_TURN_MS (per-turn limit, default 150000),
// LIVE_IDLE_MS (one pause halfway, longer than Chrome's 30 s worker idle; default 40000),
// LIVE_OLLAMA_URL (default http://localhost:11434), LIVE_OLLAMA_MODEL, LIVE_ANTHROPIC_MODEL,
// LIVE_BACKENDS (e.g. "ollama"). Ollama must accept the extension's origin: a server started
// with OLLAMA_ORIGINS='*' (or chrome-extension://*), else every turn fails with a 403.
//
// Each turn that errors or hangs saves the merged request diagnostics (page, service worker,
// offscreen host: ids, kinds, timings, no text) to test-results/live/. The key goes only into
// this run's throwaway browser profile.

import { chromium, expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const extPath = join(root, "dist-live");
const outDir = join(root, "test-results", "live");
const TURNS = Number(process.env.LIVE_TURNS ?? 12);
const TURN_MS = Number(process.env.LIVE_TURN_MS ?? 150_000);
const IDLE_MS = Number(process.env.LIVE_IDLE_MS ?? 40_000);
const OLLAMA = (process.env.LIVE_OLLAMA_URL ?? "http://localhost:11434").replace(/\/+$/, "");
const only = process.env.LIVE_BACKENDS?.split(",").map((s) => s.trim());

/** Plain answers, workflow tool calls, and a follow-up that needs the history. */
const PROMPTS: Array<{ kind: string; text: (n: number) => string }> = [
  { kind: "plain", text: (n) => `Turn ${n}: reply with one short sentence saying what 2 + ${n} is. Do not call any tool.` },
  { kind: "tool-read", text: (n) => `Turn ${n}: call the workflow_get tool once, then say in one sentence how many blocks the workflow has.` },
  { kind: "tool-write", text: (n) => `Turn ${n}: call block_create once to add a block named "Live ${n}" with a one-line description, then confirm in one sentence.` },
  { kind: "history", text: (n) => `Turn ${n}: in one sentence, what was the last thing you did? Do not call any tool.` },
];

interface TurnReport {
  backend: string;
  turn: number;
  kind: string;
  ms: number;
  outcome: "ok" | "error" | "hang";
  error?: string;
  approvals: number;
  diagnostics?: string;
}

async function ollamaModel(): Promise<string | null> {
  if (process.env.LIVE_OLLAMA_MODEL) return process.env.LIVE_OLLAMA_MODEL;
  try {
    const res = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(3000) });
    const body = (await res.json()) as { models?: Array<{ name: string }> };
    return body.models?.map((m) => m.name).find((n) => !/embed/i.test(n)) ?? null;
  } catch {
    return null;
  }
}

async function launch(): Promise<{ context: BrowserContext; sw: Worker; extId: string }> {
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    executablePath: process.env.PW_CHROMIUM || undefined,
    args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`],
  });
  let [sw] = context.serviceWorkers();
  sw ??= await context.waitForEvent("serviceworker");
  await expect.poll(() => sw.evaluate(() => typeof (globalThis as any).__test), { timeout: 10_000 }).toBe("object");
  return { context, sw, extId: new URL(sw.url()).host };
}

async function openCanvas(context: BrowserContext, extId: string, backend: string): Promise<Page> {
  const list = await context.newPage();
  await list.goto(`chrome-extension://${extId}/ui/workflows.html`);
  // The canvas's default backend when the workflow names none.
  await list.evaluate((b) => localStorage.setItem("playground.backend", b), backend);
  const [canvas] = await Promise.all([context.waitForEvent("page"), list.getByRole("button", { name: "New workflow" }).click()]);
  await canvas.setViewportSize({ width: 1400, height: 900 });
  await expect(canvas.locator(".wf-chat")).toContainText(`· ${backend}`, { timeout: 15_000 });
  return canvas;
}

async function diagnostics(page: Page): Promise<string> {
  return page
    .evaluate(async () => (await (globalThis as any).__llmDiagnostics()).text as string)
    .catch((e) => `could not collect diagnostics: ${e}`);
}

/** Send one message and wait for the turn to end, approving tool prompts on the way. */
async function turn(page: Page, backend: string, n: number): Promise<TurnReport> {
  const prompt = PROMPTS[(n - 1) % PROMPTS.length];
  const message = page.getByLabel("Message", { exact: true });
  const button = page.locator(".wf-chat").getByRole("button", { name: /^(Send|Stop)$/ });
  const warnings = page.locator(".wf-log .pg-assistant .warn");
  const warnedBefore = await warnings.count();
  await message.fill(prompt.text(n));
  const t0 = Date.now();
  await message.press("Enter");
  let approvals = 0;
  let done = false;
  while (Date.now() - t0 < TURN_MS) {
    if ((await button.textContent()) === "Send") {
      done = true;
      break;
    }
    const run = page.locator(".wf-log .pg-toolcall").getByRole("button", { name: "Run" });
    if (await run.count()) {
      await run.first().click();
      approvals++;
    }
    await page.waitForTimeout(500);
  }
  const ms = Date.now() - t0;
  const report: TurnReport = { backend, turn: n, kind: prompt.kind, ms, outcome: "ok", approvals };
  if (!done) {
    report.outcome = "hang";
    report.diagnostics = await diagnostics(page);
    // Stop it, and start over if Stop doesn't settle it, so later turns still test something.
    await button.click();
    await page.waitForTimeout(2000);
    if ((await button.textContent()) !== "Send") {
      await page.locator(".wf-chat").getByRole("button", { name: "New chat" }).click();
      await page.waitForTimeout(1000);
    }
  } else if ((await warnings.count()) > warnedBefore) {
    report.outcome = "error";
    report.error = (await warnings.last().textContent()) ?? "";
    report.diagnostics = await diagnostics(page);
  }
  return report;
}

async function runBackend(backend: string, setup: (sw: Worker) => Promise<void>) {
  const { context, sw, extId } = await launch();
  const reports: TurnReport[] = [];
  const consoleErrors: string[] = [];
  try {
    await setup(sw);
    const canvas = await openCanvas(context, extId, backend);
    canvas.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text().slice(0, 300)));
    for (let n = 1; n <= TURNS; n++) {
      if (n === Math.floor(TURNS / 2) + 1 && IDLE_MS > 0) {
        console.log(`  … idle ${IDLE_MS / 1000} s (Chrome may stop the service worker)`);
        await canvas.waitForTimeout(IDLE_MS);
      }
      const r = await turn(canvas, backend, n);
      reports.push(r);
      console.log(`  ${backend} turn ${n} ${r.kind.padEnd(10)} ${r.outcome.padEnd(5)} ${(r.ms / 1000).toFixed(1)} s${r.approvals ? ` · ${r.approvals} approvals` : ""}${r.error ? ` · ${r.error}` : ""}`);
    }
    // The whole run's log, for comparing a good turn with a bad one.
    const all = await diagnostics(canvas);
    mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    for (const r of reports.filter((r) => r.diagnostics)) writeFileSync(join(outDir, `${stamp}-${backend}-turn${r.turn}-${r.outcome}.txt`), r.diagnostics!);
    writeFileSync(join(outDir, `${stamp}-${backend}-all.txt`), all);
    writeFileSync(
      join(outDir, `${stamp}-${backend}-report.json`),
      JSON.stringify({ backend, turns: reports.map(({ diagnostics: _d, ...r }) => r), consoleErrors }, null, 2),
    );
    console.log(`  reports in ${outDir}`);
  } finally {
    await context.close();
  }
  const bad = reports.filter((r) => r.outcome !== "ok");
  expect(bad.map((r) => `turn ${r.turn} (${r.kind}): ${r.outcome}${r.error ? ` ${r.error}` : ""}`), `${backend}: turns that failed`).toEqual([]);
}

const turnBudget = TURNS * (TURN_MS + 5_000) + IDLE_MS + 60_000;

test("workflow chat on Ollama: every turn answers", async () => {
  test.skip(!!only && !only.includes("ollama"), "not in LIVE_BACKENDS");
  const model = await ollamaModel();
  test.skip(!model, `Ollama is not running on ${OLLAMA}`);
  test.setTimeout(turnBudget);
  console.log(`Ollama · ${model}`);
  await runBackend("ollama", (sw) =>
    sw.evaluate((s) => chrome.storage.local.set({ settings: s }), { ollama: { url: OLLAMA, model: model!, models: [model!] } }),
  );
});

test("workflow chat on Claude: every turn answers", async () => {
  test.skip(!!only && !only.includes("anthropic"), "not in LIVE_BACKENDS");
  const key = process.env.ANTHROPIC_API_KEY;
  test.skip(!key, "ANTHROPIC_API_KEY is not set");
  test.setTimeout(turnBudget);
  const model = process.env.LIVE_ANTHROPIC_MODEL;
  console.log(`Claude · ${model ?? "provider default"}`);
  await runBackend("anthropic", async (sw) => {
    await sw.evaluate(
      (m) => chrome.storage.local.set({ settings: { providers: { anthropic: { enabled: true, monthlyTokenCap: 0, ...(m ? { model: m } : {}) } } } }),
      model ?? null,
    );
    await sw.evaluate(([k]) => (globalThis as any).__test.setKey("anthropic", k), [key!] as const);
  });
});
