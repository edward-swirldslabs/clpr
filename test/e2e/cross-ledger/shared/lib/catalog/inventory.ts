/**
 * What the checks and the gap report both read: the test catalog indexed by product and ID, the test
 * titles that carry each ID, and what provides and what consumes each capability value.
 */

import { CAPABILITIES, type Axis } from "#catalog/capabilities.js";
import { NETWORKS } from "#catalog/networks.js";
import { deriveEdge, edgeFacts, edgeHolds, isUnsupported, type Edge } from "./edges.js";
import { nodeFacts, parseCapability, resolveCapability, valueSatisfies, type CapabilityRef, type FactSet } from "./facts.js";
import type { BindingScan } from "./bindings.js";
import type { CatalogScenario } from "./instances.js";
import type { Binding, ScenarioCapabilities } from "./match.js";
import type { AreaFile, CatalogProblem, TestCase } from "./parse.js";
import type { PlannerProduct } from "./planner.js";
import type { TestTitle } from "./collect.js";

/** Everything the checks and the gap report read. */
export interface CatalogInput {
  areas: AreaFile[];
  /** What reading the test catalog found wrong (readCatalog). */
  problems: CatalogProblem[];
  /** Every scenario of every product, scheduled or not. */
  scenarios: CatalogScenario[];
  /** Every test title in the files the scenarios run, as vitest lists them (collect.ts). */
  titles: TestTitle[];
  /** The binding rules, read from each e2e file the scenarios run (bindings.ts). */
  bindings?: BindingScan[];
  /** Files whose tests vitest couldn't list (collect.ts). */
  collectFailures?: { file: string; message: string }[];
  /** What the planner reads of each product (planner.ts). */
  products?: PlannerProduct[];
}

/** The test catalog by product: each case by ID. */
export interface CaseIndex {
  cases: Map<string, Map<string, TestCase>>;
  /** product → ID → the titles carrying it. */
  titles: Map<string, Map<string, TestTitle[]>>;
}

function bucket<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = make();
    map.set(key, value);
  }
  return value;
}

/** The product a repo-relative file belongs to, or undefined for shared code. */
export function productOf(file: string, products: Iterable<string>): string | undefined {
  const top = file.split("/")[0];
  return [...products].includes(top) ? top : undefined;
}

/**
 * Index the catalog. A case ID that repeats keeps its first entry (check.ts reports the rest). A
 * title in shared code counts for each product that knows its ID.
 */
export function indexCatalog(input: Pick<CatalogInput, "areas" | "titles">): CaseIndex {
  const index: CaseIndex = { cases: new Map(), titles: new Map() };
  for (const area of input.areas) {
    const cases = bucket(index.cases, area.product, () => new Map<string, TestCase>());
    for (const c of area.cases) if (!cases.has(c.id)) cases.set(c.id, c);
  }
  const products = [...index.cases.keys()];
  const knows = (product: string, id: string) => index.cases.get(product)?.has(id);
  for (const title of input.titles) {
    const owner = productOf(title.file, products);
    for (const id of title.ids) {
      for (const product of owner ? [owner] : products.filter((p) => knows(p, id))) {
        bucket(bucket(index.titles, product, () => new Map()), id, () => []).push(title);
      }
    }
  }
  return index;
}

/** Every registered value, as `axis:value`, in registry order. */
export function registeredValues(): string[] {
  return (Object.entries(CAPABILITIES) as [Axis, { values: Record<string, unknown> }][]).flatMap(([axis, def]) =>
    Object.keys(def.values).map((value) => `${axis}:${value}`),
  );
}

/** A directed edge between two catalog networks, with the presets whose instances connect them. */
export interface PotentialEdge {
  from: string;
  to: string;
  edge: Edge;
  scenarios: string[];
}

/** Every edge derivable between two catalog networks, whether or not any scenario connects them. */
export function potentialEdges(scenarios: readonly CatalogScenario[]): PotentialEdge[] {
  const ids = Object.keys(NETWORKS);
  const edges: PotentialEdge[] = [];
  for (const from of ids) {
    for (const to of ids) {
      if (from === to) continue;
      const edge = deriveEdge(nodeFacts(NETWORKS[from]), nodeFacts(NETWORKS[to]));
      if (isUnsupported(edge)) continue;
      const connects = (s: CatalogScenario) =>
        s.instances.some((i) => i.connections.some(([a, b]) => (a === from && b === to) || (a === to && b === from)));
      edges.push({ from, to, edge, scenarios: scenarios.filter(connects).map((s) => s.id) });
    }
  }
  return edges;
}

