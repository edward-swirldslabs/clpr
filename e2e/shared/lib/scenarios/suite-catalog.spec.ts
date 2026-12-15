/**
 * Holds the product's live suite catalogs (SUITE_FILES + the presets) to the rules that
 * keep a test from silently dropping out of a run:
 *
 *  - every preset's suite ids resolve to files that exist (the planner would refuse
 *    them at run time anyway, but this catches it on the PR instead);
 *  - every *.test.ts file on disk is mapped by exactly one suite id, so a new test file
 *    can't go unregistered — the failure a directory-valued mapping used to hide;
 *  - every suite id is used by some preset, so nothing is mapped and never run;
 *  - every suite id declares where it runs in a concurrent stage 6 (SUITE_PLACEMENT, TEST_PHASES),
 *    so the concurrent runner never has to guess.
 */

import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanBindingSource } from "../catalog/bindings.js";
import * as clpr from "../../../clpr/scenarios.js";
import { resolveSuitePaths } from "./resolve.js";
import { scheduleSuites, suitePlacementProblems, UNIT_PHASE, UNIT_SUITE_PLACEMENT } from "./schedule.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const exists = (file: string) => existsSync(resolve(REPO_ROOT, file));

/** Repo-relative paths of every *.test.ts under `dir`, sorted. */
function testFilesUnder(dir: string): string[] {
  return readdirSync(join(REPO_ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((p) => p.endsWith(".test.ts"))
    .map((p) => `${dir}/${p.split("\\").join("/")}`)
    .sort();
}

const PRODUCTS = [
  {
    name: "clpr",
    scenarios: clpr.CATALOG.presets,
    suiteFiles: clpr.SUITE_FILES,
    testPhases: clpr.TEST_PHASES,
    suitePlacement: clpr.SUITE_PLACEMENT,
    testDir: "clpr/test",
    unitConfig: "clpr/vitest.unit.config.ts",
    otherRepoConfigs: {} as Record<string, string>,
  },
];

describe.each(PRODUCTS)("$name suite catalog", ({ name, scenarios, suiteFiles, testPhases, suitePlacement, testDir, unitConfig, otherRepoConfigs }) => {
  const placement = { suiteFiles, testPhases, suitePlacement };

  it("runs only the shared and its own unit specs", async () => {
    const { default: config } = (await import(resolve(REPO_ROOT, unitConfig))) as {
      default: { test?: { include?: string[] } };
    };
    const include = config.test?.include ?? [];
    expect(include).not.toEqual([]);
    expect(include.filter((glob) => !glob.startsWith("shared/lib/") && !glob.startsWith(`${name}/`))).toEqual([]);
  });

  it("resolves every preset's suites to files that exist", () => {
    // One call over the whole catalog, so a failure lists every bad entry at once.
    expect(() => resolveSuitePaths(scenarios, suiteFiles, exists)).not.toThrow();
  });

  it("maps each suite id to a single test file (or the product's unit config, or another repo's), never a directory", () => {
    const bad = Object.entries(suiteFiles).filter(([id, file]) => {
      if (id === "unit") return file !== unitConfig;
      if (Object.hasOwn(otherRepoConfigs, id)) return file !== otherRepoConfigs[id];
      return !file.endsWith(".test.ts");
    });
    expect(bad).toEqual([]);
  });

  it(`maps every test file under ${testDir} to exactly one suite id`, () => {
    const mapped = Object.values(suiteFiles);
    const unmapped = testFilesUnder(testDir).filter((file) => !mapped.includes(file));
    const mappedTwice = mapped.filter((file, i) => mapped.indexOf(file) !== i);
    expect({ unmapped, mappedTwice }).toEqual({ unmapped: [], mappedTwice: [] });
  });

  // A plan runs a file bound to the catalog wherever a shard holds one of its cases, so a bound file needs no preset.
  // Any other suite runs only through the presets that list it.
  it("uses every suite id in at least one preset, unless its file is bound to the catalog", () => {
    const used = new Set(scenarios.flatMap((s) => s.suites ?? []));
    const bound = (file: string) =>
      file.endsWith(".test.ts") && scanBindingSource(file, readFileSync(resolve(REPO_ROOT, file), "utf8")).migrated;
    expect(Object.keys(suiteFiles).filter((id) => !used.has(id) && !bound(suiteFiles[id]))).toEqual([]);
  });

  it("declares a valid placement for every suite id, and for nothing else", () => {
    expect(suitePlacementProblems(placement)).toEqual([]);
  });

  it("schedules every preset's gating suites for a concurrent run", () => {
    for (const scenario of scenarios) {
      const { gating } = resolveSuitePaths([scenario], suiteFiles, exists);
      expect(() => scheduleSuites(gating, placement), scenario.id).not.toThrow();
    }
  });

  it("runs the unit specs alone, before the tracks", () => {
    expect(testPhases[0]).toBe(UNIT_PHASE);
    expect(suitePlacement.unit).toBe(UNIT_SUITE_PLACEMENT);
    expect(Object.values(suitePlacement).filter((p) => p.phase === UNIT_PHASE.id)).toEqual([UNIT_SUITE_PLACEMENT]);
  });
});
