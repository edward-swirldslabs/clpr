/**
 * The gap report: what no scheduled run exercises. It is computed from the catalog alone, so it
 * needs no cluster and no results.
 *
 * A case executes in a scenario when a test that carries its ID is in a file the scenario runs, once
 * per binding of the case on the scenario whose roles a handle implementation can reach (handles.ts).
 * An execution is scheduled when its scenario is in its product's default set. A case's scheduling
 * requirements (`schedule:`) don't narrow it: the nightly lifts them, so a binding only they rule out
 * still runs on a schedule. What an execution exercises: inventory.ts, `exercised`.
 */

import { CAPABILITIES, IMPLEMENTATIONS, type Axis } from "#catalog/capabilities.js";
import { NETWORKS } from "#catalog/networks.js";
import { nodeFacts, parseCapability, valueSatisfies } from "./facts.js";
import { formatHandleGap, missingHandles } from "./handles.js";
import { HARNESS_RULES, type CatalogScenario } from "./instances.js";
import {
  consumes,
  covers,
  exercised,
  indexCatalog,
  potentialEdges,
  providersOf,
  registeredValues,
  requirementsOf,
  signature,
  unprovided,
  type CatalogInput,
  type PotentialEdge,
} from "./inventory.js";
import { matchCase, type Binding, type ScenarioCapabilities } from "./match.js";
import type { TestCase } from "./parse.js";
import { bindingKey } from "./plan.js";
import type { UnsatisfiableValue } from "./planner.js";

/** Why a case has no scheduled execution, in the order the report tries them. */
export const CASE_REASONS = {
  blocker: "open blocker",
  missing: "missing capability",
  deferred: "deferred",
  "not-implemented": "not implemented",
  "no-test": "no test carries its ID",
  "no-scenario": "no scenario runs its test",
  "no-handle": "no handle implementation fits",
  "no-binding": "no binding where it runs",
  "opt-in": "only opt-in scenarios run it",
} as const;
export type CaseReason = keyof typeof CASE_REASONS;

export interface ValueGap {
  ref: string;
  providedBy: string;
  why: string;
}

export interface CaseGap {
  product: string;
  id: string;
  area: string;
  lifecycle: string;
  reason: CaseReason;
  detail: string;
}

export interface ProductSummary {
  product: string;
  /** The scenarios in the product's default set. */
  scheduled: string[];
  /** Every case. */
  cases: number;
  /** Of those, the ones with at least one scheduled execution. */
  scheduledCases: number;
  scheduledExecutions: number;
}

export interface GapReport {
  products: ProductSummary[];
  /** Values some case depends on, with no scheduled execution that isn't a probe. */
  values: ValueGap[];
  /** Values no case depends on; an orphan has no provider either. */
  unused: { ref: string; orphan: boolean }[];
  cases: CaseGap[];
  /** Each network's undeclared node axes (an undeclared axis resolves unknown). */
  undeclared: { network: string; axes: string[] }[];
  /** Provisional values nothing provides yet. */
  provisional: { ref: string; expires?: string }[];
}

const list = (items: readonly string[]) => items.join(", ");

function edgeLabel(e: PotentialEdge): string {
  return `${e.from}→${e.to}${e.scenarios.length > 0 ? ` (${list(e.scenarios)})` : ""}`;
}

