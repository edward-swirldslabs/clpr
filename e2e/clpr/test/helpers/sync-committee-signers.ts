/**
 * The `rotatable/sync-committee` mechanism behind the chain-agnostic rotation handle (signer-rotation.ts): an
 * Ethereum proof-of-stake network, whose signing set is the beacon chain's sync committee. The protocol picks a new
 * committee every period, so the harness can only wait for a rotation, never force one or choose its members.
 *
 * A position is a sync-committee period. eth1 runs the minimal preset with 2 s slots (shared/charts/eth/values.yaml),
 * so one period is 64 slots, about 2.1 min. The relay keeps a destination one period behind finality, so the period
 * a destination can rotate to is the finalized period minus one. Encodings: EthMainnetCodec.sol:68-77, 479-495 and
 * EthMainnetVerifier.sol:220-250 in clpr-smart-contracts; bundles from clpr-evm-endpoint's
 * EthereumPosBundleConstructor (`[rotations, delivery]`, or `[rotations]` for a rotation-only catch-up).
 */

import { ethers } from "ethers";
import { getNetworkDef } from "#catalog/networks.js";
import { finalizedCheckpoint } from "#clpr/eth/finality.js";
import type { BeaconPreset } from "#clpr/eth/beacon.js";
import { committeeFrom } from "#clpr/eth/sync-committee.js";
import { pollUntil } from "./app-harness.js";
import { anchorPeriod } from "./eth-sync-committee.js";
import type { RotatableSigners, Rotation, SignerConnection } from "./signer-rotation.js";

/** The relay's rotation cap, its default (clpr-evm-endpoint EthereumPosBundleConstructor.java:221). */
const DEFAULT_MAX_ROTATIONS_PER_BUNDLE = 30;
/**
 * The most one rotation takes to reach a destination on a network whose catalog entry sets no rotationLatencyMs:
 * one period (128 s on eth1) plus finality's lag of two to three epochs, with room for a devnet that misses slots.
 * The issue measures 3-5 min; the sync-committee cases bound a period the same way (MAX_PERIOD_MS).
 */
const ROTATION_LATENCY_MS = 300_000;
/** A period lasts minutes, so the handle reads finality every few seconds. */
const POLL_MS = 5_000;

// ─── Pure ─────────────────────────────────────────────────────────────────────

/** A committee as an Ethereum trust anchor commits to it: its EIP-2537 aggregate key (128 bytes) and its pubkeys root. */
export interface AnchorCommittee {
  aggregate: string;
  pubkeysRoot: string;
}

/** The Solidity anchor's layout: gvr, fork version, channel id, code hash, period, then two committees (EthMainnetCodec.sol:68-77). */
const PERIOD_OFFSET = 100;
const COMMITTEES_OFFSET = 108;
const AGGREGATE_BYTES = 128;
const ANCHOR_BYTES = COMMITTEES_OFFSET + 2 * (AGGREGATE_BYTES + 32);

/**
 * The anchor a Solidity Ethereum verifier holding `prior` stores once it rotates to `period`: that period's
 * committee as current and the next period's as next, with the chain-pinning fields carried over
 * (EthMainnetVerifier._applyRotation). Undefined when `prior` is not a Solidity Ethereum anchor.
 */
export function followingEthAnchor(prior: string, period: bigint, current: AnchorCommittee, next: AnchorCommittee): string | undefined {
  if (ethers.dataLength(prior) !== ANCHOR_BYTES) return undefined;
  return ethers.concat([
    ethers.dataSlice(prior, 0, PERIOD_OFFSET),
    ethers.toBeHex(period, 8),
    current.aggregate,
    current.pubkeysRoot,
    next.aggregate,
    next.pubkeysRoot,
  ]);
}

/** The rotations an Ethereum bundle's proof bytes carry: the length of its first item, `[rotation, …]`. */
export function ethRotationsInBundle(proofBytes: string): number {
  const [rotations] = ethers.decodeRlp(proofBytes) as unknown[];
  if (!Array.isArray(rotations)) throw new Error("not an Ethereum bundle: its first item is not a list of rotations");
  return rotations.length;
}

