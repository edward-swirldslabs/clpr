/**
 * payload.ts
 *
 * Encoders for EthMainnetVerifier's config wire format (clpr-smart-contracts, `EthMainnetCodec`, Gloas),
 * built from real beacon light-client data:
 *
 *   - config:  RLP [anchorHeader, currentCommittee, currentCommitteeBranch, updateHeader, syncAggregate,
 *                   nonSignerProofs, nextCommittee, nextCommitteeBranch, gvr, forkVersion, ledgerConfiguration,
 *                   codeHash], committees as [pubkeysRoot, aggregate]; the window is a light-client bootstrap
 *                   (anchor + current) plus a light-client update (update header + next, signed by current)
 *
 * Bundles (`[rotations, delivery]`) are built
 * by the relay (clpr-evm-endpoint EthereumPosBundleConstructor), not here. BLS points go on the wire EIP-2537 uncompressed; SSZ roots are over the compressed keys, as on
 * chain. The encoder doesn't judge validity: `assertConfigWindow` checks beacon data against the roots the
 * verifier folds it to.
 */

import { ethers } from "ethers";
import { rlpUint } from "#clpr/qbft-config-proof.js";
import type { SyncCommittee } from "#clpr/eth/beacon-api.js";
import { g2CompressedToEip2537 } from "#clpr/eth/bls-points.js";
import { type BeaconBlockHeader, CURRENT_SYNC_COMMITTEE_GINDEX, NEXT_SYNC_COMMITTEE_GINDEX } from "#clpr/eth/beacon.js";
import { foldBranch, syncCommitteeRoot } from "#clpr/eth/ssz.js";
import { type Committee, committeeFrom, memberSigned, nonSignerProofs } from "#clpr/eth/sync-committee.js";

const hex = (b: Uint8Array): string => ethers.hexlify(b);

/** `[slot, proposerIndex, parentRoot, stateRoot, bodyRoot]`: a beacon header as every Ethereum proof carries it. */
export function headerItem(h: BeaconBlockHeader): ethers.RlpStructuredData {
  return [rlpUint(h.slot), rlpUint(h.proposerIndex), hex(h.parentRoot), hex(h.stateRoot), hex(h.bodyRoot)];
}

/** `[pubkeysRoot, aggregate]`: how config and rotations commit to a committee. */
function commitmentItem(c: Committee): ethers.RlpStructuredData {
  return [hex(c.pubkeysRoot), hex(c.aggregate)];
}

/** The sync aggregate that signs the update header, as a config and a bundle carry it. */
export interface SyncAggregate {
  /** `Bitvector[SYNC_COMMITTEE_SIZE]`, LSB first. */
  bits: Buffer;
  /** EIP-2537 uncompressed G2, 256 bytes. */
  signature: Buffer;
}

/**
 * The committee window `verifyConfig` installs: `current` is proven against the anchor header's state, `next`
 * against the update header's, and `current` signed the update header.
 */
export interface ConfigWindow {
  /** The beacon block the window is taken at: the verifier anchors at `anchorHeader.slot / slotsPerPeriod`. */
  anchorHeader: BeaconBlockHeader;
  current: Committee;
  /** `current_sync_committee` branch to `anchorHeader.stateRoot` (gindex 2945). */
  currentBranch: Buffer[];
  /** A block in the anchor's period whose state holds `next_sync_committee`, with high participation. */
  updateHeader: BeaconBlockHeader;
  syncAggregate: SyncAggregate;
  /** `key ‖ siblings` (128 + 32 × depth bytes) of each member whose bit is clear, in index order. */
  nonSignerProofs: Buffer[];
  next: Committee;
  /** `next_sync_committee` branch to `updateHeader.stateRoot` (gindex 2946). */
  nextBranch: Buffer[];
}

