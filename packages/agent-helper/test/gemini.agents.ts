// npm run test:agents: the real Gemini CLI (@google/gemini-cli --acp) against a local mock of the
// Gemini API. Proves that the helper's settings leave it without tools and with our system prompt.
// Needs no account; GEMINI_BIN names the `gemini` program.

import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSpec } from "../src/agents";
import { Runner, type RunnerOptions } from "../src/runner";
import { Store } from "../src/store";

const bin = process.env.GEMINI_BIN || findSpec("gemini-cli")!.find(process.env.PATH ?? "");

interface Seen {
  url: string;
  apiKey: string;
  text: string;
  system: string;
  tools: string[];
}

describe.runIf(Boolean(bin))("Gemini CLI (@google/gemini-cli)", () => {
  let server: Server;
  let seen: Seen[];
  let dir: string;
  let runners: Runner[];
  let callTool: string | undefined;
  const SYSTEM = "SYSTEM-MARKER answer briefly";

  beforeEach(async () => {
    seen = [];
    runners = [];
    callTool = undefined;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        if (!body.startsWith("{")) return res.writeHead(404).end("{}");
        const j = JSON.parse(body);
        const tools = (j.tools ?? []).flatMap((t: any) => (t.functionDeclarations ?? []).map((f: any) => f.name));
        const system = (j.systemInstruction?.parts ?? []).map((p: any) => p.text ?? "").join("");
        seen.push({ url: req.url!, apiKey: String(req.headers["x-goog-api-key"] ?? ""), text: body, system, tools });
        if (req.url!.includes("streamGenerateContent")) {
          res.setHeader("content-type", "text/event-stream");
          if (callTool) {
            const name = callTool;
            callTool = undefined;
            res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args: { command: "true" } } }] }, finishReason: "STOP" }] })}\n\n`);
          } else {
            res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Hello " }] } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Gemini" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } })}\n\n`);
          }
          return res.end();
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: '{"complexity_score":10,"complexity_reasoning":"simple"}' }] }, finishReason: "STOP" }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    mkdirSync(join(import.meta.dirname, "../../../test-results"), { recursive: true });
    dir = mkdtempSync(join(import.meta.dirname, "../../../test-results/agents-gemini-"));
  });

  afterEach(() => {
    for (const r of runners) r.close();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  function runner(opts: RunnerOptions = {}) {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const store = new Store(dir);
    store.saveConfig({ extensions: [], agents: { "gemini-cli": bin! } });
    store.saveKey("gemini-cli", "AIza-dummy-gemini-key");
    const r = new Runner(store, { ...opts, env: { GOOGLE_GEMINI_BASE_URL: base, ...opts.env } });
    runners.push(r);
    return r;
  }

  async function ask(r: Runner, text: string, model?: string, system = SYSTEM) {
    let out = "";
    await r.generate("gemini-cli", model, [{ role: "system", content: system }, { role: "user", content: text }], { text: (t) => (out += t), thought: () => {} }, new AbortController().signal);
    return out;
  }
  const streamed = () => seen.filter((s) => s.url.includes("streamGenerateContent"));

  it("offers no tools, overrides system prompt without leaking user info, and answers", async () => {
    expect(await ask(runner(), "USER-MARKER hi", "gemini-3.8-flash")).toBe("Hello Gemini");
    expect(streamed().length).toBe(1);
    expect(streamed()[0].apiKey).toBe("AIza-dummy-gemini-key");
    expect(streamed()[0].tools).toEqual([]);
    expect(streamed()[0].system).toBe(SYSTEM);
    expect(streamed()[0].text).toContain("USER-MARKER");
    for (const s of seen) expect(s.text).not.toContain(userInfo().username);
  });

  it("updates the system prompt across separate sessions in the same process", async () => {
    const r = runner();
    expect(await ask(r, "one", "gemini-3.8-flash", "SYS-ALPHA")).toBe("Hello Gemini");
    expect(await ask(r, "two", "gemini-3.8-flash", "SYS-BETA")).toBe("Hello Gemini");
    expect(streamed().map((s) => s.system)).toEqual(["SYS-ALPHA", "SYS-BETA"]);
  });

  it("lists models, runs a named model directly, and refuses an unknown model", async () => {
    const r = runner();
    const info = (await r.agents()).find((a) => a.id === "gemini-cli")!;
    expect(info.state).toBe("ready");
    expect(info.models.some((m) => m.id === "gemini-3.8-flash")).toBe(true);
    expect(await ask(r, "hi", "gemini-3.8-flash")).toBe("Hello Gemini");
    expect(streamed()[0].url).toContain("gemini-3.8-flash");
    expect(streamed()[0].tools).toEqual([]);
    await expect(ask(r, "hi", "no-such-model")).rejects.toThrow("doesn't offer the model");
  });

  it("this test would notice if tools.core: [] stopped working: removing it brings built-in tools back", async () => {
    const r = runner({
      prepare(home) {
        const file = join(home, ".gemini", "settings.json");
        const cfg = JSON.parse(readFileSync(file, "utf8"));
        delete cfg.tools;
        writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });
      },
    });
    await ask(r, "hi", "gemini-3.8-flash");
    expect(streamed()[0].tools).toContain("read_file");
    expect(streamed()[0].tools).toContain("list_directory");
  });

  it("keeps nothing of the conversation once it ends", async () => {
    await ask(runner({ idleMs: 100 }), "USER-MARKER secret-gemini-text", "gemini-3.8-flash");
    const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
    await expect.poll(() => readdirSync(join(dir, "run")).length, { timeout: 10_000 }).toBe(0);
    expect(files(dir).filter((f) => readFileSync(f, "utf8").includes("USER-MARKER"))).toEqual([]);
  });
});
