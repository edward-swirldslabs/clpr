/**
 * This repo's impact rules: which product's run a change to each of its paths can affect.
 *
 * shared/scripts/catalog/impact-scope.spec.ts follows the TypeScript imports and the product
 * directories' script paths, and fails on a path mapped to none that a run reaches.
 *
 * Every rule's scope is `none`: a change to this repo runs its products' plans, and adds no focus.
 *
 * Paths are relative to test/e2e/cross-ledger/, the harness root. The workflows under the mono-repo's root .github/ are
 * outside it, so no rule here names them.
 */

import type { ImpactMap } from "../impact.js";

export default {
  repo: "clpr",
  products: ["clpr"],
  rules: [
    // Before the prose rule below: bound test files read their area's cases at run time.
    { paths: ["docs/test-catalog/clpr/**"], products: ["clpr"], scope: "none", reason: "CLPR's case specs, which its test files bind" },
    {
      paths: ["**/*.md", "docs/**", "clpr/{docs,reports}/**", "LICENSE", ".gitignore"],
      products: [],
      scope: "none",
      reason: "prose and repository metadata",
    },
    {
      paths: ["shared/test/**"],
      products: [],
      scope: "none",
      reason: "the script suites no e2e run uses",
    },
    {
      paths: [
        "clpr/test/**/*.test.ts",
        "clpr/**/*.spec.ts",
        "clpr/scenarios.ts",
        "clpr/vitest.config.ts",
        "clpr/vitest.unit.config.ts",
        "clpr/scripts/plan.ts",
        "clpr/scripts/setup-scenarios.sh",
        "clpr/scripts/{components,networks,teardown,tests,utils}/**",
      ],
      products: ["clpr"],
      scope: "none",
      reason: "CLPR's test files, suites and entry points",
    },
  ],
} satisfies ImpactMap;
