import type { ethers } from "ethers";

/**
 * ⚠️ Gas headroom for the EVM writes that send a CLPR message, a deliberate exception to "EVM networks send at
 * the node's own estimate".
 *
 * Their CLPR send costs more or less depending on the endpoint's state. A relay `submitBundle` (or
 * another send) landing between the estimate and the inclusion changes that state, and the call then
 * reverts on chain out of gas, with test files running concurrently, which makes that ordering routine.
 * The revert says nothing about the contract under test.
 */
export const EVM_GAS_HEADROOM_PERCENT = 20n;

/**
 * The least headroom a send gets: one storage slot written from zero to non-zero (22,100 gas cold), with some
 * spare. A bundle ahead of a call can drain the balance it credits, and 20 % of a small call (`fund()` at
 * 78,510) doesn't cover that write.
 */
export const EVM_GAS_HEADROOM_MIN = 25_000n;

/** What a send was sized from, kept so a revert on chain can be compared with the estimate it was sent at. */
export interface GasSendContext {
  estimate: bigint;
  gasLimit: bigint;
  /** Head block when the estimate was taken. */
  estimatedAtBlock: number;
}

const SEND_CONTEXTS = new Map<string, GasSendContext>();
const SEND_CONTEXTS_MAX = 500;

/** The estimate and head block a headroom send was sized from, by transaction hash. */
export function gasSendContext(txHash: string): GasSendContext | undefined {
  return SEND_CONTEXTS.get(txHash);
}

export function withGasHeadroom(estimate: bigint): bigint {
  if (estimate <= 0n) throw new Error(`gas estimate must be positive, got ${estimate}`);
  const percent = (estimate * EVM_GAS_HEADROOM_PERCENT) / 100n;
  return estimate + (percent > EVM_GAS_HEADROOM_MIN ? percent : EVM_GAS_HEADROOM_MIN);
}

/**
 * `method(...args)` sent with headroom over the node's estimate, for an EVM write that sends a CLPR message.
 * A `gasLimit` in `overrides` (Hiero's fixed limit) is sent as is; the rest of `overrides` (e.g. `value`) goes
 * to both the estimate and the send.
 */
export async function sendWithGasHeadroom(
  method: ethers.BaseContractMethod,
  args: readonly unknown[],
  overrides: ethers.Overrides = {},
): Promise<ethers.ContractTransactionResponse> {
  if (overrides.gasLimit !== undefined) return method(...args, overrides);
  const estimatedAtBlock = await (method as { _contract?: { runner?: ethers.ContractRunner | null } })._contract?.runner?.provider?.getBlockNumber().catch(() => -1);
  const estimate = await method.estimateGas(...args, overrides);
  const gasLimit = withGasHeadroom(estimate);
  const tx = await method(...args, { ...overrides, gasLimit });
  if (SEND_CONTEXTS.size >= SEND_CONTEXTS_MAX) SEND_CONTEXTS.delete(SEND_CONTEXTS.keys().next().value!);
  SEND_CONTEXTS.set(tx.hash, { estimate, gasLimit, estimatedAtBlock: estimatedAtBlock ?? -1 });
  return tx;
}
