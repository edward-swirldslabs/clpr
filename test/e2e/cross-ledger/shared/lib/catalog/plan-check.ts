/**
 * The plan-time check: every capability value a plan's shards provide, that a case the plan asks for
 * depends on, has a planned execution that exercises it. So a network can't bring a value into a
 * shard, a proof type of its own say, with nothing there to test it.
 *
 * A value is present in a shard when one of the shard's instances provides it: a node value of one of
 * its networks (with the components installed there), an edge value of either direction of one of its
 * connections (its prover and verifier, and `rotation:followed` where the destination's anchor follows
 * the source's signing set), or one of its scenario values. What an execution exercises is what the gap
 * report counts (inventory.ts, `exercised`), and an execution in any shard of the plan counts, as does one
 * that only a case's scheduling requirements hold back (the nightly lifts them). A value
 * no case the plan asks for depends on is left out: no plan could exercise it, and the gap report
 * names it. So is a value only a probe slice provides.
 *
 * It also checks that each shard runs a case that builds on others (`buildsOn`) only on a binding where one of
 * them runs too: the planner adds them (builds-on.ts), so a finding here is the planner's defect.
 */

import type { Axis } from "#catalog/capabilities.js";
import { missingEarlier } from "./builds-on.js";
import { GUIDES, type Finding } from "./check.js";
import { deriveEdge, edgeValues, isUnsupported } from "./edges.js";
import { isRegistered, parseCapability, type FactSet } from "./facts.js";
import { consumes, covers, exercised } from "./inventory.js";
import { bindingKey } from "./match.js";
import type { CaseNote, Plan, PlannedShard } from "./planner.js";

/** A value present in a plan's shards that no planned execution exercises. */
export interface UncoveredValue {
  ref: string;
  /** The shards it is present in. */
  shards: string[];
  /** The cases the plan asks for that depend on it. */
  consumers: string[];
}

function addFacts(out: Set<string>, facts: FactSet): void {
  for (const [axis, values] of Object.entries(facts) as [Axis, readonly string[] | undefined][]) {
    for (const value of values ?? []) if (isRegistered(axis, value)) out.add(`${axis}:${value}`);
  }
}

/** The values a shard's instances provide. */
export function presentValues(shard: PlannedShard): Set<string> {
  const out = new Set<string>();
  for (const { capabilities: s } of shard.instances) {
    for (const facts of Object.values(s.networks)) addFacts(out, facts);
    addFacts(out, s.facts);
    for (const [a, b] of s.connections) {
      for (const [from, to] of [
        [a, b],
        [b, a],
      ]) {
        const edge = deriveEdge(s.networks[from], s.networks[to]);
        if (isUnsupported(edge)) continue;
        for (const ref of edgeValues(edge)) out.add(ref);
      }
    }
  }
  return out;
}

/** The values present in the plan's shards that a case it asks for depends on and no planned execution exercises. */
export function uncoveredValues(plan: Plan): UncoveredValue[] {
  const covered = new Set<string>();
  // An execution a scheduling requirement holds back still counts: the nightly lifts it, so it is scheduled.
  for (const e of [...plan.shards.flatMap((shard) => shard.executions), ...(plan.heldBack ?? [])]) {
    for (const { capabilities } of e.in) exercised(e.case, capabilities, e.binding).forEach((v) => covered.add(v));
  }
  const present = new Map<string, string[]>();
  // A probe slice runs only the cases tagged probe, by design: the values it brings are exercised in its
  // network's full shard, on the nightly, so they aren't its gaps.
  for (const shard of plan.shards.filter((s) => !s.slice)) {
    for (const ref of presentValues(shard)) present.set(ref, [...(present.get(ref) ?? []), shard.id]);
  }
  const uncovered: UncoveredValue[] = [];
  for (const [ref, shards] of present) {
    if (covers(covered, ref)) continue;
    const parsed = parseCapability(ref);
    const consumers = plan.eligible.filter((c) => consumes(c, parsed)).map((c) => c.id);
    if (consumers.length > 0) uncovered.push({ ref, shards, consumers });
  }
  return uncovered;
}

