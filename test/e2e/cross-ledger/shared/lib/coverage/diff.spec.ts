import { describe, expect, it } from "vitest";
import { diffReports } from "./diff.js";
import type { CoverageReport, HieroCoverage } from "./model.js";

function hiero(arms: string[], hits: Record<string, { total: number; bySuite?: Record<string, number> }>): HieroCoverage {
  return {
    operations: { surface: arms.map((arm, i) => ({ arm, id: i, group: "clpr" as const })), hits },
    requestShape: {},
    outcomes: Object.fromEntries(Object.entries(hits).map(([a, h]) => [a, { SUCCESS: h }])),
    productCodes: [],
    outputs: {
      stateChanges: {},
      systemStateChanges: {},
      stateSurface: [],
      changeOperations: [],
    },
  };
}

function report(h: HieroCoverage, testFiles: CoverageReport["run"]["testFiles"] = [], runId?: string): CoverageReport {
  return { schemaVersion: 1, generatedAt: "", run: { runId, testFiles }, sources: [], hiero: { hiero1: h }, knownGaps: [] };
}

describe("diffReports", () => {
  const baseline = report(
    hiero(["clprSubmitBundle", "clprCloseChannel", "clprOldArm"], {
      clprSubmitBundle: { total: 5, bySuite: { "happy-path": 5 } },
      clprCloseChannel: { total: 1, bySuite: { "connection-lifecycle": 1 } },
      clprOldArm: { total: 1, bySuite: { legacy: 1 } },
    }),
    [],
    "100",
  );
  const current = report(
    hiero(["clprSubmitBundle", "clprCloseChannel", "clprRedactMessage", "clprNewArm"], {
      clprSubmitBundle: { total: 3, bySuite: { "happy-path": 3 } },
      clprRedactMessage: { total: 1 },
    }),
    [{ file: "happy-path", exit: 0, startMs: 0, endMs: 1 }, { file: "connection-lifecycle", exit: 1, startMs: 0, endMs: 1 }],
  );
  const d = diffReports(current, baseline);

  it("reports newly covered keys", () => {
    expect(d.newlyCovered).toEqual(["op hiero1 clprRedactMessage", "outcome hiero1 clprRedactMessage SUCCESS"]);
  });

  it("reports lost keys with the suites that covered them and how those suites did now", () => {
    expect(d.newlyLost).toEqual([
      { key: "op hiero1 clprCloseChannel", baselineSuites: ["connection-lifecycle"], suiteExits: { "connection-lifecycle": 1 } },
      { key: "outcome hiero1 clprCloseChannel SUCCESS", baselineSuites: ["connection-lifecycle"], suiteExits: { "connection-lifecycle": 1 } },
    ]);
  });

  it("does not report surface that was removed, or its outcomes, as lost coverage", () => {
    expect(d.newlyLost.map((l) => l.key).filter((k) => k.includes("clprOldArm"))).toEqual([]);
  });

  it("marks a covering suite that did not run this time", () => {
    const skipped = diffReports(report(hiero(["clprCloseChannel"], {})), baseline);
    expect(skipped.newlyLost[0].suiteExits).toEqual({ "connection-lifecycle": null });
  });

  it("reports new surface nothing exercised, and the baseline run", () => {
    expect(d.newUncoveredSurface).toEqual(["op hiero1 clprNewArm"]);
    expect(d.baselineRunId).toBe("100");
  });
});
