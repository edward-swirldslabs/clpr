/**
 * Hostile bundle submissions to a destination's Solidity ClprService (clpr/bundle-adversarial): the
 * relay's own bundle, captured from the destination chain (bundle-capture.ts), replayed or altered,
 * and submitted by an account that isn't the relay.
 *
 * A tampered proof is refused by the verifier the destination runs for the source's proof type (the
 * `verifier` of the edge source→destination), so the errors a refusal may carry are that verifier's,
 * together with the ClprService's own around it. They are listed per verifier: a binding whose
 * verifier has no list fails rather than judging its refusals by another verifier's errors.
 */

import { ethers } from "ethers";
import type { ValueOf } from "#catalog/capabilities.js";
import { getNetworkDef } from "#catalog/networks.js";
import type { Identity } from "#shared/chains/types.js";
import { deriveEdge, isUnsupported } from "#shared/catalog/edges.js";
import { nodeFacts } from "#shared/catalog/facts.js";
import { captureRelayBundle, submitBundleRaw, type CapturedRelayBundle } from "./bundle-capture.js";
import { topUp } from "./burst-sender.js";
import type { ClprEvmFacet } from "./clpr-evm.js";
import type { Dispatch, RecorderApps } from "./recorder-apps.js";

export type { CapturedRelayBundle } from "./bundle-capture.js";

/** What a ClprService refuses a bundle it has already processed with. */
export const REPLAY_ERRORS = ["ClprReplayDetected", "NoProgress"] as const;

/**
 * Every named error a tampered proof can be refused with, by verifier. Diff a list against the
 * verifier's compiled ABI in clpr-smart-contracts when the verifier changes: a byte flip lands
 * somewhere different in every run's captured proof, so a missing name shows up as an occasional
 * failure on a correct refusal, not as a consistent one.
 */
const VERIFICATION_ERRORS: Partial<Record<ValueOf<"verifier">, readonly string[]>> = {
  // QbftHeaderModeVerifier (out/QbftHeaderModeVerifier.sol/QbftHeaderModeVerifier.json, with
  // clpr-smart-contracts' HandoffSetUnchanged), and the ClprService errors around it.
  // ClprBundleStartsAtOrBeforeAcked is in that ABI and deliberately absent: it refuses a bundle whose
  // first message is at or before the proven ackedMessageId, a progress check beside
  // ClprReplayDetected, which a tampered proof must not reach.
  "qbft@solidity": [
    "ClprBundleVerificationFailed",
    "ClprBundleVerificationFailedEmptyPayload",
    "ClprBundleVerificationFailedOneOfVariant",
    "ClprInvalidConfiguration",
    "ClprRunningHashMismatch",
    "ClprAckVerificationFailed",
    "ClprUnknownWireField",
    "CodeHashMismatch",
    "CurrentHeaderBehindWalk",
    "EmptySeals",
    "EmptyValidatorSet",
    "HandoffHeaderNotAscending",
    "HandoffSetUnchanged",
    "InvalidAccount",
    "InvalidConfigHeader",
    "InvalidConfigThrottleFieldCount",
    "InvalidExtraData",
    "InvalidHeader",
    "InvalidPayloadShape",
    "InvalidProofPayloadShape",
    "InvalidServiceAddressLength",
    "InvalidStorageEntry",
    "InvalidStorageProof",
    "InvalidStorageProofShape",
    "InvalidTrustAnchor",
    "InvalidTrustAnchorFields",
    "InvalidTrustedSet",
    "LastMessageSlotNotFound",
    "ManifestCommitmentMismatch",
    "ManifestServiceAddressMismatch",
    "ManifestVersionZero",
    "MPTEmptyProof",
    "MPTInlineNodeUnsupported",
    "MPTInvalidHashRef",
    "MPTInvalidNode",
    "MPTInvalidPathPrefix",
    "MPTKeyAbsent",
    "MPTKeyMismatch",
    "MPTProofEndedEarly",
    "QuorumNotReached",
    "RLPInvalidEncoding",
    // RlpCursor is the QBFT verifier's proof decoder. A tampered length prefix overruns its item, so a
    // byte flip hits this whenever it lands on a length byte, which depends on the captured proof's layout.
    "RlpCursorOutOfBounds",
    "RlpCursorScalarTooLong",
    "SealLengthMismatch",
    "SealRecoverFailed",
    "SlotNotProven",
    "TooManySetChanges",
    "TruncatedInput",
    "TrustLinkNotReached",
    "UnknownValidatorMode",
    "ValidatorSetTooLarge",
    "VarintOverflow",
    "WrongSetCommitment",
  ],
};

