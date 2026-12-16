/**
 * Signer rotation, chain-agnostic: the handle a `signers: rotatable/<how>` network gives the rotation
 * cases (docs/test-catalog/clpr/verifier/signer-rotation.md), and what a destination shows of it, through
 * a Solidity ClprService or Hiero's native one. Each `<how>` lives in its own module (`qbft-vote`:
 * qbft-signers.ts, `qbft-contract`: qbft-contract-signers.ts, Ethereum's sync committee: sync-committee-signers.ts,
 * which `rotatableSigners` returns once eth1's `signers` fact names it); the cases only see this one.
 */

import { ethers } from "ethers";
import { getNetworkDef } from "#catalog/networks.js";
import { BeaconApi } from "#clpr/eth/beacon-api.js";
import { beaconUrl } from "#clpr/wiring/networks.js";
import type { ClprEvmFacet } from "./clpr-evm.js";
import { pollUntil } from "./app-harness.js";
import { HieroChannelWatch, SOLO_NODE, type BlockSource, type HieroChannelWrite } from "./hiero-channel.js";
import { qbftContractSigners } from "./qbft-contract-signers.js";
import { qbftVoteSigners } from "./qbft-signers.js";

/**
 * A change of the signing set, at the first position signed under the new set. A position counts what the
 * source's trust anchor ids count: a source block on QBFT header mode, a sync-committee period on Ethereum.
 */
export interface Rotation {
  position: bigint;
}

/** What a rotation case needs from its source, whatever the chain. */
export interface RotatableSigners {
  /** Change the set `n` times (default 1), one member each; resolves at the first block under the last set. */
  rotate(n?: number): Promise<Rotation>;
  /** `n` changes, one member each, none undoing another: the first block under each new set. */
  diverge(n: number): Promise<Rotation[]>;
  /**
   * Two changes, one member out and back in (or in and back out), the second undoing the first exactly: the first
   * block under each new set. Absent where the mechanism can't make one.
   */
  leaveAndReturn?(): Promise<Rotation[]>;
  /** The position a destination's trust anchor id stands for, in Rotation.position's units. */
  positionOf(anchorId: string): bigint;
  /**
   * The trust anchor a destination holding `prior` stores with the id `anchorId`;
   * undefined when `prior` is not an anchor this source's rotations move.
   */
  anchor(prior: string, anchorId: string): Promise<string | undefined>;
  /** The most one change takes to land, the network's rotationLatencyMs; `rotate(n)` waits up to n times this. */
  readonly timeoutMs: number;
  /** The most changes one bundle proves; a longer catch-up spans several bundles. */
  readonly rotationsPerBundle: number;
  /** The rotationsPerBundle a relay running `relayConfig` (its rendered config file) gives this source. */
  rotationsPerBundleUnder(relayConfig: string): number;
  /** The changes a bundle's proof bytes prove. */
  rotationsIn(proof: string): number;
  /**
   * The changes this handle made at positions after `from` and up to `to`: what a bundle that moved a
   * destination's anchor between the two proved, where the destination doesn't show the bundle's proof.
   */
  changesBetween(from: bigint, to: bigint): number;
  /** Bring the set back to the one the network started with. */
  restore(): Promise<void>;
}

/** How a rotation handle reaches its network: JSON-RPC, and on an Ethereum network its beacon API. */
export interface SignerConnection {
  provider: ethers.JsonRpcProvider;
  /** The network's beacon REST API; throws on a network whose networks stage recorded none. */
  beacon(): BeaconApi;
}

/** The connection a rotation handle of `network` gets, over its JSON-RPC `provider`. */
export function signerConnection(network: string, provider: ethers.JsonRpcProvider): SignerConnection {
  return { provider, beacon: () => new BeaconApi(beaconUrl(network)) };
}

/** The rotation handle of `network`, or undefined when its `signers` fact is not `rotatable/*`. */
export function rotatableSigners(network: string, connection: SignerConnection): RotatableSigners | undefined {
  switch (getNetworkDef(network).facts.signers) {
    case "rotatable/qbft-vote":
      return qbftVoteSigners(network, connection.provider);
    case "rotatable/qbft-contract":
      return qbftContractSigners(network, connection.provider);
    default:
      return undefined;
  }
}

// ─── The destination's view ───────────────────────────────────────────────────

const BUNDLE_EVENTS = new ethers.Interface([
  "event BundleProcessed(bytes32 indexed channelId, uint64 receivedUpTo, uint64 ackedUpTo, uint256 messageCount)",
  "function submitBundle(bytes32 channelId, bytes proofBytes)",
]);

/** A destination's trust anchor for a channel. What its id counts is the source's (RotatableSigners.positionOf). */
export interface TrustAnchor {
  anchor: string;
  id: string;
  receivedMessageId: bigint;
}

/** A bundle the destination processed for a channel. */
export interface ProcessedBundle {
  block: number;
  messageCount: bigint;
  rotations: number;
  /** The proof bytes its submitBundle carried; absent where the destination doesn't show them (a native node). */
  proof?: string;
}