/** What provides a value. */
export interface Providers {
  /** Node values: the catalog networks that hold it. */
  networks: string[];
  /** Edge values: the edges that derive it. */
  edges: PotentialEdge[];
  /** The presets that provide it, on a network, an edge their instances connect, or as a scenario value. */
  scenarios: string[];
}

export function providersOf(ref: string, scenarios: readonly CatalogScenario[], edges: readonly PotentialEdge[]): Providers {
  const { axis, value } = parseCapability(ref);
  const level = CAPABILITIES[axis].level;
  if (level === "edge") {
    const deriving = edges.filter((e) => (edgeFacts(e.edge)[axis] ?? []).some((held) => valueSatisfies(held, value)));
    return { networks: [], edges: deriving, scenarios: [...new Set(deriving.flatMap((e) => e.scenarios))] };
  }
  if (level === "scenario") {
    const provides = (s: CatalogScenario) => s.instances.some((i) => resolveCapability(i.facts, ref) === "provided");
    return { networks: [], edges: [], scenarios: scenarios.filter(provides).map((s) => s.id) };
  }
  const networks = Object.values(NETWORKS)
    .filter((def) => resolveCapability(nodeFacts(def), ref) === "provided")
    .map((def) => def.id);
  const onNetwork = (s: CatalogScenario) =>
    s.instances.some((i) => Object.values(i.networks).some((facts) => resolveCapability(facts, ref) === "provided"));
  return { networks, edges: [], scenarios: scenarios.filter(onNetwork).map((s) => s.id) };
}

/** The axes of the slots (`<owner>.<axis>`) a case is sensitive to, or every default slot when it declares no `varies`. */
export function sensitiveSlots(c: Pick<TestCase, "roles" | "routes" | "varies">): string[] {
  return c.varies ?? defaultSlots(c);
}

/** Every default-sensitive node axis on each role, and every default-sensitive edge axis on each leg. */
export function defaultSlots(c: Pick<TestCase, "roles" | "routes">): string[] {
  const axes = (level: "node" | "edge") =>
    (Object.entries(CAPABILITIES) as [Axis, { level: string; defaultSensitive: boolean }][])
      .filter(([, def]) => def.level === level && def.defaultSensitive)
      .map(([axis]) => axis);
  return [
    ...Object.keys(c.roles).flatMap((role) => axes("node").map((axis) => `${role}.${axis}`)),
    ...c.routes.flatMap((leg) => axes("edge").map((axis) => `${leg.name}.${axis}`)),
  ];
}

/** Every value a case requires: on its roles, on its route legs and on the case itself. */
export function requirementsOf(c: Pick<TestCase, "roles" | "routes" | "requires">): CapabilityRef[] {
  return [...Object.values(c.roles).flatMap((role) => role.requires), ...c.routes.flatMap((leg) => leg.requires ?? []), ...c.requires].map((ref) =>
    parseCapability(ref),
  );
}

/**
 * Whether a case depends on a value: it requires the value (or a value the value satisfies), or it
 * is sensitive to its axis. Every case is sensitive to a default-sensitive scenario axis, since a
 * scenario's topology is part of every execution's signature.
 */
export function consumes(c: Pick<TestCase, "roles" | "routes" | "requires" | "varies">, ref: CapabilityRef): boolean {
  const def = CAPABILITIES[ref.axis];
  const names = (r: CapabilityRef) => r.axis === ref.axis && valueSatisfies(ref.value, r.value);
  if (requirementsOf(c).some(names)) return true;
  if (def.level === "scenario") return def.defaultSensitive;
  return sensitiveSlots(c).some((slot) => slot.split(".")[1] === ref.axis);
}

/**
 * The values an execution exercises:
 *   - the prover and verifier of every route leg it traverses;
 *   - the scenario's values on each default-sensitive scenario axis (its topology);
 *   - the values of the slots it is sensitive to, on the networks and legs its binding fills;
 *   - the values that meet each of its requirements, where they are met: a role's on its network, a leg's on
 *     its edge, the case's on the scenario or the networks it binds.
 * An edge value other than the prover and verifier (`rotation`) counts only where a requirement or a slot names it.
 */
