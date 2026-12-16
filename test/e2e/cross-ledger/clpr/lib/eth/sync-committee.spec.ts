import { describe, expect, it } from "vitest";
import type { BeaconApi, FinalityUpdate, SyncCommittee } from "#clpr/eth/beacon-api.js";
import { G1, g1ToCompressed, g1ToEip2537 } from "#clpr/eth/bls-points.js";
import type { BeaconBlockHeader, BeaconPreset } from "#clpr/eth/beacon.js";
import { beaconBlockHeaderRoot, foldBranch, merkleize, pubkeyLeaf } from "#clpr/eth/ssz.js";
import { nonSignerProofs, signingCommittee } from "#clpr/eth/sync-committee.js";

/** 8 slots per epoch, 8 epochs per period: 64 slots per period. */
const MINIMAL: BeaconPreset = { slotsPerEpoch: 8n, epochsPerSyncCommitteePeriod: 8n, syncCommitteeSize: 32 };
const EIP2537_G1_LENGTH = 128;
const WORD = 32;

const filled = (length: number, byte: number): Buffer => Buffer.alloc(length, byte);

/** Member `i`'s key: the generator times `i + 1`, so every key is a distinct valid G1 point. */
const memberPoint = (i: number) => G1.BASE.multiply(BigInt(i + 1));

function committee(size: number): SyncCommittee {
  return {
    pubkeys: Array.from({ length: size }, (_, i) => g1ToCompressed(memberPoint(i))),
    aggregatePubkey: g1ToCompressed(G1.BASE),
  };
}

function header(slot: bigint, firstByte: number): BeaconBlockHeader {
  return {
    slot,
    proposerIndex: 7n,
    parentRoot: filled(32, firstByte),
    stateRoot: filled(32, firstByte + 1),
    bodyRoot: filled(32, firstByte + 2),
  };
}

function finalityUpdate(finalizedSlot: bigint, signatureSlot: bigint): FinalityUpdate {
  return {
    attestedHeader: header(signatureSlot - 1n, 0x10),
    finalizedHeader: header(finalizedSlot, 0x20),
    finalityBranch: [],
    executionBlockHash: filled(32, 0x30),
    executionBranch: [],
    participationBits: filled(4, 0xff),
    signature: filled(96, 0x40),
    signatureSlot,
  };
}

/** A beacon API serving `current` as every bootstrap's committee and `next` as every update's, recording the reads. */
function beaconServing(current: SyncCommittee, next: SyncCommittee) {
  const reads = { bootstrapRoots: [] as Buffer[], updatePeriods: [] as bigint[] };
  const beacon = {
    lightClientBootstrap: async (root: Buffer) => {
      reads.bootstrapRoots.push(root);
      return { current };
    },
    lightClientUpdate: async (period: bigint) => {
      reads.updatePeriods.push(period);
      return { next };
    },
  } as unknown as BeaconApi;
  return { beacon, reads };
}

describe("signingCommittee", () => {
  const CURRENT = committee(4);
  const NEXT = committee(8);

  it("given a signature in the finalized header's period, then it is the current committee of the finalized block", async () => {
    const { beacon, reads } = beaconServing(CURRENT, NEXT);
    const update = finalityUpdate(136n, 150n);

    await expect(signingCommittee(beacon, update, MINIMAL)).resolves.toBe(CURRENT);
    expect(reads.bootstrapRoots).toEqual([beaconBlockHeaderRoot(update.finalizedHeader)]);
    expect(reads.updatePeriods).toEqual([]);
  });

  it("given a signature in the period after the finalized header's, then it is the next committee of that period", async () => {
    const { beacon, reads } = beaconServing(CURRENT, NEXT);

    await expect(signingCommittee(beacon, finalityUpdate(184n, 192n), MINIMAL)).resolves.toBe(NEXT);
    expect(reads.updatePeriods).toEqual([2n]);
    expect(reads.bootstrapRoots).toEqual([]);
  });

  it("given a signature two periods after the finalized header's, then it throws naming both periods", async () => {
    const { beacon } = beaconServing(CURRENT, NEXT);

    await expect(signingCommittee(beacon, finalityUpdate(136n, 256n), MINIMAL)).rejects.toThrow(
      "finality update signed in period 4, finalized in 2: no committee to read",
    );
  });
});

describe("nonSignerProofs", () => {
  /** Split a proof into its EIP-2537 key and its 32-byte siblings. */
  function split(proof: Buffer): { key: Buffer; siblings: Buffer[] } {
    const siblings: Buffer[] = [];
    for (let at = EIP2537_G1_LENGTH; at < proof.length; at += WORD) siblings.push(proof.subarray(at, at + WORD));
    return { key: proof.subarray(0, EIP2537_G1_LENGTH), siblings };
  }

  /** Whether `proof` proves member `index` of `c`: its key, and siblings folding its leaf to the `pubkeys` root. */
  function expectProofOf(proof: Buffer, c: SyncCommittee, index: number): void {
    const { key, siblings } = split(proof);
    expect(key).toEqual(g1ToEip2537(memberPoint(index)));
    const gindex = BigInt(c.pubkeys.length + index);
    expect(foldBranch(pubkeyLeaf(c.pubkeys[index]), siblings, gindex)).toEqual(merkleize(c.pubkeys.map(pubkeyLeaf)));
  }

  it("given members 1 and 3 of 4 did not sign, then it proves each, in index order, to the pubkeys root", () => {
    const c = committee(4);

    const proofs = nonSignerProofs(c, Buffer.from([0b0101]));

    expect(proofs).toHaveLength(2);
    expectProofOf(proofs[0], c, 1);
    expectProofOf(proofs[1], c, 3);
  });

  it("given every member signed, then there are no proofs", () => {
    expect(nonSignerProofs(committee(4), Buffer.from([0b1111]))).toEqual([]);
  });

  it("given a two-byte bitvector, then member i is bit i % 8 of byte i / 8, least significant first", () => {
    const c = committee(16);

    const proofs = nonSignerProofs(c, Buffer.from([0xff, 0xfe]));

    expect(proofs).toHaveLength(1);
    expectProofOf(proofs[0], c, 8);
  });
});
