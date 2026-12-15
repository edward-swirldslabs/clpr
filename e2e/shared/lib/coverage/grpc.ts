/**
 * gRPC API coverage: which methods of each node's CLPR gRPC service
 * (ClprService) the run called, queries included
 * (they never reach a block stream). The inherited Hiero services are not reported.
 *
 * Denominator: the `service` definitions in the node's protos (Schema.grpcServices).
 * Numerator:   the node's own per-method counters, which every service method
 *              registers (hedera-app grpc/impl/MethodBase):
 *                app_<Service>:<method>Rcv_total   calls received
 *                app_<Service>:<method>Hdl_total   calls handled
 *                app_<Service>:<method>Fail_total  calls that failed
 *
 * The counters are cumulative since the node started. The test runners snapshot
 * them when stage 6 starts and collect.sh again at the end, so tests = after -
 * before. A counter whose `_created` time changed, or that went down, means the
 * node restarted in between (a suite that restarts the node does that): the
 * split is then unavailable and the totals are lower bounds (before + after).
 */
import type { ArmGroup } from "./model.js";

export interface GrpcCounts {
  received: number;
  handled: number;
  failed: number;
  /** When the node created the method's Rcv counter (Prometheus `_created`): changes when the node restarts. */
  created?: number;
}

export interface GrpcMethodCoverage extends GrpcCounts {
  /** Calls made while the tests ran, when a before-tests snapshot exists. */
  tests?: GrpcCounts;
}

export interface GrpcCoverage {
  /** The surface: every service and its methods, from the node's protos. */
  services: Array<{ service: string; group: ArmGroup; methods: string[] }>;
  /** `<Service>.<method>` -> counts, for methods with at least one counter. */
  methods: Record<string, GrpcMethodCoverage>;
  /** Counters for methods the protos don't declare (deprecated or removed rpcs). */
  notInSchema: string[];
  /** Declared methods not counted (GRPC_NOT_COUNTED), with why. */
  excluded: Array<{ method: string; reason: string }>;
  /** `ok`: tests column available; `no-baseline`: no before-tests snapshot; `node-restarted`: see file comment. */
  phaseSplit: "ok" | "no-baseline" | "node-restarted";
}

/**
 * Methods not counted in the coverage figures because no client can call them,
 * with the reason the report shows. They keep their real counts in the per-method detail.
 */
export const GRPC_NOT_COUNTED: Readonly<Record<string, string>> = {
  "ClprService.submitBundle":
    "the node submits inbound bundles itself (ClprBundleSubmitter, after the relay's streaming sync) through its node-transaction path, never through this gRPC method",
};

const PRODUCT_SERVICES: Record<string, ArmGroup> = {
  ClprService: "clpr",
};

/** CLPR for the product service, Hiero for the inherited ones. */
export function serviceGroup(service: string): ArmGroup {
  return PRODUCT_SERVICES[service] ?? "hiero";
}

const COUNTER_RE = /^app_([A-Za-z0-9]+):([A-Za-z0-9]+?)(Rcv|Hdl|Fail)_(total|created)(?:\{[^}]*\})?\s+([0-9.eE+-]+)\s*$/;

/** `<Service>.<method>` -> counts, summed over node labels, from a Prometheus text exposition. */
export function parseGrpcCounters(text: string): Map<string, GrpcCounts> {
  const out = new Map<string, GrpcCounts>();
  for (const line of text.split("\n")) {
    const m = line.match(COUNTER_RE);
    if (!m) continue;
    const [, service, method, kind, suffix, value] = m;
    const key = `${service}.${method}`;
    const c = out.get(key) ?? { received: 0, handled: 0, failed: 0 };
    const v = Number(value);
    if (suffix === "created") {
      if (kind === "Rcv") c.created = Math.max(c.created ?? 0, v);
    } else if (kind === "Rcv") c.received += v;
    else if (kind === "Hdl") c.handled += v;
    else c.failed += v;
    out.set(key, c);
  }
  return out;
}

export function analyzeGrpc(
  services: Array<{ service: string; methods: string[] }>,
  after: Map<string, GrpcCounts>,
  before?: Map<string, GrpcCounts>,
): GrpcCoverage {
  const declared = new Set(services.flatMap((s) => s.methods.map((m) => `${s.service}.${m}`)));
  let phaseSplit: GrpcCoverage["phaseSplit"] = before ? "ok" : "no-baseline";
  if (before) {
    for (const [key, b] of before) {
      const a = after.get(key);
      const recreated = a?.created !== undefined && b.created !== undefined && a.created !== b.created;
      if (!a || recreated || a.received < b.received || a.handled < b.handled || a.failed < b.failed) {
        phaseSplit = "node-restarted";
        break;
      }
    }
  }
  const methods: Record<string, GrpcMethodCoverage> = {};
  for (const key of new Set([...after.keys(), ...(before?.keys() ?? [])])) {
    const a = after.get(key) ?? { received: 0, handled: 0, failed: 0 };
    const b = before?.get(key) ?? { received: 0, handled: 0, failed: 0 };
    const restarted = phaseSplit === "node-restarted";
    const entry: GrpcMethodCoverage = restarted
      ? { received: a.received + b.received, handled: a.handled + b.handled, failed: a.failed + b.failed }
      : { received: a.received, handled: a.handled, failed: a.failed };
    if (phaseSplit === "ok") {
      entry.tests = { received: a.received - b.received, handled: a.handled - b.handled, failed: a.failed - b.failed };
    }
    if (entry.received || entry.handled || entry.failed) methods[key] = entry;
  }
  const product = services.map((s) => ({ ...s, group: serviceGroup(s.service) })).filter((s) => s.group !== "hiero");
  const productMethods = new Set(product.flatMap((s) => s.methods.map((m) => `${s.service}.${m}`)));
  for (const key of Object.keys(methods)) {
    if (!productMethods.has(key) && serviceGroup(key.split(".")[0]) === "hiero") delete methods[key];
  }
  return {
    services: product,
    methods,
    notInSchema: Object.keys(methods)
      .filter((k) => !declared.has(k))
      .sort(),
    excluded: Object.entries(GRPC_NOT_COUNTED)
      .filter(([method]) => declared.has(method))
      .map(([method, reason]) => ({ method, reason })),
    phaseSplit,
  };
}

/** The service's methods that count in the coverage figures (GRPC_NOT_COUNTED dropped). */
export function countedMethods(g: GrpcCoverage, svc: { service: string; methods: string[] }): string[] {
  const excluded = new Set((g.excluded ?? []).map((x) => x.method));
  return svc.methods.filter((m) => !excluded.has(`${svc.service}.${m}`));
}

/** Called / total methods for the given groups, overall and during tests; GRPC_NOT_COUNTED excluded. */
export function grpcTotals(
  g: GrpcCoverage,
  groups: ReadonlyArray<ArmGroup>,
): { called: number; inTests: number; total: number } {
  let called = 0;
  let inTests = 0;
  let total = 0;
  for (const s of g.services) {
    if (!groups.includes(s.group)) continue;
    for (const m of countedMethods(g, s)) {
      total++;
      const c = g.methods[`${s.service}.${m}`];
      if (c?.received) called++;
      if (c?.tests?.received) inTests++;
    }
  }
  return { called, inTests, total };
}
