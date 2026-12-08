import { defineConfig } from "@playwright/test";

// e2e/live.spec.ts: the workflow chat against real backends (local Ollama; Claude when
// ANTHROPIC_API_KEY is set). Opt-in and slow: npm run test:live. Reports go to test-results/.
export default defineConfig({
  testDir: "e2e",
  testMatch: "live.spec.ts",
  timeout: 0,
  workers: 1,
  reporter: [["list"]],
});
