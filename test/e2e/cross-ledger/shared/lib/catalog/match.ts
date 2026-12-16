/**
 * Compatibility matching: every way a case's role pattern can bind to a scenario.
 *
 * A binding assigns each of the case's roles a network of the scenario, such that:
 *   - every requirement of a role is provided or unknown on its network;
 *   - the roles of each `distinct` group sit on different networks;
 *   - every route leg joins two networks the scenario connects, over an edge that can be derived
 *     and that provides every edge value the leg requires (an edge value is never unknown);
 *   - the case's own requirements hold. A scenario value resolves against the scenario. A node
 *     value resolves against the networks the binding uses: an `env` value on every one of them,
 *     since it describes the environment the case as a whole runs in, and any other node value on
 *     at least one.
 *
 * A binding is a probe when any requirement it depends on resolved unknown, and compatible
 * otherwise. A scenario that includes a network the harness doesn't provision is closed-world, as
 * that network is: an undeclared scenario axis is absent, so nothing probes someone else's network.
 */

import { deriveEdge, edgeHolds, isUnsupported, type Edge } from "./edges.js";
import { isExternal, levelOf, parseCapability, resolveCapability, type FactSet, type Resolution } from "./facts.js";
import type { CasePattern } from "./parse.js";

/** A scenario as matching sees it: what each network, each connection and the scenario itself provide. */
export interface ScenarioCapabilities {
  /**
   * Each network's node facts, including what the scenario adds to it, such as the components it
   * installs. Candidates are tried, and bindings reported, in this order.
   */
  networks: Record<string, FactSet>;
  /** Pairs of connected networks. A connection carries an edge in each direction. */
  connections: readonly (readonly [string, string])[];
  /** The scenario's own facts: its values on the scenario-level axes. */
  facts: FactSet;
}

/** A requirement that resolved unknown, and where: a network id, or SCENARIO. */
export interface Unknown {
  ref: string;
  on: string;
}

/** The `on` of an unknown that belongs to the scenario rather than to one network. */
export const SCENARIO = "scenario";

export interface Binding {
  /** Role → network id. */
  roles: Record<string, string>;
  /** Route leg → the edge it traverses. */
  edges: Record<string, Edge>;
  verdict: "compatible" | "probe";
  /** What made the binding a probe; empty when it is compatible. */
  unknown: Unknown[];
}

/** A binding's identity: its roles in name order, `role=network …`. */
export function bindingKey(roles: Readonly<Record<string, string>>): string {
  return Object.keys(roles)
    .sort()
    .map((role) => `${role}=${roles[role]}`)
    .join(" ");
}

/** Throws unless every name the pattern uses is one of its roles, and every requirement sits at a level that can provide it. */
function assertWellFormed(pattern: CasePattern): void {
  const roles = Object.keys(pattern.roles);
  for (const name of [...pattern.routes.flatMap((r) => [r.from, r.to]), ...pattern.distinct.flat()]) {
    if (!roles.includes(name)) throw new Error(`"${name}" is not a role of the pattern`);
  }
  for (const [role, { requires }] of Object.entries(pattern.roles)) {
    for (const ref of requires) {
      if (levelOf(ref) !== "node") throw new Error(`role ${role} requires ${ref}, which is not a node value`);
    }
  }
  for (const ref of pattern.requires) {
    if (levelOf(ref) === "edge") throw new Error(`${ref} is edge-level: edges are derived per route leg, so require it on the leg (routes[].requires)`);
  }
  for (const route of pattern.routes) {
    for (const ref of route.requires ?? []) {
      if (levelOf(ref) !== "edge") throw new Error(`route ${route.name} requires ${ref}, which is not an edge value`);
    }
  }
}

/** Resolve the case's scenario-level requirements: undefined if any is absent, else the ones that resolved unknown. */
function resolveScenario(refs: readonly string[], s: ScenarioCapabilities): Unknown[] | undefined {
  const closedWorld = Object.values(s.networks).some(isExternal);
  const unknown: Unknown[] = [];
  for (const ref of refs) {
    let resolution = resolveCapability(s.facts, ref);
    if (resolution === "unknown" && closedWorld) resolution = "absent";
    if (resolution === "absent") return undefined;
    if (resolution === "unknown") unknown.push({ ref, on: SCENARIO });
  }
  return unknown;
}

/**
 * For each role, the networks it can bind to, each with the role's requirements that resolved
 * unknown there. Undefined if some role can bind nowhere.
 */
function roleCandidates(pattern: CasePattern, s: ScenarioCapabilities): Map<string, Map<string, Unknown[]>> | undefined {
  const candidates = new Map<string, Map<string, Unknown[]>>();
  for (const [role, { requires }] of Object.entries(pattern.roles)) {
    const fits = new Map<string, Unknown[]>();
    for (const [id, facts] of Object.entries(s.networks)) {
      const resolutions = requires.map((ref) => ({ ref, resolution: resolveCapability(facts, ref) }));
      if (resolutions.some((r) => r.resolution === "absent")) continue;
      fits.set(id, resolutions.filter((r) => r.resolution === "unknown").map(({ ref }) => ({ ref, on: id })));
    }
    if (fits.size === 0) return undefined;
    candidates.set(role, fits);
  }
  return candidates;
}

