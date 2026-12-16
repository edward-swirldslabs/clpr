/**
 * Handle eligibility: whether a test's code can reach a network the binding assigns to a role.
 *
 * A role's handle kind is the `role:*` value the role requires. When that kind has implementations
 * (catalog/handles.ts), the role's network must provide every requirement of at least one of them,
 * and "unknown" isn't enough: a probe asks whether a network can do something, but without an
 * implementation the test code can't run there at all. A role whose kind has no implementations yet
 * isn't checked.
 */

import { HANDLES, type HandleImplementation, type HandleKind } from "#catalog/handles.js";
import { parseCapability, resolveCapability, type FactSet } from "./facts.js";

/** The role value a role requires, which names its handle's kind. */
export function roleKind(requires: readonly string[]): string | undefined {
  for (const ref of requires) {
    const { axis, value } = parseCapability(ref);
    if (axis === "role") return value;
  }
  return undefined;
}

export function isHandleKind(kind: string | undefined): kind is HandleKind {
  return kind !== undefined && Object.hasOwn(HANDLES, kind);
}

/** A kind's implementations, in the order they are tried. */
export function implementationsOf(kind: HandleKind): [string, HandleImplementation][] {
  return Object.entries(HANDLES[kind]);
}

/** The first implementation of `kind` whose every requirement `facts` provides. */
export function implementationFor(kind: HandleKind, facts: FactSet): string | undefined {
  return implementationsOf(kind).find(([, impl]) => impl.requires.every((ref) => resolveCapability(facts, ref) === "provided"))?.[0];
}

/** What each implementation of `kind` needs: `evm needs interface:evm`. */
export function needsOf(kind: HandleKind): string {
  return implementationsOf(kind)
    .map(([id, impl]) => `${id} needs ${impl.requires.join(" + ")}`)
    .join("; ");
}

/** A role whose network no implementation of its handle fits. */
export interface HandleGap {
  role: string;
  network: string;
  kind: HandleKind;
  /** What each implementation needs: `evm needs interface:evm`. */
  needs: string;
}

/** The roles of an assignment whose network no implementation of the role's handle fits. */
export function missingHandles(
  roles: Record<string, { requires: readonly string[] }>,
  assignment: Readonly<Record<string, string>>,
  factsOf: (network: string) => FactSet,
): HandleGap[] {
  const gaps: HandleGap[] = [];
  for (const [role, { requires }] of Object.entries(roles)) {
    const kind = roleKind(requires);
    if (!isHandleKind(kind)) continue;
    const network = assignment[role];
    if (implementationFor(kind, factsOf(network)) === undefined) gaps.push({ role, network, kind, needs: needsOf(kind) });
  }
  return gaps;
}

/** A gap as one phrase: `<role> on <network>: no <kind> handle implementation fits (<needs>)`. */
export function formatHandleGap(gap: HandleGap): string {
  return `${gap.role} on ${gap.network}: no ${gap.kind} handle implementation fits (${gap.needs})`;
}