/** Why no scheduled execution exercises a value some case depends on. */
function valueGap(ref: string, input: CatalogInput, edges: PotentialEdge[], unknown: ReadonlySet<string> | undefined, live: TestCase[]): ValueGap {
  const { axis, value } = parseCapability(ref);
  const level = CAPABILITIES[axis].level;
  const p = providersOf(ref, input.scenarios, edges);
  const scheduled = input.scenarios.filter((s) => s.scheduled && p.scenarios.includes(s.id)).map((s) => s.id);

  // A prover or verifier value has an IMPLEMENTATIONS entry; any other edge value (rotation) is only derived.
  const table: Record<string, readonly { repo: string }[]> | undefined = Object.hasOwn(IMPLEMENTATIONS, axis)
    ? IMPLEMENTATIONS[axis as keyof typeof IMPLEMENTATIONS]
    : undefined;
  let providedBy: string;
  if (level === "edge") {
    const repos = [...new Set((table?.[value] ?? []).map((i) => i.repo))];
    if (p.edges.length > 0) providedBy = list(p.edges.map(edgeLabel));
    else providedBy = repos.length > 0 ? `implemented in ${list(repos)}` : "";
  } else if (level === "scenario") {
    providedBy = list(p.scenarios);
  } else {
    providedBy = list(p.networks);
  }

  const proof = (v: string) => v.split("@")[0];
  const hasProof = (v: string) => Object.values(NETWORKS).some((n) => n.facts.proof === v);
  let why: string;
  if (unknown) {
    why = `only probe bindings: undeclared ${list([...unknown])}`;
  } else if (level === "edge" && p.edges.length === 0) {
    if (table === undefined) {
      why = "no edge between two catalog networks derives it";
    } else {
      const needed = axis === "prover" ? value : proof(value);
      why = hasProof(needed) ? `no network's CLPR service runs in ${value.split("@")[1]}` : `no network has proof:${needed}`;
    }
  } else if (level === "node" && p.networks.length === 0) {
    why = "no network declares it";
  } else if (level === "scenario" && p.scenarios.length === 0) {
    why = axis === "harness" && HARNESS_RULES[value as keyof typeof HARNESS_RULES] === null ? "the harness doesn't provide it" : "no scenario provides it";
  } else if (p.scenarios.length === 0) {
    why = level === "edge" ? "no scenario connects them" : `no scenario includes ${list(p.networks)}`;
  } else if (scheduled.length === 0) {
    why = `only opt-in scenarios provide it: ${list(p.scenarios)}`;
  } else {
    // Name the cases that ask for it by name; every case on an axis it is sensitive to would be too many.
    const asking = live.filter((c) => requirementsOf(c).some((r) => r.axis === axis && valueSatisfies(value, r.value)));
    const shown = asking.slice(0, 5).map((c) => `${c.id} (${c.status.lifecycle})`);
    const more = asking.length > shown.length ? `, and ${asking.length - shown.length} more` : "";
    const provide = scheduled.length === 1 ? "provides" : "provide";
    why = `${list(scheduled)} ${provide} it, but no scheduled case exercises it${shown.length > 0 ? `: required by ${list(shown)}${more}` : ""}`;
  }
  return { ref, providedBy: providedBy || "—", why };
}

