/**
 * Coverage change between two reports, usually this run vs the latest
 * scheduled run of the same product, shard and lane.
 *
 * Both reports are flattened to string keys:
 *   covered  what the run exercised (an arm, an arm × status, a state × change, a gRPC
 *            method, a CLPR payload type / status, a contract function / event / error)
 *   surface  what could have been exercised (the denominators)
 * so a diff is plain set arithmetic and survives schema and ABI changes.
 *
 * A key lost since the baseline carries the suites that exercised it there
 * and how those suites did in this run: a lost key whose suite failed or did
 * not run is a flake suspect, not a coverage regression.
 */
import type { CoverageReport, Hits } from "./model.js";

export interface CoverageKeys {
  covered: Map<string, Hits | undefined>;
  surface: Set<string>;
}

export interface LostKey {
  key: string;
  /** Suites that exercised it in the baseline. */
  baselineSuites: string[];
  /** Those suites' exit codes in this run; a missing suite did not run. */
  suiteExits: Record<string, number | null>;
}

export interface CoverageDiff {
  baselineRunId?: string;
  newlyCovered: string[];
  newlyLost: LostKey[];
  /** In this run's surface, not in the baseline's, and not exercised. */
  newUncoveredSurface: string[];
}

export function coverageKeys(r: CoverageReport): CoverageKeys {
  const covered = new Map<string, Hits | undefined>();
  const surface = new Set<string>();
  for (const [src, h] of Object.entries(r.hiero)) {
    for (const a of h.operations.surface) surface.add(`op ${src} ${a.arm}`);
    for (const [arm, hits] of Object.entries(h.operations.hits)) if (hits.total) covered.set(`op ${src} ${arm}`, hits);
    for (const [arm, byStatus] of Object.entries(h.outcomes)) {
      for (const [status, hits] of Object.entries(byStatus)) covered.set(`outcome ${src} ${arm} ${status}`, hits);
    }
    for (const c of h.productCodes) {
      surface.add(`code ${src} ${c.name}`);
      if (c.arms.length) covered.set(`code ${src} ${c.name}`, undefined);
    }
    for (const state of h.outputs.stateSurface ?? []) surface.add(`state ${src} ${state}`);
    for (const [state, ops] of Object.entries({ ...h.outputs.systemStateChanges, ...h.outputs.stateChanges })) {
      covered.set(`state ${src} ${state}`, undefined);
      for (const op of Object.keys(ops)) covered.set(`state ${src} ${state} ${op}`, undefined);
    }
  }
  for (const [src, g] of Object.entries(r.grpc ?? {})) {
    for (const svc of g.services) for (const m of svc.methods) surface.add(`grpc ${src} ${svc.service}.${m}`);
    for (const [key, c] of Object.entries(g.methods)) {
      if (c.received) covered.set(`grpc ${src} ${key}`, undefined);
    }
  }
  for (const [src, c] of Object.entries(r.clpr ?? {})) {
    for (const a of c.surface.payloadArms) surface.add(`clpr ${src} queued ${a}`);
    for (const s of c.surface.replyStatuses) surface.add(`clpr ${src} reply ${s}`);
    for (const s of c.surface.channelStatuses) surface.add(`clpr ${src} channel ${s}`);
    for (const [a, hits] of Object.entries(c.queued)) covered.set(`clpr ${src} queued ${a}`, hits);
    for (const [s, hits] of Object.entries(c.replyStatuses)) covered.set(`clpr ${src} reply ${s}`, hits);
    for (const s of Object.keys(c.channelStatuses)) covered.set(`clpr ${src} channel ${s}`, undefined);
  }
  if (r.evm) {
    for (const c of r.evm.surface) {
      for (const f of c.functions) surface.add(`evm fn ${c.name} ${f.sig}`);
      for (const e of c.events) surface.add(`evm event ${c.name} ${e.sig}`);
      for (const e of c.errors) surface.add(`evm error ${c.name} ${e.sig}`);
    }
    const names = new Map(r.evm.surface.map((c) => [c.id, c.name]));
    for (const [id, c] of Object.entries(r.evm.contracts)) {
      const name = names.get(id) ?? id;
      for (const [sig, hits] of Object.entries(c.functions)) covered.set(`evm fn ${name} ${sig}`, hits);
      for (const sig of Object.keys(c.simulated ?? {})) if (!covered.has(`evm fn ${name} ${sig}`)) covered.set(`evm fn ${name} ${sig}`, undefined);
      for (const [sig, hits] of Object.entries(c.events)) covered.set(`evm event ${name} ${sig}`, hits);
      for (const [sig, hits] of Object.entries(c.errors)) covered.set(`evm error ${name} ${sig}`, hits);
    }
  }
  return { covered, surface };
}

export function diffReports(current: CoverageReport, baseline: CoverageReport): CoverageDiff {
  const now = coverageKeys(current);
  const before = coverageKeys(baseline);
  const exits = new Map((current.run.testFiles ?? []).map((f) => [f.file, f.exit]));
  const newlyLost: LostKey[] = [];
  for (const [key, hits] of before.covered) {
    if (now.covered.has(key)) continue;
    // Only report losses of surface that still exists; a removed arm is not a regression.
    const [kind, src, arm] = key.split(" ");
    if ((kind === "op" || kind === "code" || kind === "evm" || kind === "clpr" || kind === "grpc") && !now.surface.has(key)) continue;
    if (kind === "outcome" && !now.surface.has(`op ${src} ${arm}`)) continue;
    // A state outside the reported scope (or renamed) is not a regression; an undeclared #<id> still counts.
    if (kind === "state" && !arm.startsWith("#") && !now.surface.has(`state ${src} ${arm}`)) continue;
    const baselineSuites = Object.keys(hits?.bySuite ?? {}).filter((s) => !s.startsWith("("));
    newlyLost.push({
      key,
      baselineSuites,
      suiteExits: Object.fromEntries(baselineSuites.map((s) => [s, exits.has(s) ? exits.get(s)! : null])),
    });
  }
  return {
    baselineRunId: baseline.run.runId,
    newlyCovered: [...now.covered.keys()].filter((k) => !before.covered.has(k)).sort(),
    newlyLost: newlyLost.sort((a, b) => a.key.localeCompare(b.key)),
    newUncoveredSurface: [...now.surface].filter((k) => !before.surface.has(k) && !now.covered.has(k)).sort(),
  };
}
