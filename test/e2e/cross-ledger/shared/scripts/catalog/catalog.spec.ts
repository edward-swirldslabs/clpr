/**
 * The repo's own catalog against the case rules and the gap report: what `npm run catalog:check`
 * runs, here in the unit suite too, except listing the tests. That runs vitest in a child process,
 * which slows the timing-sensitive specs running next to this one, so it is left to catalog:check, with
 * what reads the titles: spec → code, code → spec, and the executions a plan holds. The engine's specs
 * (shared/lib/catalog/) use fixtures; this one reads both products, so it lives outside the engine.
 */

import { describe, expect, it } from "vitest";
import { NIGHTLY_PRIMARY_SHARD, PRIMARY_SHARD, PROFILES } from "#catalog/profiles.js";
import { productImports } from "#shared/catalog/boundary.js";
import { checkCatalog, formatFinding } from "#shared/catalog/check.js";
import { planProfile } from "#shared/catalog/planner.js";
import { gapReport, renderGapReport } from "#shared/catalog/report.js";
import { PROJECT_DIR } from "#shared/paths.js";
import { loadCatalogInput, PRODUCT_DIRS } from "./input.js";

const input = await loadCatalogInput({ collect: false });

/** The checks that read the listed titles. */
const TITLE_CHECKS = new Set(["spec-to-code", "code-to-spec"]);

describe("the repo's catalog", () => {
  it("passes every case rule", () => {
    const findings = checkCatalog({ ...input, productImports: productImports(PROJECT_DIR, PRODUCT_DIRS), today: new Date().toISOString().slice(0, 10) });
    expect(findings.filter((f) => f.level === "error" && !TITLE_CHECKS.has(f.check)).map(formatFinding)).toEqual([]);
  });

  it("schedules a scenario of each product, whose unit suite runs the product's own specs", () => {
    for (const product of PRODUCT_DIRS) {
      const scheduled = input.scenarios.filter((s) => s.product === product && s.scheduled);
      expect(scheduled.length, product).toBeGreaterThan(0);
      expect(scheduled.some((s) => s.files.some((f) => f.startsWith(`${product}/`) && f.endsWith(".spec.ts"))), product).toBe(true);
    }
  });

  it("plans each product under every profile, starting with its primary shard, the nightly primary where it has one", () => {
    expect(input.products?.map((p) => p.product)).toEqual(PRODUCT_DIRS);
    for (const product of input.products ?? []) {
      for (const profile of Object.values(PROFILES)) {
        const plan = planProfile(profile, { ...input, product });
        expect(plan.shards[0].id, `${product.product} ${profile.id}`).toBe("kinds" in profile.shards ? NIGHTLY_PRIMARY_SHARD : PRIMARY_SHARD);
      }
    }
  });

  it("renders a gap report with all three sections", () => {
    const text = renderGapReport(gapReport(input));
    for (const heading of ["### Capability values with no scheduled execution", "### Cases with no scheduled execution", "### Networks"]) {
      expect(text).toContain(heading);
    }
  });
});