export function gapReport(input: CatalogInput): GapReport {
  const index = indexCatalog(input);
  const edges = potentialEdges(input.scenarios);
  const live = input.areas.flatMap((area) => area.cases);
  const products = [...new Set(input.areas.map((area) => area.product))].sort();

  const covered = new Set<string>();
  const probed = new Map<string, Set<string>>();
  const cases: CaseGap[] = [];
  const summaries: ProductSummary[] = [];

  for (const product of products) {
    const scenarios = input.scenarios.filter((s) => s.product === product);
    let scheduledCases = 0;
    let scheduledExecutions = 0;

    for (const c of live.filter((x) => x.product === product)) {
      const titles = index.titles.get(product)?.get(c.id) ?? [];
      const running = new Set(titles.map((t) => t.file));
      const runIt = scenarios.filter((s) => s.files.some((f) => running.has(f)));
      // A binding whose role no handle implementation can reach doesn't execute; a scheduled one is named.
      const unreachable = new Set<string>();
      // A binding found in several of a preset's instances is one execution, exercising what each of them provides.
      const bound = runIt
        .map((s) => {
          const found = new Map<string, { b: Binding; in: ScenarioCapabilities[] }>();
          // Of equivalent bindings (equal signatures), one executes: the first found, compatible over probe.
          const kept = new Map<string, string>();
          for (const instance of s.instances) {
            for (const b of matchCase(c, instance)) {
              const gaps = missingHandles(c.roles, b.roles, (network) => instance.networks[network]);
              if (s.scheduled) gaps.forEach((g) => unreachable.add(formatHandleGap(g)));
              if (gaps.length > 0) continue;
              const key = bindingKey(b.roles);
              const seen = found.get(key);
              if (seen) {
                seen.in.push(instance);
                if (b.verdict === "compatible" && seen.b.verdict !== "compatible") seen.b = b;
                continue;
              }
              const sig = signature(c, instance, b);
              const equivalent = kept.get(sig);
              if (equivalent !== undefined) {
                if (b.verdict !== "compatible" || found.get(equivalent)!.b.verdict === "compatible") continue;
                found.delete(equivalent);
              }
              kept.set(sig, key);
              found.set(key, { b, in: [instance] });
            }
          }
          return { s, bindings: [...found.values()] };
        })
        .filter((x) => x.bindings.length > 0);

      const onSchedule = bound.filter((x) => x.s.scheduled);
      for (const { bindings } of onSchedule) {
        for (const { b, in: instances } of bindings) {
          scheduledExecutions += 1;
          for (const ref of new Set(instances.flatMap((instance) => [...exercised(c, instance, b)]))) {
            if (b.verdict === "compatible") covered.add(ref);
            else for (const u of b.unknown) bucketAdd(probed, ref, `${u.ref} on ${u.on}`);
          }
        }
      }
      if (onSchedule.length > 0) {
        scheduledCases += 1;
        continue;
      }

      const gap = (reason: CaseReason, detail: string) =>
        cases.push({ product, id: c.id, area: c.area, lifecycle: c.status.lifecycle, reason, detail });
      const missing = unprovided(c, scenarios.flatMap((s) => s.instances));
      const optIn = bound.map((x) => x.s.id);
      if (c.status.blockedBy?.length) gap("blocker", list(c.status.blockedBy));
      else if (missing.length > 0) gap("missing", list(missing));
      else if (c.status.deferred) gap("deferred", c.status.deferred);
      else if (c.status.lifecycle !== "implemented") {
        gap("not-implemented", list((c.coveredBy ?? []).map((cb) => `${cb.kind === "full" ? "covered" : "covered in part"} by ${cb.case}`)));
      } else if (titles.length === 0) gap("no-test", "");
      else if (runIt.length === 0) gap("no-scenario", list([...running]));
      else if (unreachable.size > 0) gap("no-handle", list([...unreachable]));
      else if (runIt.some((s) => s.scheduled)) {
        const where = runIt.filter((s) => s.scheduled).map((s) => s.id);
        gap("no-binding", `${list(where)}${optIn.length > 0 ? `; binds in ${list(optIn)}` : ""}`);
      } else if (optIn.length > 0) gap("opt-in", list(optIn));
      else gap("no-binding", `${list(runIt.map((s) => s.id))}, all opt-in`);
    }

    summaries.push({
      product,
      scheduled: scenarios.filter((s) => s.scheduled).map((s) => s.id),
      cases: live.filter((c) => c.product === product).length,
      scheduledCases,
      scheduledExecutions,
    });
  }

  // A value probes covered only when nothing covers it outright.
  for (const ref of [...probed.keys()]) if (covered.has(ref)) probed.delete(ref);

  const values: ValueGap[] = [];
  const unused: GapReport["unused"] = [];
  for (const ref of registeredValues()) {
    const parsed = parseCapability(ref);
    if (!live.some((c) => consumes(c, parsed))) {
      const p = providersOf(ref, input.scenarios, edges);
      const orphan = CAPABILITIES[parsed.axis].level !== "edge" && p.networks.length === 0 && p.scenarios.length === 0;
      unused.push({ ref, orphan });
    } else if (!covers(covered, ref)) {
      values.push(valueGap(ref, input, edges, probed.get(ref), live));
    }
  }

  const nodeAxes = (Object.entries(CAPABILITIES) as [Axis, { level: string }][])
    .filter(([, def]) => def.level === "node")
    .map(([axis]) => axis);
  const undeclared = Object.values(NETWORKS)
    .map((def) => ({ network: def.id, axes: nodeAxes.filter((axis) => !Object.hasOwn(nodeFacts(def), axis)) }))
    .filter((n) => n.axes.length > 0);

  const provisional = registeredValues()
    .filter((ref) => {
      const { axis, value } = parseCapability(ref);
      const def = (CAPABILITIES[axis].values as Record<string, { status?: string }>)[value];
      const p = providersOf(ref, input.scenarios, edges);
      return def.status === "provisional" && p.networks.length === 0 && p.scenarios.length === 0 && p.edges.length === 0;
    })
    .map((ref) => {
      const { axis, value } = parseCapability(ref);
      return { ref, expires: (CAPABILITIES[axis].values as Record<string, { expires?: string }>)[value].expires };
    });

  const order = Object.keys(CASE_REASONS);
  cases.sort((a, b) => a.product.localeCompare(b.product) || order.indexOf(a.reason) - order.indexOf(b.reason));
  return { products: summaries, values, unused, cases, undeclared, provisional };
}

