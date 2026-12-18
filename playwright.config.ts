import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // Real backends, opt-in: npm run test:live (playwright.live.config.ts).
  testIgnore: "live.spec.ts",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  webServer: [
    {
      command: "npx http-server e2e/pages -p 8790 -c-1 --silent",
      url: "http://localhost:8790/index.html",
      reuseExistingServer: true,
    },
    {
      // The public gallery (docs/index.html): the test build's externally_connectable origin.
      command: "npx http-server docs -p 8791 -c-1 --silent",
      url: "http://localhost:8791/index.html",
      reuseExistingServer: true,
    },
  ],
});
