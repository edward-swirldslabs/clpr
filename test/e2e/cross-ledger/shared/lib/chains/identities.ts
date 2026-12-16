import { ethers } from "ethers";
import type { NetworkDef } from "#catalog/networks.js";
import { networkSignerKey } from "../chains.js";
import { deriveTxSenderKey, resolveTxSenderKey } from "../tx-sender.js";
import type { Identity } from "./types.js";

/**
 * The key this process sends as on a network: the track's own key, derived from the network's
 * deployer key and funded by the test runner, or the deployer key itself when the track has no
 * sender of its own (a deployer track, or a sequential run).
 */
export function trackKey(network: NetworkDef): string {
  return resolveTxSenderKey(networkSignerKey(network));
}

/**
 * A fresh identity's key: derived from the network's deployer key, so the same seed gives the same
 * identity within one environment and a different one in another. The prefix keeps it apart from
 * every track's key.
 */
export function identityKey(network: NetworkDef, seed: string): string {
  if (!seed) throw new Error("identity seed must be a non-empty string");
  return deriveTxSenderKey(networkSignerKey(network), `identity:${seed}`);
}

export function identityOf(network: string, privateKey: string, accountId?: string): Identity {
  const key = privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`;
  return { network, address: ethers.computeAddress(key), privateKey: key, ...(accountId ? { accountId } : {}) };
}