function bucketAdd(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}

const code = (s: string) => `\`${s}\``;

/**
 * A plan file's `unsatisfiable` records, the values a run's focus names that no shard of its plan provides;
 * none when the field is absent (a run with no focus) or malformed.
 */
export function noE2ePathOf(plan: unknown): UnsatisfiableValue[] {
  const records = (plan as { unsatisfiable?: unknown } | null)?.unsatisfiable;
  if (!Array.isArray(records)) return [];
  return records.filter((r): r is UnsatisfiableValue => typeof r?.value === "string" && Array.isArray(r.from) && typeof r.reason === "string");
}

/**
 * The report as markdown: for a terminal, a PR check's summary or a run's job summary. With a run's
 * plan, `noE2ePath` adds the values its change names that no e2e path exercises.
 */
export function renderGapReport(report: GapReport, noE2ePath: readonly UnsatisfiableValue[] = []): string {
  const out: string[] = ["## Gap report", ""];
  out.push(
    "What no scheduled run exercises. Scheduled means in a product's default scenarios (`enabledByDefault`), the set PR, push and nightly runs provision:",
    "",
  );
  for (const p of report.products) {
    out.push(
      `- **${p.product}**: ${list(p.scheduled.map(code))}. ${p.scheduledCases} of ${p.cases} cases scheduled, in ${p.scheduledExecutions} executions (case × binding).`,
    );
  }

  out.push("", "### Capability values with no scheduled execution", "");
  if (report.values.length === 0) {
    out.push("None.");
  } else {
    out.push("| Value | Provided by | Why |", "|---|---|---|");
    for (const v of report.values) out.push(`| ${code(v.ref)} | ${v.providedBy} | ${v.why} |`);
  }
  if (noE2ePath.length > 0) {
    out.push("", "### Values this run's change names that no e2e path exercises", "");
    out.push("| Value | From | Why |", "|---|---|---|");
    for (const u of noE2ePath) out.push(`| ${code(u.value)} | ${list(u.from.map(code))} | ${u.reason} |`);
  }
  if (report.unused.length > 0) {
    const shown = report.unused.map((u) => `${code(u.ref)}${u.orphan ? " (orphan: nothing provides it either)" : ""}`);
    out.push("", `Values no case depends on: ${list(shown)}.`);
  }

  out.push("", "### Cases with no scheduled execution", "");
  if (report.cases.length === 0) out.push("None.");
  for (const product of [...new Set(report.cases.map((c) => c.product))]) {
    const gaps = report.cases.filter((c) => c.product === product);
    const counts = Object.entries(CASE_REASONS)
      .map(([reason, label]) => [label, gaps.filter((c) => c.reason === reason).length] as const)
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `${label}: ${n}`);
    out.push(`<details><summary><b>${product}</b>: ${gaps.length} cases (${counts.join(" · ")})</summary>`, "");
    out.push("| Case | Area | Lifecycle | Why |", "|---|---|---|---|");
    for (const c of gaps) {
      out.push(`| ${c.id} | ${c.area} | ${c.lifecycle} | ${CASE_REASONS[c.reason]}${c.detail ? `: ${c.detail}` : ""} |`);
    }
    out.push("", "</details>", "");
  }

  out.push("", "### Networks", "");
  if (report.undeclared.length === 0) {
    out.push("Every network declares every axis.");
  } else {
    out.push("Undeclared axes. A case that requires a value on one binds there as a non-gating probe.", "");
    out.push("| Network | Undeclared |", "|---|---|");
    for (const n of report.undeclared) out.push(`| ${n.network} | ${list(n.axes.map(code))} |`);
  }
  out.push("", "Provisional values nothing provides yet:");
  out.push(
    report.provisional.length === 0
      ? "none."
      : list(report.provisional.map((p) => `${code(p.ref)}${p.expires ? ` (expires ${p.expires})` : ""}`)) + ".",
  );
  return `${out.join("\n")}\n`;
}
