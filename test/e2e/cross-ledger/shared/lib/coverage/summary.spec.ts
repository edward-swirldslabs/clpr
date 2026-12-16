import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import { abiItems, type ContractAbi } from "./abi-index.js";
import type { EvmCoverage } from "./evm.js";
import type { GrpcCoverage } from "./grpc.js";
import type { ArmGroup, CoverageReport, HieroCoverage } from "./model.js";
import { evmTotals, extendTrend, summarize, type TrendPoint } from "./summary.js";

const contract = (name: string, repo: string, abi: string[], deployable = true): ContractAbi => ({
  id: `${repo}:src/${name}.sol:${name}`,
  name,
  repo,
  source: `src/${name}.sol`,
  scope: "src",
  deployable,
  ...abiItems(new ethers.Interface(abi).fragments.map((f) => JSON.parse(f.format("json")))),
});

// Service exposes every function of Module, as ClprService does of its delegatecall modules.
const service = contract("Service", "r", ["function a()", "function b()", "function c()", "event E1()"]);
const module_ = contract("Module", "r", ["function b()", "function c()", "event E2()"]);
const other = contract("Other", "r2", ["function b()"]);
const idle = contract("Idle", "r3", ["function x()", "function y()"]);
const iface = contract("IIdle", "r3", ["function z()"], false);

const cov = (over: EvmCoverage["contracts"]): EvmCoverage => ({
  surface: [service, module_, other, idle, iface],
  contracts: {
    [service.id]: { networks: ["n"], addresses: [], deployed: 0, functions: {}, events: {}, errors: {} },
    [module_.id]: { networks: ["n"], addresses: [], deployed: 0, functions: {}, events: {}, errors: {} },
    [other.id]: { networks: ["n"], addresses: [], deployed: 0, functions: {}, events: {}, errors: {} },
    ...over,
  },
  networks: {},
});

describe("evmTotals", () => {
  it("counts a delegatecall module's functions once, with the contract that exposes them", () => {
    const t = evmTotals(cov({}));
    // Service a, b, c + Other b; Module's b and c are Service's.
    expect(t.functions.total).toBe(4);
  });

  it("credits a hit on the module to the shared entry point", () => {
    const e = cov({});
    e.contracts[module_.id].functions["b()"] = { total: 1, byPhase: { tests: 1 } };
    e.contracts[service.id].functions["a()"] = { total: 2, byPhase: { setup: 2 } };
    const t = evmTotals(e);
    expect(t.functions).toEqual({ hit: 2, total: 4, tests: 1 });
  });

  it("counts view calls from the tests as exercised in tests", () => {
    const e = cov({});
    e.contracts[other.id].simulated = { "b()": { ok: 1, reverted: 0 } };
    expect(evmTotals(e).functions).toEqual({ hit: 1, total: 4, tests: 1 });
  });

  it("splits events and errors by phase without merging contracts", () => {
    const e = cov({});
    e.contracts[service.id].events["E1()"] = { total: 1, byPhase: { setup: 1 } };
    e.contracts[module_.id].events["E2()"] = { total: 1, byPhase: { tests: 1 } };
    expect(evmTotals(e).events).toEqual({ hit: 2, total: 2, tests: 1 });
  });

  it("reports deployable contracts the run never touched, not interfaces", () => {
    expect(evmTotals(cov({})).untouched).toEqual({ contracts: 1, functions: 2 });
  });
});

const hiero = (arms: Array<[arm: string, group: ArmGroup, hits: number]>): HieroCoverage => ({
  operations: {
    surface: arms.map(([arm, group], id) => ({ arm, id, group })),
    hits: Object.fromEntries(arms.filter(([, , n]) => n).map(([arm, , n]) => [arm, { total: n }])),
  },
  requestShape: {},
  outcomes: {},
  productCodes: [],
  outputs: { stateChanges: {}, systemStateChanges: {}, stateSurface: [], changeOperations: [] },
});

