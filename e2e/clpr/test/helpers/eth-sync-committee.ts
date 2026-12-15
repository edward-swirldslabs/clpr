/**
 * What the sync-committee cases (docs/test-catalog/clpr/verifier/eth-sync-committee.md) read of an Ethereum
 * endpoint's beacon chain, through its Beacon Node API (the endpoint handle's `beacon` facet): the sync-committee
 * period of its finalized checkpoint, and how much of the committee signed its newest sync aggregate. And the
 * period an Ethereum peer's trust anchor id names.
 */

import { ethers } from "ethers";
import type { BeaconClient } from "#shared/chains/beacon.js";
import { BeaconApi } from "#clpr/eth/beacon-api.js";
import { finalizedCheckpoint } from "#clpr/eth/finality.js";
import { type BeaconPreset, periodOfSlot } from "#clpr/eth/beacon.js";
import { pollUntil } from "./app-harness.js";

/** Length of an Ethereum peer's trust anchor id: its period as 8 big-endian bytes. */
const ANCHOR_ID_LENGTH = 8;

/** How much of a sync committee signed an aggregate, and the period it was signed in. */
export interface Participation {
  signers: number;
  committeeSize: number;
  period: bigint;
}

/** An Ethereum endpoint's sync committees, as its beacon node reports them. */
export interface SyncCommitteeView {
  /** The sync-committee period of the chain's latest finalized checkpoint. */
  finalizedPeriod(): Promise<bigint>;
  /** Wait until the finalized checkpoint is in `period` or later, and return the period it is in. */
  waitForFinalizedPeriod(period: bigint, timeoutMs: number): Promise<bigint>;
  /** How much of its committee signed the newest sync aggregate a relay can prove a header with. */
  participation(): Promise<Participation>;
}

/** The view of the beacon chain `client` reaches. */
export function syncCommitteeView(client: BeaconClient): SyncCommitteeView {
  const { network } = client;
  const beacon = new BeaconApi(client.url);
  let preset: BeaconPreset | undefined;
  const presetOf = async (): Promise<BeaconPreset> => (preset ??= await beacon.preset());
  const view: SyncCommitteeView = {
    async finalizedPeriod() {
      return (await finalizedCheckpoint(beacon, await presetOf())).period;
    },
    waitForFinalizedPeriod: (period, timeoutMs) =>
      pollUntil(`${network}'s finalized checkpoint to reach sync-committee period ${period}`, view.finalizedPeriod, (p) => p >= period, timeoutMs, 5_000),
    async participation() {
      const p = await presetOf();
      const { participationBits, signatureSlot } = await beacon.latestSyncAggregate();
      return { signers: countSetBits(participationBits), committeeSize: p.syncCommitteeSize, period: periodOfSlot(signatureSlot, p) };
    },
  };
  return view;
}

function countSetBits(bits: Buffer): number {
  let set = 0;
  for (const byte of bits) for (let b = byte; b > 0; b >>= 1) set += b & 1;
  return set;
}


/** The sync-committee period an Ethereum peer's trust anchor id names. */
export function anchorPeriod(trustAnchorId: string): bigint {
  if (ethers.dataLength(trustAnchorId) !== ANCHOR_ID_LENGTH) {
    throw new Error(`trust anchor id ${trustAnchorId} is not an Ethereum period (${ANCHOR_ID_LENGTH} big-endian bytes)`);
  }
  return BigInt(trustAnchorId);
}