/** What a destination shows of a source's rotations. Blocks are the destination's own. */
export interface RotationView {
  /** The first block a bundle processed from now on can be in. */
  nextBlock(): Promise<number>;
  /** Resolves once the view shows every bundle processed before the call. */
  sync(): Promise<void>;
  /** The destination's trust anchor for `channelId` as of `block` (default: now). */
  trustAnchor(channelId: string, block?: number): Promise<TrustAnchor>;
  /** The bundles it processed for `channelId` from `fromBlock` on, each with the rotations it proves. */
  processedBundles(channelId: string, fromBlock: number, source: RotatableSigners): Promise<ProcessedBundle[]>;
}

/**
 * A Solidity destination's view: getChannel at a block, and each BundleProcessed with the rotations its
 * transaction's submitBundle proof proves, as the source's handle counts them.
 */
export function solidityRotationView(evm: ClprEvmFacet): RotationView {
  return {
    nextBlock: () => evm.nextBlock(),
    // A Solidity destination's state is read at the latest block, which holds every processed bundle.
    sync: async () => {},
    async trustAnchor(channelId, blockTag) {
      // getChannel isn't a view (it delegatecalls into ChannelLogic), so it is read with an eth_call.
      const ch = await evm.clprService().getChannel.staticCall(channelId, { blockTag });
      return { anchor: ch.trustAnchor as string, id: ch.trustAnchorId as string, receivedMessageId: ch.receivedMessageId as bigint };
    },
    async processedBundles(channelId, fromBlock, source) {
      const { provider } = evm.client;
      const topic = BUNDLE_EVENTS.getEvent("BundleProcessed")!.topicHash;
      const logs = await provider.getLogs({ address: evm.serviceAddress, topics: [topic, channelId], fromBlock });
      return Promise.all(
        logs.map(async (log) => {
          const event = BUNDLE_EVENTS.parseLog(log)!;
          const tx = await provider.getTransaction(log.transactionHash);
          if (!tx) throw new Error(`[signer-rotation] no transaction ${log.transactionHash}`);
          const [, proofBytes] = BUNDLE_EVENTS.decodeFunctionData("submitBundle", tx.data);
          const proof = proofBytes as string;
          return { block: log.blockNumber, messageCount: event.args.messageCount as bigint, rotations: source.rotationsIn(proof), proof };
        }),
      );
    },
  };
}

/** How long a native node may take to complete the block in progress (blocks close every few seconds). */
const SYNC_TIMEOUT_MS = 60_000;

/**
 * The view of a native destination: Hiero (`SOLO_NODE`, the default). It has no
 * a channel query, so it follows the channel's writes in the node's block stream from the moment the view is made
 * (HieroChannelWatch): make it before the channel is next written. A write that moves the anchor is a bundle that
 * proved rotations, and as the proof isn't shown, it counts the changes the source's handle made between the two
 * anchors. Its message count is the received ids it adds.
 */
export function nativeRotationView(source: BlockSource = SOLO_NODE): RotationView {
  const watch = HieroChannelWatch.start(source);
  const anchored = (channelId: string) => watch.history(channelId).filter((w) => w.trustAnchorId !== "0x");
  return {
    nextBlock: async () => watch.nextBlock(),
    // A write shows once its block completes: wait for the block in progress now.
    async sync() {
      const pending = watch.nextBlock();
      await pollUntil(`the node to complete block ${pending}`, async () => watch.nextBlock(), (next) => next > pending, SYNC_TIMEOUT_MS);
    },
    async trustAnchor(channelId, block) {
      const write = anchored(channelId).filter((w) => block === undefined || w.block <= block).at(-1);
      if (!write) throw new Error(`[signer-rotation] the node has written no anchor of channel ${channelId} since its view was made`);
      return { anchor: write.trustAnchor, id: write.trustAnchorId, receivedMessageId: BigInt(write.receivedMessageId) };
    },
    processedBundles: async (channelId, fromBlock, source) => anchorMoves(anchored(channelId), fromBlock, source),
  };
}

/**
 * The bundles a channel's writes from `fromBlock` on show where the proof is not shown: each write that moves the
 * anchor (from the write before it), with the changes the source's handle made between the two anchors and the
 * received message ids it adds. `writes` is the channel's, oldest first, each holding an anchor.
 */
export function anchorMoves(
  writes: readonly Pick<HieroChannelWrite, "block" | "trustAnchorId" | "receivedMessageId">[],
  fromBlock: number,
  source: Pick<RotatableSigners, "changesBetween" | "positionOf">,
): ProcessedBundle[] {
  return writes.flatMap((w, i) => {
    const prior = writes[i - 1];
    if (!prior || w.block < fromBlock || w.trustAnchorId === prior.trustAnchorId) return [];
    const rotations = source.changesBetween(source.positionOf(prior.trustAnchorId), source.positionOf(w.trustAnchorId));
    return [{ block: w.block, messageCount: BigInt(w.receivedMessageId - prior.receivedMessageId), rotations }];
  });
}
