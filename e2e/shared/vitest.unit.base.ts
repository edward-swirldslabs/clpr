import { fileURLToPath } from "node:url";
import { defineConfig, defaultExclude } from "vitest/config";

/**
 * Pure-logic unit specs (protobuf/EIP codecs, selector pinning, the scenario
 * registry, the state store). No chain dependency — runs anywhere. Shared by
 * the all-products config (shared/vitest.config.ts) and each product's unit
 * suite config (<product>/vitest.unit.config.ts), which differ only in `include`.
 */
export function unitSpecConfig(include: string[]) {
  return defineConfig({
    root: fileURLToPath(new URL("..", import.meta.url)),
    test: {
      globals: true,
      include,
      // Work clones of the sibling repos live under shared/runtime/work-clones and
      // ship their own *.spec.ts (chain-bound E2E suites); never collect those.
      exclude: [...defaultExclude, "legacy/**", ".claude/**", "**/runtime/**"],
      // The specs are pure logic: the plan a run takes (E2E_PLAN, E2E_SHARD, which a CI shard job
      // exports for its stage 6) must not reach the planner and runtime they exercise. Blank reads as
      // unset; a spec that needs a plan passes its own. The enumeration (E2E_PLAN=enumerate, under which
      // catalog:check lists the tests and runs none) passes through, so a spec's environment gate opens.
      env: process.env.E2E_PLAN === "enumerate" ? { E2E_SHARD: "" } : { E2E_PLAN: "", E2E_SHARD: "" },
      testTimeout: 10_000,
      reporters: process.env.GITHUB_ACTIONS
        ? [["github-actions", { jobSummary: { enabled: false } }]]
        : ["verbose"],
    },
  });
}
