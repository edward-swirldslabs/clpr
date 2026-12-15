/**
 * The report's headline numbers: covered / total for four areas, and one
 * overall percentage, the equal-weight mean of those areas' percentages. Both
 * renderers show these, and `coverage.json` carries them as `summary`.
 *
 * Each area sums over the run's nodes: two Hiero nodes are separate builds, so
 * the same transaction type on both is two pieces of surface. An area with no
 * surface in the run (a total of 0) is left out, of the tiles and of the mean.
 *
 * The trend is a chain: each report carries the points of the nightlies before
 * it (`trend`), so a run extends its baseline's trend with the baseline's own
 * point and needs no other report.
 */
import type { ContractAbi } from "./abi-index.js";
import type { EvmCoverage } from "./evm.js";
import { grpcTotals } from "./grpc.js";
import type { CoverageReport, Hits } from "./model.js";

export type AreaId = "grpc" | "clprTx" | "evmFunctions" | "evmEvents";

export const AREAS: ReadonlyArray<{ id: AreaId; label: string }> = [
  { id: "grpc", label: "gRPC methods" },
  { id: "clprTx", label: "CLPR transaction types" },
  { id: "evmFunctions", label: "EVM contract functions" },
  { id: "evmEvents", label: "EVM events" },
];

export interface AreaCount {
  covered: number;
  total: number;
}

export interface CoverageSummary {
  /** Mean of the areas' percentages (0-100, one decimal); null when no area has surface. */
  overall: number | null;
  /** Only the areas with surface in the run. */
  areas: Partial<Record<AreaId, AreaCount>>;
}

/** One report in the trend: when it was generated and its summary. */
export interface TrendPoint extends CoverageSummary {
  at: string;
  runId?: string;
  runUrl?: string;
}

/** How far back a report's trend reaches (the chart's longest range). */
export const TREND_DAYS = 90;

function testsHits(h: Hits | undefined): number {
  return h?.byPhase?.tests ?? 0;
}

export interface EvmTotal {
  hit: number;
  total: number;
  /** Of `hit`, those exercised during stage 6 (chain hits in a test window, or the tests' own eth_call / eth_estimateGas). */
  tests: number;
}

export interface EvmTotals {
  functions: EvmTotal;
  events: EvmTotal;
  errors: EvmTotal;
  /** Deployable product contracts the run's builds produced that no call, log or creation touched. */
  untouched: { contracts: number; functions: number };
}

/**
 * Which touched contract's ABI already lists all of this one's functions, if any: ClprService
 * exposes every function of its delegatecall logic modules, so counting both would count each
 * entry point twice and make the headline lower than it is.
 */
function shadowedBy(touched: ContractAbi[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const x of touched) {
    // System contracts share IClprVerifier's functions but are separate contracts.
    if (!x.functions.length || x.scope === "system") continue;
    let best: ContractAbi | undefined;
    for (const y of touched) {
      if (y.id === x.id || y.repo !== x.repo || y.functions.length <= x.functions.length) continue;
      const ids = new Set(y.functions.map((f) => f.id));
      if (x.functions.every((f) => ids.has(f.id)) && (!best || y.functions.length > best.functions.length)) best = y;
    }
    if (best) out.set(x.id, best.id);
  }
  return out;
}

/** Function / event / error coverage over the contracts the run touched. */
export function evmTotals(e: EvmCoverage): EvmTotals {
  const byId = new Map(e.surface.map((c) => [c.id, c]));
  const touched = Object.keys(e.contracts).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  const shadow = shadowedBy(touched);
  const t: EvmTotals = {
    functions: { hit: 0, total: 0, tests: 0 },
    events: { hit: 0, total: 0, tests: 0 },
    errors: { hit: 0, total: 0, tests: 0 },
    untouched: { contracts: 0, functions: 0 },
  };
  // Simulated calls only exist for stage 6 (the recorder is switched on by the test runners).
  const fnGroups = new Map<string, { hit: boolean; tests: boolean }>();
  for (const abi of touched) {
    const c = e.contracts[abi.id];
    const owner = shadow.get(abi.id) ?? abi.id;
    for (const f of abi.functions) {
      const g = fnGroups.get(`${owner}\0${f.id}`) ?? { hit: false, tests: false };
      const chain = c.functions[f.sig];
      const simulated = f.sig in (c.simulated ?? {});
      g.hit ||= !!chain || simulated;
      g.tests ||= testsHits(chain) > 0 || simulated;
      fnGroups.set(`${owner}\0${f.id}`, g);
    }
    for (const kind of ["events", "errors"] as const) {
      for (const item of abi[kind]) {
        const h = c[kind][item.sig];
        t[kind].total++;
        if (h) t[kind].hit++;
        if (testsHits(h) > 0) t[kind].tests++;
      }
    }
  }
  for (const g of fnGroups.values()) {
    t.functions.total++;
    if (g.hit) t.functions.hit++;
    if (g.tests) t.functions.tests++;
  }
  for (const abi of e.surface) {
    if (abi.scope !== "src" || !abi.deployable || abi.id in e.contracts) continue;
    t.untouched.contracts++;
    t.untouched.functions += abi.functions.length;
  }
  return t;
}

export function summarize(report: CoverageReport): CoverageSummary {
  const counts: Record<AreaId, AreaCount> = {
    grpc: { covered: 0, total: 0 },
    clprTx: { covered: 0, total: 0 },
    evmFunctions: { covered: 0, total: 0 },
    evmEvents: { covered: 0, total: 0 },
  };
  for (const g of Object.values(report.grpc ?? {})) {
    const t = grpcTotals(g, ["clpr"]);
    counts.grpc.covered += t.called;
    counts.grpc.total += t.total;
  }
  for (const h of Object.values(report.hiero)) {
    for (const a of h.operations.surface) {
      const area = a.group === "clpr" ? counts.clprTx : undefined;
      if (!area) continue;
      area.total++;
      if ((h.operations.hits[a.arm]?.total ?? 0) > 0) area.covered++;
    }
  }
  if (report.evm) {
    const t = evmTotals(report.evm);
    counts.evmFunctions = { covered: t.functions.hit, total: t.functions.total };
    counts.evmEvents = { covered: t.events.hit, total: t.events.total };
  }
  const areas: CoverageSummary["areas"] = {};
  const shares: number[] = [];
  for (const { id } of AREAS) {
    if (!counts[id].total) continue;
    areas[id] = counts[id];
    shares.push((100 * counts[id].covered) / counts[id].total);
  }
  const overall = shares.length ? Math.round((10 * shares.reduce((a, b) => a + b, 0)) / shares.length) / 10 : null;
  return { overall, areas };
}

/** The baseline's trend plus the baseline itself, oldest first, within TREND_DAYS of `now`. */
export function extendTrend(baseline: CoverageReport, now: string): TrendPoint[] {
  const own: TrendPoint = {
    at: baseline.generatedAt,
    ...(baseline.run.runId ? { runId: baseline.run.runId } : {}),
    ...(baseline.run.runUrl ? { runUrl: baseline.run.runUrl } : {}),
    ...(baseline.summary ?? summarize(baseline)),
  };
  const since = Date.parse(now) - TREND_DAYS * 86_400_000;
  const seen = new Set<string>();
  const out: TrendPoint[] = [];
  // The baseline's own point first, so it wins a run-id clash with an older copy.
  for (const p of [own, ...(baseline.trend ?? [])]) {
    if (!(Date.parse(p.at) >= since)) continue;
    if (p.runId) {
      if (seen.has(p.runId)) continue;
      seen.add(p.runId);
    }
    out.push(p);
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
