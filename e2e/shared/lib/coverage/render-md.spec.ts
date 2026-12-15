import { describe, expect, it } from "vitest";
import type { CoverageReport } from "./model.js";
import { renderSummaryMarkdown } from "./render-md.js";

const report = (over: Partial<CoverageReport>): CoverageReport => ({
  schemaVersion: 1,
  generatedAt: "2026-11-01T06:00:00.000Z",
  run: {},
  sources: [],
  hiero: {},
  knownGaps: [],
  summary: { overall: 47.8, areas: { grpc: { covered: 3, total: 5 }, evmEvents: { covered: 1, total: 3 } } },
  ...over,
});

const nightly = (overall: number) => ({ at: "2026-10-31T06:00:00.000Z", runId: "41", overall, areas: {} });

describe("renderSummaryMarkdown headline", () => {
  it("leads with the overall, its change since the baseline run and the area table", () => {
    const md = renderSummaryMarkdown(report({ trend: [nightly(30), nightly(42)] }));
    expect(md).toContain(
      "**Overall: 48%** (+5.8pp vs the baseline, run 41): the equal-weight mean of the areas below. Report-only, no target.",
    );
    expect(md).toContain("| Area | Covered | % |\n|---|---|---|\n| gRPC methods | 3/5 | 60% |\n| EVM events | 1/3 | 33% |\n");
    expect(md.indexOf("**Overall")).toBeLessThan(md.indexOf("| Source | Surface |"));
  });

  it("signs a drop and drops a trailing .0", () => {
    expect(renderSummaryMarkdown(report({ trend: [nightly(49.8)] }))).toContain("(−2pp vs the baseline, run 41)");
  });

  it("has no delta without a baseline run", () => {
    expect(renderSummaryMarkdown(report({}))).toContain("**Overall: 48%**: the equal-weight mean");
  });

  it("has no headline for a report without a summary", () => {
    expect(renderSummaryMarkdown(report({ summary: undefined }))).not.toContain("Overall");
  });
});