export interface ConfigPayloadInput extends ConfigWindow {
  genesisValidatorsRoot: Buffer;
  forkVersion: Buffer;
  /** A control message wrapping the peer's `ClprLedgerConfiguration` (`wrapLedgerConfigAsControlMessage`). */
  ledgerConfiguration: string;
  /** The peer ClprService's code hash. */
  codeHash: string;
}

/** The window of a bootstrap and an update of the same period; the update's signature is converted to EIP-2537. */
export function buildConfigWindow(opts: {
  anchorHeader: BeaconBlockHeader;
  current: SyncCommittee;
  currentBranch: Buffer[];
  updateHeader: BeaconBlockHeader;
  participationBits: Buffer;
  compressedSignature: Buffer;
  next: SyncCommittee;
  nextBranch: Buffer[];
}): ConfigWindow {
  return {
    anchorHeader: opts.anchorHeader,
    current: committeeFrom(opts.current),
    currentBranch: opts.currentBranch,
    updateHeader: opts.updateHeader,
    syncAggregate: { bits: opts.participationBits, signature: g2CompressedToEip2537(opts.compressedSignature) },
    nonSignerProofs: nonSignerProofs(opts.current, opts.participationBits),
    next: committeeFrom(opts.next),
    nextBranch: opts.nextBranch,
  };
}

/** The 12-field RLP config payload `verifyConfig` decodes, as hex. */
export function encodeConfigPayload(c: ConfigPayloadInput): string {
  return ethers.encodeRlp([
    headerItem(c.anchorHeader),
    commitmentItem(c.current),
    c.currentBranch.map(hex),
    headerItem(c.updateHeader),
    [hex(c.syncAggregate.bits), hex(c.syncAggregate.signature)],
    c.nonSignerProofs.map(hex),
    commitmentItem(c.next),
    c.nextBranch.map(hex),
    hex(c.genesisValidatorsRoot),
    hex(c.forkVersion),
    c.ledgerConfiguration,
    c.codeHash,
  ]);
}

/**
 * The checks `verifyConfig` makes on the window that need no pairing, in its order, so a bad window fails here
 * by name. The signature itself is not verified here, and neither is that the update header is in the anchor's
 * period, which the contract doesn't check either: `ethConfigInputAt` does.
 */
export function assertConfigWindow(w: ConfigWindow): void {
  const folds = (c: Committee, branch: Buffer[], gindex: bigint, stateRoot: Buffer) =>
    foldBranch(syncCommitteeRoot(c.pubkeysRoot, c.compressedAggregate), branch, gindex).equals(stateRoot);
  if (!folds(w.current, w.currentBranch, CURRENT_SYNC_COMMITTEE_GINDEX, w.anchorHeader.stateRoot)) {
    throw new Error(`current committee branch does not fold to the state root of anchor slot ${w.anchorHeader.slot}`);
  }
  if (!folds(w.next, w.nextBranch, NEXT_SYNC_COMMITTEE_GINDEX, w.updateHeader.stateRoot)) {
    throw new Error(`next committee branch does not fold to the state root of update slot ${w.updateHeader.slot}`);
  }
  if (w.current.pubkeysRoot.equals(w.next.pubkeysRoot)) {
    throw new Error(`committee window at slot ${w.anchorHeader.slot} is not distinct (verifyConfig: ConfigWindowNotDistinct)`);
  }
  const size = w.current.pubkeys.length;
  if (w.syncAggregate.bits.length !== size / 8) {
    throw new Error(`sync aggregate has ${w.syncAggregate.bits.length} bitvector bytes, expected ${size / 8} (InvalidSyncAggregate)`);
  }
  const signers = size - w.nonSignerProofs.length;
  let set = 0;
  for (let i = 0; i < size; i++) if (memberSigned(w.syncAggregate.bits, i)) set++;
  if (set !== signers) throw new Error(`${set} participation bits set but ${w.nonSignerProofs.length} non-signer proofs for ${size} members`);
  if (set * 3 < size * 2) throw new Error(`update header signed by ${set} of ${size} members, below 2/3 participation`);
}