/** The rotations between two periods: the committee changes every period, whatever the harness does. */
export function periodsBetween(from: bigint, to: bigint): number {
  return to > from ? Number(to - from) : 0;
}

/** The rotations per bundle a relay running `relayConfig` (its rendered config file) allows (`beacon.maxRotationsPerBundle`). */
export function rotationsPerBundleUnder(relayConfig: string): number {
  return Number(/maxRotationsPerBundle: (\d+)/.exec(relayConfig)?.[1] ?? DEFAULT_MAX_ROTATIONS_PER_BUNDLE);
}

// ─── Live: the `rotatable/sync-committee` mechanism ───────────────────────────

/** What the handle reads of an Ethereum network's beacon chain. */
export interface SyncCommitteeSource {
  /** The sync-committee period of the latest finalized checkpoint. */
  finalizedPeriod(): Promise<bigint>;
  /** The committee that signs in `period`. */
  committee(period: bigint): Promise<AnchorCommittee>;
}

/** The source the beacon API of `connection` gives. */
export function beaconCommittees(connection: SignerConnection): SyncCommitteeSource {
  const beacon = connection.beacon();
  let preset: BeaconPreset | undefined;
  return {
    finalizedPeriod: async () => (await finalizedCheckpoint(beacon, (preset ??= await beacon.preset()))).period,
    // A period's committee is the next committee of the update attested in the period before it.
    async committee(period) {
      const c = committeeFrom((await beacon.lightClientUpdate(period - 1n)).next);
      return { aggregate: ethers.hexlify(c.aggregate), pubkeysRoot: ethers.hexlify(c.pubkeysRoot) };
    },
  };
}

/** The rotation handle of a `signers: rotatable/sync-committee` network. */
export function syncCommitteeSigners(network: string, connection: SignerConnection): RotatableSigners {
  const def = getNetworkDef(network);
  return syncCommitteeHandle(network, beaconCommittees(connection), {
    timeoutMs: def.rotationLatencyMs ?? ROTATION_LATENCY_MS,
    rotationsPerBundle: def.relayHopCap ?? DEFAULT_MAX_ROTATIONS_PER_BUNDLE,
  });
}

/**
 * The handle over `source`. `rotate` and `diverge` wait for each period boundary past the one a destination can
 * reach now; every period has a new committee, so none undoes another, and no member can leave and return on cue.
 */
export function syncCommitteeHandle(
  network: string,
  source: SyncCommitteeSource,
  opts: { timeoutMs: number; rotationsPerBundle: number; pollMs?: number },
): RotatableSigners {
  const { timeoutMs, rotationsPerBundle, pollMs = POLL_MS } = opts;
  /** The latest period a destination can rotate to: the relay holds it one period behind finality. */
  const reachable = async () => (await source.finalizedPeriod()) - 1n;

  /** Wait until a destination can reach `period`, at most `changes` rotations' time. */
  async function reach(period: bigint, changes: number): Promise<Rotation> {
    await pollUntil(`${network} to finalize past sync-committee period ${period}`, reachable, (p) => p >= period, changes * timeoutMs, pollMs);
    return { position: period };
  }

  return {
    timeoutMs,
    rotationsPerBundle,
    rotationsPerBundleUnder,
    async rotate(n = 1) {
      return reach((await reachable()) + BigInt(n), n);
    },
    async diverge(n) {
      const from = await reachable();
      const changes: Rotation[] = [];
      for (let i = 1; i <= n; i++) changes.push(await reach(from + BigInt(i), 1));
      return changes;
    },
    // A Solidity verifier's anchor id is the period as 8 big-endian bytes (EthMainnetCodec.periodId).
    positionOf: anchorPeriod,
    async anchor(prior, anchorId) {
      const period = anchorPeriod(anchorId);
      return followingEthAnchor(prior, period, await source.committee(period), await source.committee(period + 1n));
    },
    rotationsIn: ethRotationsInBundle,
    changesBetween: periodsBetween,
    // The protocol picks every committee: there is nothing to put back.
    restore: async () => {},
  };
}
