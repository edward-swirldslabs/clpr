/**
 * `coverage.json`: the machine-readable result of one analysis. Everything the
 * markdown and HTML renderers show is derived from this file, and the
 * baseline diff compares two of them, so a field added here must stay
 * optional for reports written by an older analyzer.
 *
 * Each dimension carries its own denominator. The one exception is
 * `summary.overall`, the equal-weight mean of the summary areas' percentages
 * (summary.ts); everything else stays a count against its own surface.
 */
import type { ClprCoverage } from "./clpr.js";
import type { CoverageDiff } from "./diff.js";
import type { EvmCoverage } from "./evm.js";
import type { GrpcCoverage } from "./grpc.js";
import type { FieldStats } from "./shape.js";
import type { CoverageSummary, TrendPoint } from "./summary.js";

export const COVERAGE_SCHEMA_VERSION = 1;

/** When in the run a hit happened, from the per-file test windows. */
export type Phase = "setup" | "tests" | "post" | "unknown";

export interface Hits {
  total: number;
  byPhase?: Partial<Record<Phase, number>>;
  /** Test file -> count; `(between files)` / `(ambiguous)` when no single window matches. */
  bySuite?: Record<string, number>;
  byOrigin?: Record<string, number>;
}

export type ArmGroup = "clpr" | "hiero";

export interface SourceInfo {
  id: string;
  kind: "hiero-blocks" | "evm-chain";
  status: "ok" | "partial" | "missing";
  /** evm-chain: the RPC endpoint read, and whether its blocks were scanned (Hiero's are not). */
  rpc?: string;
  scanned?: boolean;
  reason?: string;
  schema?: { repo: string; sha?: string };
  blocks?: { first: number; last: number; count: number };
  hapiVersion?: string;
  softwareVersion?: string;
  undecodableBlocks?: number;
  /** Schema/build version skew seen while decoding: unknown fields, wire-type mismatches. */
  skew?: Array<{ type: string; field: number; kind: string; count: number }>;
}

export interface ShapeEntry extends FieldStats {
  kind: "field" | "repeated" | "oneof";
  /** All enum / oneof / bool values the schema allows (the value denominator). */
  allValues?: string[];
}

export interface ArmShape {
  /** Reachable `<Type>.<field>` keys under this arm (the field denominator). */
  reachable: number;
  /** Keys set at least once. */
  covered: number;
  fields: Record<string, ShapeEntry>;
}

export interface HieroCoverage {
  operations: {
    surface: Array<{ arm: string; id: number; group: ArmGroup }>;
    hits: Record<string, Hits>;
  };
  /** Per exercised CLPR arm. */
  requestShape: Record<string, ArmShape>;
  /** arm -> status name -> hits. All are consensus outcomes: prechecks never reach the block stream. */
  outcomes: Record<string, Record<string, Hits>>;
  /** Product response codes (CLPR_*) and the arms each was observed on. */
  productCodes: Array<{ name: string; code: number; group: ArmGroup; arms: string[] }>;
  /** CLPR state only (hiero.ts stateGroup). */
  outputs: {
    /** state name -> change operation -> count, for changes attributed to a transaction. */
    stateChanges: Record<string, Record<string, number>>;
    /** The same for block/round-boundary changes with no transaction. */
    systemStateChanges: Record<string, Record<string, number>>;
    stateSurface: string[];
    changeOperations: string[];
  };
}

export interface RunInfo {
  product?: string;
  /** The CI job's shard, when its run had more than one job per product. */
  shard?: string;
  lane?: string;
  category?: string;
  runId?: string;
  runUrl?: string;
  refs?: Record<string, string>;
  scenarios?: string[];
  testsStartedAt?: string;
  testFiles?: Array<{ file: string; exit: number; startMs: number; endMs: number }>;
}

export interface CoverageReport {
  schemaVersion: number;
  generatedAt: string;
  run: RunInfo;
  sources: SourceInfo[];
  /** Keyed by source id (`hiero1`). */
  hiero: Record<string, HieroCoverage>;
  /** CLPR message coverage per CLPR-enabled Hiero source. */
  clpr?: Record<string, ClprCoverage>;
  /** gRPC methods per service (queries included), per Hiero source, from the node's call counters. */
  grpc?: Record<string, GrpcCoverage>;
  /** Contract functions / events / errors across every EVM network (Besu, Ethereum, Hiero). */
  evm?: EvmCoverage;
  /** Change since the baseline report (the latest scheduled run of the same product, shard and lane). */
  diff?: CoverageDiff;
  /** The headline: covered / total per area and the overall percentage. */
  summary?: CoverageSummary;
  /** The baseline and the nightlies before it, oldest first; this run is not in it. */
  trend?: TrendPoint[];
  knownGaps: string[];
}

export function addHit(hits: Hits, phase: Phase, suite: string | undefined, origin: string | undefined): void {
  hits.total++;
  hits.byPhase ??= {};
  hits.byPhase[phase] = (hits.byPhase[phase] ?? 0) + 1;
  if (suite) {
    hits.bySuite ??= {};
    hits.bySuite[suite] = (hits.bySuite[suite] ?? 0) + 1;
  }
  if (origin) {
    hits.byOrigin ??= {};
    hits.byOrigin[origin] = (hits.byOrigin[origin] ?? 0) + 1;
  }
}

export const KNOWN_GAPS = [
  "Scope: CLPR only; Hiero's own transactions, services, state and system contracts are not reported.",
  "Queries and precheck rejections never reach the block stream: they count in the gRPC methods (the node's call counters) but have no response-code or field-shape coverage.",
  "Every outcome in the transaction type × status matrix is a consensus outcome.",
  "Response codes a transaction type can return but never did need the node team's static analysis; only codes actually returned are reported.",
];
