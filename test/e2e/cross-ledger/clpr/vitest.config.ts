import { fileURLToPath } from "node:url";
import { defineConfig, defaultExclude } from "vitest/config";

/**
 * CLPR E2E suites. No chain-bound globalSetup: each suite self-gates on the
 * generated state store (a scenario runs iff its wiring is present), so this
 * runs cleanly from a checkout. Which files run is chosen by the scenario
 * catalog (clpr/scripts/tests/run-clpr-tests.sh passes the matching files); `include`
 * here is the full set for a bare `vitest run`.
 */
export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  test: {
    globals: true,
    include: ["clpr/test/**/*.test.ts"],
    setupFiles: ["shared/test/fixtures/record-network-touches.ts", "clpr/test/fixtures/load-env.ts"],
    testTimeout: 180_000,
    hookTimeout: 120_000,
    exclude: [...defaultExclude, ".claude/**", "legacy/**"],
    fileParallelism: false,
    reporters: process.env.GITHUB_ACTIONS
      ? [["github-actions", { jobSummary: { enabled: false } }]]
      : ["verbose"],
  },
});
