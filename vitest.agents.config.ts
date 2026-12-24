import { defineConfig } from "vitest/config";

// Opt-in: real agent CLIs against a local mock API (npm run test:agents).
export default defineConfig({
  test: { include: ["packages/agent-helper/test/*.agents.ts"], environment: "node", testTimeout: 40_000, hookTimeout: 20_000 },
});
