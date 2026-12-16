/**
 * A network's capabilities, and how one requirement resolves against them: provided, absent or
 * unknown.
 *
 *   - provided: a held value matches. A requirement on a path prefix (`vm:evm`) is met by any
 *     value below it (`vm:evm/besu`).
 *   - absent:   the axis is declared and nothing matches. The binding is incompatible.
 *   - unknown:  the axis isn't declared. The binding is a non-gating probe.
 *
 * On a network the harness doesn't provision (`env:external/*`) an undeclared axis is absent,
 * never unknown, so no probe ever runs against a network someone else operates.
 */

import { CAPABILITIES, type Axis, type Level, type ValueOf } from "#catalog/capabilities.js";
import type { ExternalEnvironment, ExternalNetwork } from "#catalog/environments.js";
import type { NetworkDef, NetworkType } from "#catalog/networks.js";

/** Each declared axis with the values held on it. An axis that isn't a key is undeclared. */
export type FactSet = Partial<Record<Axis, readonly string[]>>;

export type Resolution = "provided" | "absent" | "unknown";

export interface CapabilityRef {
  axis: Axis;
  value: string;
}

/** The interfaces each type of network exposes. */
const INTERFACES: Record<NetworkType, readonly ValueOf<"interface">[]> = {
  besu: ["evm"],
  hiero: ["evm", "hapi"],
  eth: ["evm", "beacon"],
};

/**
 * How the harness reaches a network, from its type. A network that declares no EVM (`vm: null`)
 * serves no JSON-RPC, whatever its type.
 */
export function interfacesOf(def: Pick<NetworkDef, "type" | "facts">): ValueOf<"interface">[] {
  return INTERFACES[def.type].filter((i) => i !== "evm" || def.facts.vm !== null);
}

/** The declared facts of a network, as a fact set. */
function declaredFacts(def: Pick<NetworkDef, "facts">): FactSet {
  const facts: FactSet = {};
  for (const [axis, value] of Object.entries(def.facts) as [Axis, string | readonly string[] | null | undefined][]) {
    if (value === undefined) continue;
    facts[axis] = value === null ? [] : typeof value === "string" ? [value] : [...value];
  }
  return facts;
}

/** A catalog network's declared facts, plus the axes derived for it: `interface`, and `env:local`. */
export function nodeFacts(def: NetworkDef): FactSet {
  const facts = declaredFacts(def);
  facts.interface = interfacesOf(def);
  // Every network in catalog/networks.ts is created by the run.
  facts.env = ["local"];
  return facts;
}

/**
 * An external environment's network's declared facts, plus the axes derived for it: `interface`, and
 * `env:external/<environment>`. An axis it leaves out resolves to absent, never unknown.
 */
export function externalNodeFacts(env: Pick<ExternalEnvironment, "id">, network: ExternalNetwork): FactSet {
  const facts = declaredFacts(network);
  // An external network serves HAPI only where its entry says how the HAPI client reaches it there: without that,
  // the client would dial the local endpoints catalog/networks.ts and the yahcli config name.
  facts.interface = interfacesOf(network).filter((i) => i !== "hapi" || network.hapi !== undefined);
  facts.env = [`external/${env.id}`];
  return facts;
}

/** The prefix rule, by whole path segments: `evm` matches `evm/besu`, `evm/be` matches nothing. */
export function valueSatisfies(provided: string, required: string): boolean {
  return provided === required || provided.startsWith(`${required}/`);
}

/** Whether `value` is a registered value of `axis`, or a path prefix of one. */
export function isRegistered(axis: Axis, value: string): boolean {
  return Object.keys(CAPABILITIES[axis].values).some((registered) => valueSatisfies(registered, value));
}

const GUIDE = "catalog/README.md#adding-a-capability-value";

/** Parse `axis:value`, throwing on anything the registry doesn't spell. */
export function parseCapability(ref: string): CapabilityRef {
  const colon = ref.indexOf(":");
  const axis = ref.slice(0, colon);
  const value = ref.slice(colon + 1);
  if (colon <= 0 || value === "") {
    throw new Error(`"${ref}" is not a capability: write <axis>:<value>`);
  }
  if (!Object.hasOwn(CAPABILITIES, axis)) {
    throw new Error(`unregistered capability axis "${axis}" in "${ref}" (catalog/capabilities.ts) → see ${GUIDE}`);
  }
  if (!isRegistered(axis as Axis, value)) {
    throw new Error(`unregistered capability "${ref}" (catalog/capabilities.ts) → see ${GUIDE}`);
  }
  return { axis: axis as Axis, value };
}

/** What provides a capability: a network, a connection between two, or the scenario as a whole. */
export function levelOf(ref: string | CapabilityRef): Level {
  const { axis } = typeof ref === "string" ? parseCapability(ref) : ref;
  return CAPABILITIES[axis].level;
}

/** Whether these facts belong to a network the run doesn't provision. */
export function isExternal(facts: FactSet): boolean {
  return (facts.env ?? []).some((env) => valueSatisfies(env, "external"));
}

/** Resolve one requirement against one set of facts. */
export function resolveCapability(facts: FactSet, ref: string | CapabilityRef): Resolution {
  const { axis, value } = typeof ref === "string" ? parseCapability(ref) : ref;
  const held = facts[axis];
  if (held === undefined) return isExternal(facts) ? "absent" : "unknown";
  return held.some((v) => valueSatisfies(v, value)) ? "provided" : "absent";
}
