/**
 * Topology templates: the generators that turn a set of networks into scenario instances, the
 * networks and connections a run wires. A template's rule reads only the network catalog's facts, so
 * a new network joins every instance its facts qualify it for. Curated instances are the connections
 * no rule produces: dedicated channels that particular suites need, which a preset names
 * (catalog/presets.ts).
 *
 * Data and pure functions only, so the catalog engine reads it without importing product code.
 */

import { deriveEdge, isUnsupported } from "#shared/catalog/edges.js";
import { nodeFacts } from "#shared/catalog/facts.js";
import type { Product } from "#shared/paths.js";
import type { ValueOf } from "./capabilities.js";
import { getNetworkDef, NETWORKS } from "./networks.js";

/** Relay/wiring topology for one connection. */
export type Topology = "two-relays" | "single-relay";

/** One CLPR connection an instance wires. */
export interface ConnectionSpec {
  /** Unique within its pair of networks: the wiring names the channel it creates after it. */
  name: string;
  /** The two networks this connection bridges, by network id. */
  endpoints: [string, string];
  topology: Topology;
}

/** A component a network can host beside its CLPR service, by name. None is defined. */
export type Component = string;

/** What a template or a curated instance produces for concrete networks. */
export interface ScenarioInstance {
  /** Derived and stable: `<template>(<networks>)`. */
  id: string;
  /** The template that produced it, or "curated". */
  template: string;
  product: Product;
  /** In catalog order. */
  networks: string[];
  connections: ConnectionSpec[];
  /** Component → the networks of the instance it is installed on: those that support it. */
  components: Partial<Record<Component, string[]>>;
  /** A curated instance's reason to exist. */
  note?: string;
}

export interface TopologyTemplate {
  id: string;
  products: readonly Product[];
  /** The instances that exist for these networks, which are in catalog order. */
  expand(networks: readonly string[], components: readonly Component[]): ScenarioInstance[];
}

/** A connection set the templates don't generate, on one pair of networks. */
export interface CuratedInstance {
  product: Product;
  endpoints: readonly [string, string];
  /** Each named by a value of the `channel` capability, which a case that runs on it requires. */
  connections: readonly { name: ValueOf<"channel">; topology: Topology }[];
  note: string;
}

const hasRole = (id: string, role: ValueOf<"role">) => (getNetworkDef(id).facts.role ?? []).includes(role);

/** Where each component lands among `networks`: on every network that supports it. */
function place(networks: readonly string[], components: readonly Component[]): ScenarioInstance["components"] {
  const placed: ScenarioInstance["components"] = {};
  for (const component of components) {
    const on = networks.filter((id) => getNetworkDef(id).supports?.includes(component));
    if (on.length > 0) placed[component] = on;
  }
  return placed;
}

/** Whether proofs from `a` can be checked on `b`: the edge a→b derives. */
export const derives = (a: string, b: string) => !isUnsupported(deriveEdge(nodeFacts(getNetworkDef(a)), nodeFacts(getNetworkDef(b))));

/**
 * Every pair of CLPR endpoints whose edges derive both ways, connected directly by one connection,
 * `main`, with a relay on each side that has one.
 */
export const DIRECT_PAIR: TopologyTemplate = {
  id: "direct-pair",
  products: ["clpr"],
  expand(networks, components) {
    const endpoints = networks.filter((id) => hasRole(id, "clpr/endpoint"));
    const instances: ScenarioInstance[] = [];
    endpoints.forEach((a, i) => {
      for (const b of endpoints.slice(i + 1)) {
        if (!derives(a, b) || !derives(b, a)) continue;
        instances.push({
          id: `direct-pair(${a},${b})`,
          template: "direct-pair",
          product: "clpr",
          networks: [a, b],
          connections: [{ name: "main", endpoints: [a, b], topology: "two-relays" }],
          components: place([a, b], components),
        });
      }
    });
    return instances;
  },
};

export const TEMPLATES: readonly TopologyTemplate[] = [DIRECT_PAIR];

/** The curated instances, by id. A preset names the ones it needs. */
export const CURATED = {
  "channel-close": {
    product: "clpr",
    endpoints: ["besu1", "hiero1"],
    connections: [
      { name: "close-from-hiero", topology: "two-relays" },
      { name: "close-from-besu", topology: "two-relays" },
    ],
    note: "One channel per close direction, for the cases that close them: closing a channel is permanent.",
  },
  "connection-lifecycle": {
    product: "clpr",
    endpoints: ["besu1", "besu2"],
    connections: [{ name: "lifecycle", topology: "two-relays" }],
    note: "A channel of its own for the lifecycle cases, which close it.",
  },
  "parallel-connections": {
    product: "clpr",
    endpoints: ["besu1", "besu2"],
    connections: [{ name: "parallel", topology: "two-relays" }],
    note: "A second channel on the same pair of CLPR services as `main`, active next to it.",
  },
  "single-relay": {
    product: "clpr",
    endpoints: ["besu1", "besu2"],
    connections: [{ name: "single-relay", topology: "single-relay" }],
    note: "A channel both of whose sides one multi-chain relay serves.",
  },
  "adversarial-transport": {
    product: "clpr",
    endpoints: ["besu1", "besu2"],
    connections: [
      { name: "adversarial", topology: "two-relays" },
      { name: "adversarial-2", topology: "two-relays" },
    ],
    note: "Two channels for replaying and tampering with captured bundles, and for binding a bundle's proof to its channel.",
  },
  "bundle-prefix-backlog": {
    product: "clpr",
    endpoints: ["besu1", "besu2"],
    connections: [{ name: "backlog", topology: "two-relays" }],
    note: "A channel that drains a backlog of several bundles; it wedges for good if the backlog can't drain.",
  },
} as const satisfies Record<string, CuratedInstance>;

export type CuratedId = keyof typeof CURATED;

export function isCuratedId(id: string): id is CuratedId {
  return Object.hasOwn(CURATED, id);
}

/** The networks in catalog order, each once; throws on an id the catalog doesn't know. */
export function catalogOrder(networks: Iterable<string>): string[] {
  const wanted = new Set(networks);
  for (const id of wanted) getNetworkDef(id);
  return Object.keys(NETWORKS).filter((id) => wanted.has(id));
}

/**
 * The instances `product` wires on `networks`: every template instance, then each named curated
 * instance whose two networks are both among them.
 */
export function expandTopologies(
  product: Product,
  networks: Iterable<string>,
  { components = [], curated = [] }: { components?: readonly Component[]; curated?: readonly CuratedId[] } = {},
): ScenarioInstance[] {
  const ordered = catalogOrder(networks);
  const instances = TEMPLATES.filter((t) => t.products.includes(product)).flatMap((t) => t.expand(ordered, components));
  for (const id of curated) {
    const def: CuratedInstance = CURATED[id];
    if (def.product !== product) throw new Error(`curated instance ${id} is ${def.product}'s, not ${product}'s`);
    const [a, b] = def.endpoints;
    if (!ordered.includes(a) || !ordered.includes(b)) continue;
    instances.push({
      id: `${id}(${a},${b})`,
      template: "curated",
      product,
      networks: [a, b],
      connections: def.connections.map(({ name, topology }) => ({ name, endpoints: [a, b], topology })),
      components: place([a, b], components),
      note: def.note,
    });
  }
  return instances;
}