/** An execution of a case that builds on others, in a shard that runs none of them on its binding. */
export interface MissingEarlier {
  shard: string;
  case: string;
  binding: string;
  /** The cases it builds on. */
  missing: string[];
}

/** Each execution of the plan whose case builds on others (`buildsOn`) where its shard runs none of them on its binding. */
export function missingEarlierCases(plan: Pick<Plan, "shards">): MissingEarlier[] {
  return plan.shards.flatMap((shard) => {
    const on = new Map<string, Set<string>>();
    for (const e of shard.executions) {
      const key = `${e.case.area} ${bindingKey(e.binding.roles)}`;
      on.set(key, (on.get(key) ?? new Set()).add(e.case.id));
    }
    return shard.executions.flatMap((e) => {
      const binding = bindingKey(e.binding.roles);
      const missing = missingEarlier(e.case, on.get(`${e.case.area} ${binding}`)!);
      return missing.length > 0 ? [{ shard: shard.id, case: e.case.id, binding, missing }] : [];
    });
  });
}

/** A missing earlier case as one phrase. */
export const describeMissingEarlier = (m: MissingEarlier): string =>
  `shard ${m.shard} runs ${m.case} on {${m.binding}} without the case${m.missing.length === 1 ? "" : "s"} it builds on (${m.missing.join(", ")})`;

const SHOWN = 5;

/** A value's gap as one phrase. */
export function describeGap(gap: UncoveredValue): string {
  const shown = gap.consumers.slice(0, SHOWN);
  const more = gap.consumers.length > shown.length ? `, and ${gap.consumers.length - shown.length} more` : "";
  const where = `${gap.shards.length === 1 ? "shard" : "shards"} ${gap.shards.join(", ")}`;
  return `${gap.ref} is in ${where}, and no planned execution exercises it; the cases that depend on it: ${shown.join(", ")}${more}`;
}

/** The check's result for a terminal. */
export function renderUncovered(gaps: readonly UncoveredValue[]): string {
  if (gaps.length === 0) {
    return "plan-time check: every capability value in the plan's shards that a case it runs depends on has a planned execution\n";
  }
  const lines = [`plan-time check failed: ${gaps.length} capability value(s) in the plan's shards have no planned execution:`];
  for (const gap of gaps) lines.push(`  ${describeGap(gap)}`);
  return `${lines.join("\n")}\n`;
}

/** A nightly primary's gap (planner.ts, `primaryGaps`) as one phrase. */
export const describePrimaryGap = (gap: CaseNote) => `${gap.case.id}: ${gap.reason}`;

/**
 * Each gap of each plan, each execution of the pull request's primary a nightly plan drops, and each case it runs
 * without the cases it builds on, as a catalog:check finding.
 */
export function planFindings(plans: readonly Plan[]): Finding[] {
  // On an external environment the cause isn't this repo's to fix: what is deployed there is deployed, and its
  // entry leaves undeclared what isn't confirmed. A gap there says which cases that keeps out, so it warns.
  return plans.flatMap((plan) => [
    ...[...uncoveredValues(plan).map(describeGap), ...(plan.primaryGaps ?? []).map(describePrimaryGap)].map((gap) => ({
      level: plan.profile.environment === undefined ? ("error" as const) : ("warning" as const),
      check: "plan" as const,
      message: `${plan.product}, profile ${plan.profile.id}: ${gap}`,
      guide: GUIDES.plan,
    })),
    ...missingEarlierCases(plan).map((m) => ({
      level: "error" as const,
      check: "plan" as const,
      message: `${plan.product}, profile ${plan.profile.id}: ${describeMissingEarlier(m)}`,
      guide: GUIDES.plan,
    })),
  ]);
}