/**
 * Resolve one of the case's node-level requirements against the networks a binding uses: an `env`
 * value must hold on every one of them, any other value on at least one.
 */
function resolveOnBound(ref: string, bound: string[], s: ScenarioCapabilities): { resolution: Resolution; unknownOn: string[] } {
  const results = bound.map((id) => ({ id, resolution: resolveCapability(s.networks[id], ref) }));
  const unknownOn = results.filter((r) => r.resolution === "unknown").map((r) => r.id);
  const onEvery = parseCapability(ref).axis === "env";
  const provided = (r: { resolution: Resolution }) => r.resolution === "provided";
  if (onEvery ? results.every(provided) : results.some(provided)) return { resolution: "provided", unknownOn: [] };
  if (onEvery && results.some((r) => r.resolution === "absent")) return { resolution: "absent", unknownOn: [] };
  return unknownOn.length > 0 ? { resolution: "unknown", unknownOn } : { resolution: "absent", unknownOn: [] };
}

/** Every binding of `pattern` on `s`, compatible or probe, ordered by role (in declaration order), then by network (in `s.networks` order). */
export function matchCase(pattern: CasePattern, s: ScenarioCapabilities): Binding[] {
  assertWellFormed(pattern);
  const roles = Object.keys(pattern.roles);
  const networkIds = Object.keys(s.networks);

  // Scenario values can rule the scenario out before any search; node values wait for a complete binding.
  const scenarioUnknown = resolveScenario(pattern.requires.filter((ref) => levelOf(ref) === "scenario"), s);
  const nodeRequires = pattern.requires.filter((ref) => levelOf(ref) === "node");
  const candidates = roleCandidates(pattern, s);
  if (scenarioUnknown === undefined || candidates === undefined) return [];

  const edges = new Map<string, Edge | undefined>();
  const edgeBetween = (a: string, b: string): Edge | undefined => {
    const key = `${a}>${b}`;
    if (!edges.has(key)) {
      const connected = s.connections.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
      const edge = connected ? deriveEdge(s.networks[a], s.networks[b]) : undefined;
      edges.set(key, edge === undefined || isUnsupported(edge) ? undefined : edge);
    }
    return edges.get(key);
  };

  const assigned: Record<string, string> = {};
  const legsHold = () =>
    pattern.routes.every(({ from, to, requires }) => {
      const [a, b] = [assigned[from], assigned[to]];
      if (a === undefined || b === undefined) return true;
      const edge = a === b ? undefined : edgeBetween(a, b);
      return edge !== undefined && edgeHolds(edge, requires ?? []);
    });
  const distinctHolds = (role: string, id: string) =>
    pattern.distinct.every((group) => !group.includes(role) || group.every((other) => other === role || assigned[other] !== id));

  const bindings: Binding[] = [];
  const emit = () => {
    const bound = [...new Set(Object.values(assigned))];
    // Keyed by requirement and place, so a requirement two roles share on one network counts once.
    const unknown = new Map<string, Unknown>();
    const note = (u: Unknown) => unknown.set(`${u.ref} ${u.on}`, u);
    scenarioUnknown.forEach(note);
    for (const role of roles) candidates.get(role)!.get(assigned[role])!.forEach(note);
    for (const ref of nodeRequires) {
      const { resolution, unknownOn } = resolveOnBound(ref, bound, s);
      if (resolution === "absent") return;
      for (const on of unknownOn) note({ ref, on });
    }
    bindings.push({
      roles: Object.fromEntries(roles.map((role) => [role, assigned[role]])),
      edges: Object.fromEntries(pattern.routes.map(({ name, from, to }) => [name, edgeBetween(assigned[from], assigned[to])!])),
      verdict: unknown.size > 0 ? "probe" : "compatible",
      unknown: [...unknown.values()],
    });
  };

  // Backtracking, most constrained role first. The sort is stable, so ties keep declaration order.
  const order = [...roles].sort((a, b) => candidates.get(a)!.size - candidates.get(b)!.size);
  const assign = (i: number): void => {
    if (i === order.length) return emit();
    const role = order[i];
    for (const id of candidates.get(role)!.keys()) {
      if (!distinctHolds(role, id)) continue;
      assigned[role] = id;
      if (legsHold()) assign(i + 1);
      delete assigned[role];
    }
  };
  assign(0);

  const rank = (b: Binding) => roles.map((role) => networkIds.indexOf(b.roles[role]));
  return bindings.sort((x, y) => {
    const [rx, ry] = [rank(x), rank(y)];
    const i = rx.findIndex((v, j) => v !== ry[j]);
    return i < 0 ? 0 : rx[i] - ry[i];
  });
}
