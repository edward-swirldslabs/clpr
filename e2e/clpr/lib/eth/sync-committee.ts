/**
 * sync-committee.ts
 *
 * An Ethereum peer's sync committees as its proofs carry them: a committee in both key encodings, the committee
 * that signed a light-client update, and the proofs of the members that didn't sign, which a verifier needs to
 * take their keys out of the committee's aggregate key.
 */

import type { BeaconApi, FinalityUpdate, SyncCommittee } from "#clpr/eth/beacon-api.js";
import { g1CompressedToEip2537 } from "#clpr/eth/bls-points.js";
import { type BeaconPreset, periodOfSlot } from "#clpr/eth/beacon.js";
import { beaconBlockHeaderRoot, committeeMerkleLevels, committeeMerkleProof } from "#clpr/eth/ssz.js";

/** A sync committee in both encodings, with the SSZ root of its `pubkeys`. */
export interface Committee {
  compressedPubkeys: Buffer[];
  compressedAggregate: Buffer;
  /** EIP-2537 uncompressed, 128 bytes each. */
  pubkeys: Buffer[];
  /** EIP-2537 uncompressed, 128 bytes. */
  aggregate: Buffer;
  pubkeysRoot: Buffer;
}

/** Decompresses every key: throws if any key is not a valid G1 point. */
export function committeeFrom(c: SyncCommittee): Committee {
  const levels = committeeMerkleLevels(c.pubkeys);
  return {
    compressedPubkeys: c.pubkeys,
    compressedAggregate: c.aggregatePubkey,
    pubkeys: c.pubkeys.map(g1CompressedToEip2537),
    aggregate: g1CompressedToEip2537(c.aggregatePubkey),
    pubkeysRoot: levels[levels.length - 1][0],
  };
}

/**
 * The committee that signed `update`, with its member keys: the current committee of the finalized header's
 * period, or the next one when the signature is in the period after. The verifier picks the signer the same way,
 * by the signature slot's period.
 */
export async function signingCommittee(
  beacon: BeaconApi,
  update: FinalityUpdate,
  preset: BeaconPreset,
): Promise<SyncCommittee> {
  const finalizedPeriod = periodOfSlot(update.finalizedHeader.slot, preset);
  const signaturePeriod = periodOfSlot(update.signatureSlot, preset);
  if (signaturePeriod === finalizedPeriod) {
    return (await beacon.lightClientBootstrap(beaconBlockHeaderRoot(update.finalizedHeader))).current;
  }
  if (signaturePeriod === finalizedPeriod + 1n) {
    return (await beacon.lightClientUpdate(finalizedPeriod)).next;
  }
  throw new Error(`finality update signed in period ${signaturePeriod}, finalized in ${finalizedPeriod}: no committee to read`);
}

/**
 * The proof of each member of `signer` whose bit in `participationBits` is clear, in index order: its EIP-2537 key
 * followed by its bottom-up siblings in the `pubkeys` tree.
 */
export function nonSignerProofs(signer: SyncCommittee, participationBits: Buffer): Buffer[] {
  const levels = committeeMerkleLevels(signer.pubkeys);
  const proofs: Buffer[] = [];
  for (let i = 0; i < signer.pubkeys.length; i++) {
    if (!memberSigned(participationBits, i)) {
      proofs.push(Buffer.concat([g1CompressedToEip2537(signer.pubkeys[i]), ...committeeMerkleProof(levels, i)]));
    }
  }
  return proofs;
}

/** Whether `member` signed, by its bit in a participation `Bitvector[SYNC_COMMITTEE_SIZE]` (LSB first). */
export function memberSigned(participationBits: Buffer, member: number): boolean {
  return ((participationBits[member >> 3] >> (member & 7)) & 1) === 1;
}