export function exercised(c: Pick<TestCase, "roles" | "routes" | "requires" | "varies">, s: ScenarioCapabilities, b: Binding): Set<string> {
  const out = new Set<string>();
  const add = (axis: string, values: readonly string[] | undefined) => values?.forEach((v) => out.add(`${axis}:${v}`));
  const meeting = (facts: FactSet, ref: string) => {
    const { axis, value } = parseCapability(ref);
    add(axis, (facts[axis] ?? []).filter((held) => valueSatisfies(held, value)));
  };

  for (const edge of Object.values(b.edges)) {
    add("prover", [edge.prover]);
    add("verifier", [edge.verifier]);
  }
  for (const [axis, def] of Object.entries(CAPABILITIES)) {
    if (def.level === "scenario" && def.defaultSensitive) add(axis, s.facts[axis as Axis]);
  }
  for (const slot of sensitiveSlots(c)) {
    const [owner, axis] = slot.split(".");
    if (Object.hasOwn(b.roles, owner)) add(axis, s.networks[b.roles[owner]][axis as Axis]);
    else if (Object.hasOwn(b.edges, owner)) add(axis, edgeFacts(b.edges[owner])[axis as Axis]);
  }
  for (const [role, { requires }] of Object.entries(c.roles)) {
    for (const ref of requires) meeting(s.networks[b.roles[role]], ref);
  }
  for (const leg of c.routes) {
    for (const ref of leg.requires ?? []) meeting(edgeFacts(b.edges[leg.name]), ref);
  }
  const bound = [...new Set(Object.values(b.roles))];
  for (const ref of c.requires) {
    if (CAPABILITIES[parseCapability(ref).axis].level === "scenario") meeting(s.facts, ref);
    else for (const id of bound) meeting(s.networks[id], ref);
  }
  return out;
}

/**
 * An execution's signature: the scenario's values on each default-sensitive scenario axis (its
 * topology), and the values of the slots the case is sensitive to under its binding, each compared at
 * the depth its `varyAt` sets. Executions of one case with equal signatures exercise the same code
 * paths, so a plan holds one of them.
 */
export function signature(c: Pick<TestCase, "roles" | "routes" | "varies" | "varyAt">, s: ScenarioCapabilities, b: Pick<Binding, "roles" | "edges">): string {
  const at = (axis: string, values: readonly string[]) => {
    const depth = c.varyAt?.[axis as Axis];
    const compared = depth === undefined ? values : values.map((v) => v.split("/").slice(0, depth).join("/"));
    return [...new Set(compared)].sort().join("|");
  };
  const parts: string[] = [];
  for (const [axis, def] of Object.entries(CAPABILITIES)) {
    if (def.level === "scenario" && def.defaultSensitive) parts.push(`${axis}=${at(axis, s.facts[axis as Axis] ?? [])}`);
  }
  for (const slot of sensitiveSlots(c)) {
    const [owner, axis] = slot.split(".");
    if (Object.hasOwn(b.roles, owner)) parts.push(`${slot}=${at(axis, s.networks[b.roles[owner]][axis as Axis] ?? [])}`);
    else if (Object.hasOwn(b.edges, owner)) parts.push(`${slot}=${at(axis, edgeFacts(b.edges[owner])[axis as Axis] ?? [])}`);
  }
  return parts.join(" ");
}

/** Whether a set of exercised values covers `ref`: some value in it satisfies the reference. */
export function covers(values: ReadonlySet<string>, ref: string): boolean {
  const { axis, value } = parseCapability(ref);
  return [...values].some((v) => v.startsWith(`${axis}:`) && valueSatisfies(v.slice(axis.length + 1), value));
}

/** Whether an edge some connection of `s` carries, in either direction, provides `ref`. */
function onSomeEdge(s: ScenarioCapabilities, ref: string): boolean {
  return s.connections.some(([a, b]) =>
    [
      [a, b],
      [b, a],
    ].some(([from, to]) => {
      const edge = deriveEdge(s.networks[from], s.networks[to]);
      return !isUnsupported(edge) && edgeHolds(edge, [ref]);
    }),
  );
}

/** Requirements of `c` that none of `instances` provides, even as unknown: an edge value, on none of their edges. */
export function unprovided(c: Pick<TestCase, "roles" | "routes" | "requires">, instances: readonly ScenarioCapabilities[]): string[] {
  const refs = [...new Set([...Object.values(c.roles).flatMap((role) => role.requires), ...c.routes.flatMap((leg) => leg.requires ?? []), ...c.requires])];
  return refs.filter((ref) => {
    const level = CAPABILITIES[parseCapability(ref).axis].level;
    if (level === "edge") return !instances.some((i) => onSomeEdge(i, ref));
    const places = level === "scenario" ? instances.map((i) => i.facts) : instances.flatMap((i) => Object.values(i.networks));
    return !places.some((facts) => resolveCapability(facts, ref) !== "absent");
  });
}