const grpc = (methods: string[], called: string[]): GrpcCoverage => ({
  services: [{ service: "ClprService", group: "clpr", methods }],
  methods: Object.fromEntries(called.map((m) => [`ClprService.${m}`, { received: 1, handled: 1, failed: 0 }])),
  notInSchema: [],
  excluded: [],
  phaseSplit: "ok",
});

const report = (over: Partial<CoverageReport>): CoverageReport => ({
  schemaVersion: 1,
  generatedAt: "2026-11-01T06:00:00.000Z",
  run: {},
  sources: [],
  hiero: {},
  knownGaps: [],
  ...over,
});

// Two Hiero nodes, each its own build: hiero1 and hiero3.
const twoNodes = report({
  hiero: {
    hiero1: hiero([["a", "clpr", 1], ["b", "clpr", 0]]),
    hiero3: hiero([["a", "clpr", 0], ["b", "clpr", 2]]),
  },
  grpc: { hiero1: grpc(["m1", "m2"], ["m1"]), hiero3: grpc(["m1", "m2", "m3"], ["m1", "m2"]) },
});

describe("summarize", () => {
  it("sums each area over the nodes, the same arm on two nodes counting twice", () => {
    expect(summarize(twoNodes).areas).toEqual({
      grpc: { covered: 3, total: 5 },
      clprTx: { covered: 2, total: 4 },
    });
  });

  it("takes the overall as the mean of the areas' percentages, not of their counts", () => {
    // (60 + 50) / 2; the pooled count would be 5/9 = 55.6.
    expect(summarize(twoNodes).overall).toBe(55);
  });

  it("leaves an area with no surface out of the tiles and the mean", () => {
    const s = summarize(report({ hiero: { hiero1: hiero([["a", "clpr", 1], ["b", "clpr", 1]]) } }));
    expect(s).toEqual({ overall: 100, areas: { clprTx: { covered: 2, total: 2 } } });
  });

  it("has no overall when nothing has surface", () => {
    expect(summarize(report({}))).toEqual({ overall: null, areas: {} });
  });

  it("takes the EVM areas from evmTotals", () => {
    const e = cov({});
    e.contracts[service.id].functions["a()"] = { total: 1 };
    e.contracts[service.id].events["E1()"] = { total: 1 };
    expect(summarize(report({ evm: e })).areas).toEqual({
      evmFunctions: { covered: 1, total: 4 },
      evmEvents: { covered: 1, total: 2 },
    });
  });
});

describe("extendTrend", () => {
  const point = (at: string, runId: string, overall: number): TrendPoint => ({ at, runId, overall, areas: {} });

  it("adds the baseline's own point, computed when the baseline predates `summary`", () => {
    const baseline = { ...twoNodes, run: { runId: "9", runUrl: "https://example.test/runs/9" } };
    expect(extendTrend(baseline, "2026-11-02T06:00:00.000Z")).toEqual([
      { at: twoNodes.generatedAt, runId: "9", runUrl: "https://example.test/runs/9", ...summarize(twoNodes) },
    ]);
  });

  it("keeps the baseline's trend, oldest first, within 90 days of now", () => {
    const baseline = report({
      run: { runId: "9" },
      summary: { overall: 40, areas: {} },
      trend: [point("2026-10-31T06:00:00.000Z", "8", 39), point("2026-08-01T06:00:00.000Z", "1", 10), point("2026-10-01T06:00:00.000Z", "5", 30)],
    });
    expect(extendTrend(baseline, "2026-11-02T06:00:00.000Z").map((p) => [p.runId, p.overall])).toEqual([
      ["5", 30],
      ["8", 39],
      ["9", 40],
    ]);
  });

  it("keeps one point per run, the baseline's own", () => {
    const baseline = report({ run: { runId: "9" }, summary: { overall: 40, areas: {} }, trend: [point("2026-10-30T06:00:00.000Z", "9", 1)] });
    expect(extendTrend(baseline, "2026-11-02T06:00:00.000Z").map((p) => p.overall)).toEqual([40]);
  });
});
