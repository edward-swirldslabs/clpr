/**
 * The preflight of a run against an external environment (`--env <id>`): what must hold before any test runs,
 * each problem named, so a run fails at once rather than in its first test, on a value the user can fix.
 *
 *   - every variable the product's run needs is set, named by its prefixed name (`STAGING_BESU_RPC_URL`);
 *   - every JSON-RPC endpoint answers;
 *   - its chain id matches the CAIP-2 id the environment's variables give it;
 *   - every contract address it holds has code.
 *
 * It checks the networks the plan can bind (addressableNetworks): a network no test code addresses runs nothing.
 * Whether each connection is active isn't checked yet. The values are read after the prefix is stripped
 * (shared/lib/env-scope.ts), as the tests read them.
 */

import { servesProduct, type ExternalEnvironment, type ExternalNetwork } from "#catalog/environments.js";
import { NETWORKS } from "#catalog/networks.js";
import { envPrefix } from "./env-scope.js";
import type { Product } from "./paths.js";

export type PreflightCheck = "variable" | "endpoint" | "chain-id" | "code";

export interface PreflightProblem {
  check: PreflightCheck;
  message: string;
}

/** A JSON-RPC call: its result, or a throw with the reason it failed. */
export type RpcCall = (url: string, method: string, params: readonly unknown[]) => Promise<unknown>;

type Vars = Readonly<Record<string, string | undefined>>;

/** The networks of `env` a run of `product` binds: known to the test code, and in one of the product's roles. */
export function preflightNetworks(env: ExternalEnvironment, product: Product): string[] {
  return Object.entries(env.networks)
    .filter(([id, network]) => Object.hasOwn(NETWORKS, id) && servesProduct(network, product))
    .map(([id]) => id);
}

/** A network's state keys for `product`. */
const stateOf = (network: ExternalNetwork, product: Product) => network.state?.[product] ?? [];

/** Every variable a run of `product` against `env` needs, unprefixed, without repeats, in the order to report them. */
export function requiredVariables(env: ExternalEnvironment, product: Product): string[] {
  const networks = preflightNetworks(env, product);
  const names = new Set<string>();
  for (const id of networks) {
    const network = env.networks[id]!;
    // A JSON-RPC's CAIP-2 id is required too, so that the chain-id check never skips without a word.
    const caip = network.rpcUrlEnv ? network.caipChainIdEnv : undefined;
    for (const name of [network.signerKeyEnv, network.rpcUrlEnv, caip, network.mirrorRestUrlEnv, network.hapi?.endpointEnv, network.hapi?.payer?.accountIdEnv, network.hapi?.payer?.keyEnv]) {
      if (name) names.add(name);
    }
    for (const name of stateOf(network, product)) names.add(name);
  }
  for (const connection of env.connections) {
    if (connection.endpoints.every((e) => networks.includes(e))) for (const name of connection.state?.[product] ?? []) names.add(name);
  }
  return [...names];
}

/** The EVM chain id of a CAIP-2 id, or undefined when it isn't `eip155:<n>`. */
export function eip155ChainId(caip: string): bigint | undefined {
  const match = /^eip155:(\d+)$/.exec(caip.trim());
  return match ? BigInt(match[1]!) : undefined;
}

/**
 * The host of an endpoint URL, for messages: never the whole URL, whose path or query may hold an RPC provider's
 * API key, a secret that would reach the logs. "an invalid URL" when it isn't one.
 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || "an invalid URL";
  } catch {
    return "an invalid URL";
  }
}

/** A failed call's reason, with what to do about a TLS-intercepting proxy, whose certificate Node doesn't trust. */
export function describeRpcFailure(e: unknown): string {
  const err = e as { message?: string; cause?: { code?: string; message?: string } };
  const code = err.cause?.code;
  const reason = err.cause?.message ?? err.message ?? String(e);
  if (code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" || code === "SELF_SIGNED_CERT_IN_CHAIN") {
    return `${reason}: a proxy re-signs TLS (Zscaler, for one); point NODE_EXTRA_CA_CERTS at its root CA`;
  }
  return reason;
}

/** Run the preflight of `product`'s run against `env`, on `vars` (prefix stripped). */
export async function preflight(env: ExternalEnvironment, product: Product, vars: Vars, rpc: RpcCall): Promise<PreflightProblem[]> {
  const prefix = envPrefix(env.id);
  const named = (name: string) => `${prefix}${name}`;
  const problems: PreflightProblem[] = [];

  for (const name of requiredVariables(env, product)) {
    if (!vars[name]) problems.push({ check: "variable", message: `${named(name)} is not set` });
  }

  for (const id of preflightNetworks(env, product)) {
    const network = env.networks[id]!;
    const url = network.rpcUrlEnv ? vars[network.rpcUrlEnv] : undefined;
    if (!network.rpcUrlEnv || !url) continue;

    let chainId: bigint;
    try {
      chainId = BigInt(String(await rpc(url, "eth_chainId", [])));
    } catch (e) {
      problems.push({ check: "endpoint", message: `${id}: ${named(network.rpcUrlEnv)} (${hostOf(url)}) doesn't answer: ${describeRpcFailure(e)}` });
      continue;
    }

    const caip = network.caipChainIdEnv ? vars[network.caipChainIdEnv] : undefined;
    if (network.caipChainIdEnv && caip) {
      const expected = eip155ChainId(caip);
      if (expected === undefined) {
        problems.push({ check: "chain-id", message: `${id}: ${named(network.caipChainIdEnv)} is "${caip}", not an eip155:<chain id> CAIP-2 id` });
      } else if (expected !== chainId) {
        problems.push({
          check: "chain-id",
          message: `${id}: ${named(network.caipChainIdEnv)} says chain ${expected}, but ${named(network.rpcUrlEnv)} serves chain ${chainId}`,
        });
      }
    }

    for (const name of stateOf(network, product).filter((key) => key.endsWith("_ADDRESS"))) {
      const address = vars[name];
      if (!address) continue;
      try {
        const code = String(await rpc(url, "eth_getCode", [address, "latest"]));
        if (code === "0x" || code === "") problems.push({ check: "code", message: `${id}: ${named(name)} (${address}) has no code` });
      } catch (e) {
        problems.push({ check: "code", message: `${id}: couldn't read the code at ${named(name)} (${address}): ${describeRpcFailure(e)}` });
      }
    }
  }
  return problems;
}

/** A JSON-RPC call over HTTP, with a timeout. */
export const httpRpc =
  (timeoutMs = 15_000): RpcCall =>
  async (url, method, params) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(body.error.message ?? "JSON-RPC error");
    return body.result;
  };
