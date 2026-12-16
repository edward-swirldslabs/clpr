/**
 * The external-environment registry: named sets of networks the run doesn't create, already
 * deployed and wired (a shared deployment someone else runs). A run against one is `--env <id>`:
 * no setup, stage 6 only.
 *
 * The registry holds what an environment IS: its networks, their capability facts and components,
 * the connections already wired between them, and the NAMES of the variables that hold its values.
 * The values themselves (endpoints, contract addresses, connection and connector ids, keys) never
 * live here: they come from the `.env`, under the environment's prefix (shared/lib/env-scope.ts),
 * which a run strips, so tests read the names a local run reads.
 *
 * Network ids are the ones the test code uses, so its clients, key builders and fixtures work on an
 * external network unchanged: `besu1` and `hiero1` mean here what they mean in
 * catalog/networks.ts, and a variable name set there is reused here. Facts describe what is deployed,
 * not the harness's pins, and an axis an entry leaves out is absent on an external network (never
 * unknown), so declare only what is known to be deployed: under-declaring leaves a case out, over-
 * declaring runs it against something that isn't there.
 */

import type { Product } from "#shared/paths.js";
import type { NetworkFacts, NetworkType } from "./networks.js";
import type { Component, ConnectionSpec } from "./topologies.js";

/** State keys, by the product whose tests read them: a run of one product needs its own only. */
export type ProductState = Partial<Record<Product, readonly string[]>>;

/**
 * How the harness reaches an external network's native API (HAPI, over gRPC): the variables the HAPI client
 * reads (shared/lib/chains/hiero-hapi.ts), and only those. It takes the node's account id from the network's
 * entry in catalog/networks.ts, not from a variable.
 */
export interface ExternalHapi {
  /** The variable holding a node's gRPC endpoint, `host:port`. */
  endpointEnv: string;
  /**
   * Who pays for the HAPI client's account creations: variables for an account id and its key. Absent where the
   * client pays from a genesis key it reads from a local node repo, which no `.env` can supply.
   */
  payer?: { accountIdEnv: string; keyEnv: string };
}

export interface ExternalNetwork {
  type: NetworkType;
  /** The variable holding its JSON-RPC URL. Absent on a network with no EVM. */
  rpcUrlEnv?: string;
  /** The variable holding its mirror node's REST API URL, which tests read contract ids and records from. */
  mirrorRestUrlEnv?: string;
  /** The variable holding the key the tests sign with on it. */
  signerKeyEnv?: string;
  hapi?: ExternalHapi;
  /**
   * The variable holding its CAIP-2 id (`eip155:<chain id>`), which the preflight checks against the chain id its
   * JSON-RPC reports.
   */
  caipChainIdEnv?: string;
  /** Declared from what is deployed there. `interface` and `env` are derived, as for a local network. */
  facts: NetworkFacts;
  /** The components deployed on it. */
  supports?: readonly Component[];
  /**
   * The state keys the tests read for it, unprefixed, by product: the contract addresses, connection and connector
   * ids and chain ids the deploy and wiring stages record on a local run. Listed for the suites that read them through
   * a declared list (the CLPR ping-pong).
   */
  state?: ProductState;
}

/** A connection already wired, with the state keys the tests read for it. */
export interface ExternalConnection extends ConnectionSpec {
  state?: ProductState;
}

export interface ExternalEnvironment {
  /** Lowercase letters, digits and dashes: it makes the variable prefix (`staging` → `STAGING_`). */
  id: string;
  /** What it is, in a line. */
  description: string;
  /** Network id → entry, in catalog order. */
  networks: Record<string, ExternalNetwork>;
  /** Already wired: a run never creates or re-points them. */
  connections: readonly ExternalConnection[];
}

/** None is registered: an entry describes a deployment someone else runs, with the networks and connections above. */
export const ENVIRONMENTS: Record<string, ExternalEnvironment> = {};

/** Look up an environment by id (throws on an unknown one, listing the known ids). */
export function getEnvironment(id: string): ExternalEnvironment {
  const env = ENVIRONMENTS[id];
  if (!env) throw new Error(`Unknown environment "${id}": known environments are ${Object.keys(ENVIRONMENTS).join(", ")}`);
  return env;
}

/** Every environment id, in registry order. */
export function environmentIds(): string[] {
  return Object.keys(ENVIRONMENTS);
}

/** The roles by which a network takes part in each product's runs. */
const PRODUCT_ROLES: Record<Product, readonly string[]> = {
  clpr: ["clpr/endpoint"],
};

/** Whether `product`'s runs reach `network`: it has one of the product's roles. */
export function servesProduct(network: ExternalNetwork, product: Product): boolean {
  return (network.facts.role ?? []).some((role) => PRODUCT_ROLES[product].includes(role));
}

/** A state map's keys: `product`'s, or every product's when none is given, without repeats. */
function stateKeys(state: ProductState | undefined, product?: Product): string[] {
  const lists = product ? [state?.[product] ?? []] : Object.values(state ?? {});
  return [...new Set(lists.flat())];
}

/**
 * The variable names an environment's networks take their values from (endpoints, state keys),
 * unprefixed, with the networks that name each; `product`'s only when given. A signer key is left out: every
 * network signs with the one `DEPLOYER_PRIVATE_KEY` today. A connection's state keys belong to none of its
 * networks, so they are not here.
 */
export function networkVariables(env: ExternalEnvironment, product?: Product): Map<string, string[]> {
  const named = new Map<string, string[]>();
  const add = (name: string | undefined, network: string) => {
    if (name !== undefined) named.set(name, [...(named.get(name) ?? []), network]);
  };
  for (const [id, network] of Object.entries(env.networks)) {
    if (product && !servesProduct(network, product)) continue;
    add(network.rpcUrlEnv, id);
    add(network.mirrorRestUrlEnv, id);
    add(network.hapi?.endpointEnv, id);
    add(network.hapi?.payer?.accountIdEnv, id);
    for (const name of stateKeys(network.state, product)) add(name, id);
  }
  return named;
}

/**
 * Every variable an environment needs, unprefixed and without repeats: what its `.env` template lists, and,
 * for one product, what the preflight of that product's run requires.
 */
export function environmentVariables(env: ExternalEnvironment, product?: Product): string[] {
  const names = new Set<string>(networkVariables(env, product).keys());
  for (const network of Object.values(env.networks)) {
    if (product && !servesProduct(network, product)) continue;
    if (network.signerKeyEnv) names.add(network.signerKeyEnv);
    if (network.hapi?.payer) names.add(network.hapi.payer.keyEnv);
  }
  for (const connection of env.connections) for (const name of stateKeys(connection.state, product)) names.add(name);
  return [...names];
}