/** The errors `destination`'s verifier for `source`'s proofs, and the ClprService around it, can refuse a tampered proof with. */
export function verificationErrors(destination: string, source: string): readonly string[] {
  const edge = deriveEdge(nodeFacts(getNetworkDef(source)), nodeFacts(getNetworkDef(destination)));
  if (isUnsupported(edge)) throw new Error(`[bundle-adversarial] ${source}→${destination}: ${edge.unsupported}`);
  const { verifier } = edge;
  const errors = VERIFICATION_ERRORS[verifier];
  if (!errors) throw new Error(`[bundle-adversarial] no list of the errors ${verifier} refuses a tampered proof with (helpers/adversarial-bundles.ts)`);
  return errors;
}

/**
 * The errors a truncated or padded proof can be refused with: a verification error, a replay or
 * progress error, or a size or version error. Never Solidity's Panic: a decode path must check a
 * proof's length before it indexes the bytes, so a refusal by Panic fails the case.
 */
export function structuralErrors(destination: string, source: string): readonly string[] {
  return [
    ...verificationErrors(destination, source),
    ...REPLAY_ERRORS,
    "BundleTooLarge",
    "ClprPayloadTooLarge",
    "ClprProtocolVersionMismatch",
    "TooManyMessages",
  ];
}

/** The submitBundle transaction the relay sent the destination for the channel, from the dispatch's block on. */
export function captureBundle(apps: RecorderApps, dispatch: Dispatch, deadlineMs: number): Promise<CapturedRelayBundle> {
  return captureRelayBundle({
    provider: apps.destination.client.provider,
    serviceAddress: apps.destination.serviceAddress,
    connectionId: apps.channel.id,
    fromBlock: dispatch.blockNumber,
    deadlineMs,
  });
}

/** An account, not the relay, that submits bundles to a destination's ClprService. */
export interface Submitter {
  readonly address: string;
  /**
   * submitBundle(channelId, proof) from this account: its receipt. A revert throws a CALL_EXCEPTION
   * with the mined receipt, named where the call replayed at its block gives the revert's data.
   */
  submit(channelId: string, proof: string): Promise<ethers.TransactionReceipt>;
  /** Its balance, in the JSON-RPC unit gas is charged in. */
  balance(): Promise<bigint>;
  /** Its pendingWithdrawals credit on the ClprService. */
  credit(): Promise<bigint>;
}

/** `identity` on the destination, topped up by the track to one native coin: gas for its submissions, at the local chains' prices. */
export async function submitterOn(destination: ClprEvmFacet, identity: Identity): Promise<Submitter> {
  await topUp(destination, identity, ethers.parseUnits("1", destination.client.nativeDecimals));
  const signer = destination.client.signerFor(identity);
  const service = destination.clprService();
  return {
    address: identity.address,
    submit: (channelId, proof) =>
      submitBundleRaw({ signer, serviceAddress: destination.serviceAddress, connectionId: channelId, proofBytes: proof }),
    balance: () => destination.client.provider.getBalance(identity.address),
    credit: async () => (await service.pendingWithdrawals.staticCall(identity.address)) as bigint,
  };
}

/** What a mined transaction cost its sender in gas, in the JSON-RPC unit. */
export function gasCost(receipt: ethers.TransactionReceipt): bigint {
  return receipt.gasUsed * receipt.gasPrice;
}

export function proofLength(proof: string): number {
  return ethers.getBytes(proof).length;
}

/** Offsets at a quarter, half and three quarters of a proof `length` bytes long. */
export function spreadOffsets(length: number): number[] {
  return [Math.floor(length / 4), Math.floor(length / 2), Math.floor((length * 3) / 4)];
}

/** `proof` with the low bit of byte `offset` flipped. */
export function flipLowBit(proof: string, offset: number): string {
  const bytes = Uint8Array.from(ethers.getBytes(proof));
  bytes[offset] ^= 0x01;
  return ethers.hexlify(bytes);
}

/** `proof` truncated three ways, and padded with trailing bytes. */
export function malformedProofs(proof: string): { label: string; proof: string }[] {
  const bytes = ethers.getBytes(proof);
  return [
    { label: "one byte", proof: ethers.hexlify(bytes.slice(0, 1)) },
    { label: "half", proof: ethers.hexlify(bytes.slice(0, Math.floor(bytes.length / 2))) },
    { label: "len-1", proof: ethers.hexlify(bytes.slice(0, bytes.length - 1)) },
    { label: "trailing garbage", proof: ethers.concat([bytes, "0xdeadbeef"]) },
  ];
}
