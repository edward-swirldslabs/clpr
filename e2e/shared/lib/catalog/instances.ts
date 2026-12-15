/**
 * A scenario instance (catalog/topologies.ts), or what setup recorded as provisioned for one, as
 * matching sees it (ScenarioCapabilities). It reads each network's facts, the components installed
 * on it, the connections the instance wires, and the scenario values its shape implies: the topology
 * of its connections, the dedicated channels among them, and what the harness can do to it.
 */

import { CAPABILITIES, type ValueOf } from "#catalog/capabilities.js";
import type { ExternalEnvironment } from "#catalog/environments.js";
import { getNetworkDef } from "#catalog/networks.js";
import type { ConnectionSpec, Topology } from "#catalog/topologies.js";
import { externalNodeFacts, nodeFacts, type FactSet } from "./facts.js";
import type { ScenarioCapabilities } from "./match.js";

/** A scenario instance, or a provisioned record of one: its networks, connections and installed components. */
export interface InstanceShape {
  networks: readonly string[];
  connections: readonly ConnectionSpec[];
  /** The components it installs, each on the networks that support it. */
  extraComponents?: readonly string[];
  /** Component → the networks it is installed on (a ScenarioInstance's form of the same). */
  components?: Readonly<Record<string, readonly string[] | undefined>>;
}

/** A preset of either product, with what its instances provide and the test files its suites run. */
export interface CatalogScenario {
  /** The preset id. */
  id: string;
  product: string;
  /** In its product's default set: the presets every scheduled run provisions. */
  scheduled: boolean;
  /** The files its suites run, repo-relative: test files, and the unit specs of a `unit` suite. */
  files: string[];
  /** What each of its scenario instances provides. */
  instances: ScenarioCapabilities[];
}

/** The topology value each kind of connection provides. */
const TOPOLOGY: Record<Topology, ValueOf<"topology">> = {
  "two-relays": "direct/two-relays",
  "single-relay": "direct/single-relay",
};

type Shape = Pick<ScenarioCapabilities, "networks" | "connections">;

/**
 * When a scenario provides each harness value, from its shape. `null`: nothing in the harness
 * does it, in any scenario. Every value has an entry, so a new one needs a decision here.
 */
export const HARNESS_RULES: Record<ValueOf<"harness">, ((s: Shape) => boolean) | null> = {
  // The harness scales a relay to zero and back, and every connection has relays.
  "relay-outage": (s) => s.connections.length > 0,
};

/** What an instance provides: its networks' facts plus the components it installs, its connections, and its scenario values. */
export function toCapabilities(def: InstanceShape): ScenarioCapabilities {
  const networks: Record<string, FactSet> = {};
  for (const id of def.networks) networks[id] = nodeFacts(getNetworkDef(id));
  const connections = def.connections.map((c) => c.endpoints);
  const harness = Object.entries(HARNESS_RULES)
    .filter(([, rule]) => rule?.({ networks, connections }))
    .map(([value]) => value);
  // Every instance declares its channels, none included, so a case that requires one doesn't bind elsewhere.
  const channel = def.connections.map((c) => c.name).filter((name) => Object.hasOwn(CAPABILITIES.channel.values, name));
  return {
    networks,
    connections,
    facts: { topology: [...new Set(def.connections.map((c) => TOPOLOGY[c.topology]))], channel: [...new Set(channel)], harness },
  };
}

/**
 * What an external environment provides, as one instance: its networks' declared facts and the components
 * deployed on them, and the connections already wired. Closed world: the scenario's facts carry its
 * `env:external/<id>`, so an undeclared scenario axis is absent too, and it provides no `harness:*` value,
 * since the harness neither stops its relays nor restarts its networks. Unlike HARNESS_RULES, nothing is derived
 * from its shape.
 */
export function externalCapabilities(env: ExternalEnvironment, ids: readonly string[] = Object.keys(env.networks)): ScenarioCapabilities {
  const networks: Record<string, FactSet> = {};
  for (const id of ids) {
    const network = env.networks[id];
    if (!network) throw new Error(`${id} is not a network of environment ${env.id}`);
    networks[id] = externalNodeFacts(env, network);
  }
  // Only the connections between the networks taken: a route needs one, so a network left out takes its legs along.
  const connections = env.connections.filter((c) => c.endpoints.every((e) => ids.includes(e)));
  const channel = connections.map((c) => c.name).filter((name) => Object.hasOwn(CAPABILITIES.channel.values, name));
  return {
    networks,
    connections: connections.map((c) => c.endpoints),
    facts: {
      topology: [...new Set(connections.map((c) => TOPOLOGY[c.topology]))],
      channel: [...new Set(channel)],
      harness: [],
      env: [`external/${env.id}`],
    },
  };
}

/**
 * A preset with what its instances provide and the files it runs.
 *
 * @param suiteFiles suite id → the files it runs (a `unit` suite: every spec its config includes)
 */
export function toCatalogScenario(
  preset: { id: string; product: string; suites?: readonly string[] },
  instances: readonly InstanceShape[],
  scheduled: boolean,
  suiteFiles: Record<string, readonly string[]>,
): CatalogScenario {
  const files = [...new Set((preset.suites ?? []).flatMap((suite) => suiteFiles[suite] ?? []))];
  return { id: preset.id, product: preset.product, scheduled, files, instances: instances.map(toCapabilities) };
}
