/**
 * beacon.ts
 *
 * The beacon chain facts EthMainnetVerifier (clpr-smart-contracts) depends on, as `ClprBeaconSpec` holds them:
 * the preset and the slot → sync-committee-period arithmetic it drives, the block header, and the generalized
 * indices of the Gloas `BeaconState` and `BeaconBlockBody` fields the proofs reach. Pure values, no I/O.
 */

/**
 * The beacon preset values the verifier depends on. A preset is fixed when a client is built (eth1 runs a
 * minimal build of nimbus); `PRESET_BASE` in config.yaml only names it. EthMainnetVerifier hardcodes
 * mainnet's; the devnet runs the minimal preset, so its verifier is the EthE2EVerifier, deployed
 * with the values the beacon node reports (`BeaconApi.preset`).
 */
export interface BeaconPreset {
  slotsPerEpoch: bigint;
  epochsPerSyncCommitteePeriod: bigint;
  /** A power of two: 2^depth leaves of the `pubkeys` tree. */
  syncCommitteeSize: number;
}

export interface BeaconBlockHeader {
  slot: bigint;
  proposerIndex: bigint;
  parentRoot: Buffer;
  stateRoot: Buffer;
  bodyRoot: Buffer;
}

/** `finalized_checkpoint.root` in the Gloas `BeaconState`. */
export const FINALIZED_ROOT_GINDEX = 735n;
/** `current_sync_committee` in the Gloas `BeaconState`. */
export const CURRENT_SYNC_COMMITTEE_GINDEX = 2945n;
/** `next_sync_committee` in the Gloas `BeaconState`. */
export const NEXT_SYNC_COMMITTEE_GINDEX = 2946n;
/** `execution_block_hash` in the Gloas `BeaconBlockBody`. */
export const EXECUTION_BLOCK_HASH_GINDEX = 2856n;

export function periodOfEpoch(epoch: bigint, p: BeaconPreset): bigint {
  return epoch / p.epochsPerSyncCommitteePeriod;
}

export function periodOfSlot(slot: bigint, p: BeaconPreset): bigint {
  return slot / slotsPerPeriod(p);
}

function slotsPerPeriod(p: BeaconPreset): bigint {
  return p.slotsPerEpoch * p.epochsPerSyncCommitteePeriod;
}

/** Depth of the `SyncCommittee.pubkeys` tree, EthE2EVerifier's `syncCommitteeDepth`: 5 minimal, 9 mainnet. */
export function syncCommitteeDepth(p: BeaconPreset): number {
  const depth = Math.log2(p.syncCommitteeSize);
  if (!Number.isInteger(depth)) throw new Error(`SYNC_COMMITTEE_SIZE ${p.syncCommitteeSize} is not a power of two`);
  return depth;
}
