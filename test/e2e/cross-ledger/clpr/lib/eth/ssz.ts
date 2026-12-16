/**
 * ssz.ts
 *
 * The SSZ hashing EthMainnetVerifier (clpr-smart-contracts) checks on chain, mirrored off chain so
 * the e2e can build and self-check its proofs: `ClprBeaconSsz` (branch folding, header root) and
 * `ClprCommitteeMerkle` (the SSZ root of `SyncCommittee.pubkeys`). The gindices and the header it hashes are in
 * beacon.ts. Pure functions, no I/O.
 */

import { createHash } from "node:crypto";
import type { BeaconBlockHeader } from "#clpr/eth/beacon.js";

const BLS_PUBKEY_COMPRESSED_LENGTH = 48;

function sha256(...parts: Uint8Array[]): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

/** SSZ uintN chunk: little-endian, zero-padded to 32 bytes. */
function uintToLE32(v: bigint): Buffer {
  if (v < 0n || v >= 1n << 256n) throw new Error(`uintToLE32: ${v} out of range`);
  const b = Buffer.alloc(32);
  for (let i = 0; i < 32 && v > 0n; i++) {
    b[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return b;
}

/** Balanced binary merkleization over a power-of-two number of 32-byte leaves. */
export function merkleize(leaves: Buffer[]): Buffer {
  if (leaves.length === 0 || (leaves.length & (leaves.length - 1)) !== 0) {
    throw new Error(`merkleize: leaf count ${leaves.length} is not a power of two`);
  }
  let nodes = leaves;
  while (nodes.length > 1) {
    const up: Buffer[] = [];
    for (let i = 0; i < nodes.length; i += 2) up.push(sha256(nodes[i], nodes[i + 1]));
    nodes = up;
  }
  return nodes[0];
}

/**
 * Fold `leaf` up a bottom-up `branch` at generalized index `gindex` (`ClprBeaconSsz.verifyProof`).
 * Throws when the branch length doesn't match the gindex depth, which the contract rejects outright.
 */
export function foldBranch(leaf: Buffer, branch: Buffer[], gindex: bigint): Buffer {
  if (gindex >> BigInt(branch.length) !== 1n) {
    throw new Error(`foldBranch: ${branch.length} siblings do not match gindex ${gindex}`);
  }
  let computed = leaf;
  let idx = gindex;
  for (const sibling of branch) {
    computed = (idx & 1n) === 1n ? sha256(sibling, computed) : sha256(computed, sibling);
    idx >>= 1n;
  }
  return computed;
}

/** `hash_tree_root(BeaconBlockHeader)`: five fields padded to eight chunks. */
export function beaconBlockHeaderRoot(h: BeaconBlockHeader): Buffer {
  const zero = Buffer.alloc(32);
  return merkleize([
    uintToLE32(h.slot),
    uintToLE32(h.proposerIndex),
    h.parentRoot,
    h.stateRoot,
    h.bodyRoot,
    zero,
    zero,
    zero,
  ]);
}

/** SSZ leaf of a compressed BLS pubkey: `sha256(pubkey48 ‖ 16 zero bytes)`. */
export function pubkeyLeaf(compressed: Buffer): Buffer {
  if (compressed.length !== BLS_PUBKEY_COMPRESSED_LENGTH) {
    throw new Error(`pubkeyLeaf: expected a 48-byte compressed key, got ${compressed.length}`);
  }
  return sha256(compressed, Buffer.alloc(16));
}

/** Every level of the `SyncCommittee.pubkeys` tree, leaves first. */
export function committeeMerkleLevels(compressedPubkeys: Buffer[]): Buffer[][] {
  const n = compressedPubkeys.length;
  if (n === 0 || (n & (n - 1)) !== 0) throw new Error(`committee has ${n} keys, not a power of two`);
  const levels: Buffer[][] = [compressedPubkeys.map(pubkeyLeaf)];
  while (levels[levels.length - 1].length > 1) {
    const prev = levels[levels.length - 1];
    const up: Buffer[] = [];
    for (let i = 0; i < prev.length; i += 2) up.push(sha256(prev[i], prev[i + 1]));
    levels.push(up);
  }
  return levels;
}

/** The bottom-up siblings (one per tree level) proving member `index` (`ClprCommitteeMerkle.verifyAndExtractKey`). */
export function committeeMerkleProof(levels: Buffer[][], index: number): Buffer[] {
  const siblings: Buffer[] = [];
  let idx = index;
  for (let level = 0; level < levels.length - 1; level++) {
    siblings.push(levels[level][idx ^ 1]);
    idx >>= 1;
  }
  return siblings;
}

/** `hash_tree_root(SyncCommittee)`: the leaf a `next_sync_committee_branch` proves. */
export function syncCommitteeRoot(pubkeysRoot: Buffer, compressedAggregate: Buffer): Buffer {
  return sha256(pubkeysRoot, pubkeyLeaf(compressedAggregate));
}
