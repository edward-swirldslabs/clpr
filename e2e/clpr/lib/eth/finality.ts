/**
 * finality.ts
 *
 * An Ethereum peer's finality as its proofs read it: the sync-committee period of its finalized checkpoint, and the
 * execution block a light-client finality update finalizes, checked against the update's branches.
 */

import { ethers } from "ethers";
import type { BeaconApi, FinalityUpdate } from "#clpr/eth/beacon-api.js";
import { type BeaconPreset, EXECUTION_BLOCK_HASH_GINDEX, FINALIZED_ROOT_GINDEX, periodOfEpoch } from "#clpr/eth/beacon.js";
import { beaconBlockHeaderRoot, foldBranch } from "#clpr/eth/ssz.js";

/** The epoch of the peer's finalized checkpoint, and the sync-committee period it is in. */
export async function finalizedCheckpoint(
  beacon: BeaconApi,
  preset: BeaconPreset,
): Promise<{ epoch: bigint; period: bigint }> {
  const { epoch } = (await beacon.finalityCheckpoints()).finalized;
  return { epoch, period: periodOfEpoch(epoch, preset) };
}

/**
 * The raw header of the execution block `update`'s finalized header commits to, after checking the finality branch,
 * the execution-block-hash branch and the header's hash, as the verifier will.
 */
export async function finalizedExecutionHeader(provider: ethers.JsonRpcProvider, update: FinalityUpdate): Promise<string> {
  const finalizedRoot = beaconBlockHeaderRoot(update.finalizedHeader);
  if (!foldBranch(finalizedRoot, update.finalityBranch, FINALIZED_ROOT_GINDEX).equals(update.attestedHeader.stateRoot)) {
    throw new Error(`finality update: the finality branch does not fold to attested slot ${update.attestedHeader.slot}'s state root`);
  }
  if (!foldBranch(update.executionBlockHash, update.executionBranch, EXECUTION_BLOCK_HASH_GINDEX).equals(update.finalizedHeader.bodyRoot)) {
    throw new Error(`finality update: the execution block hash branch does not fold to finalized slot ${update.finalizedHeader.slot}'s body root`);
  }
  const blockHash = ethers.hexlify(update.executionBlockHash);
  const executionHeader = (await provider.send("debug_getRawHeader", [blockHash])) as string;
  if (ethers.keccak256(executionHeader) !== blockHash) {
    throw new Error(`debug_getRawHeader(${blockHash}) returned a header that hashes to ${ethers.keccak256(executionHeader)}`);
  }
  return executionHeader;
}
