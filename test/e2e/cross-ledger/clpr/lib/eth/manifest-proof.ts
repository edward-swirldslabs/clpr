/**
 * manifest-proof.ts
 *
 * The endpoint-manifest proof of an Ethereum peer that a verifier of Ethereum takes at createChannel: the RLP
 *
 *   [attestedHeader, signatureSlot, syncAggregate, nonSignerProofs, finalizedExecution, finalityBranch,
 *    accountProof, manifestStorageProof, manifestPreimage]
 *
 * The layout is EthMainnetVerifier's config manifest proof (clpr-smart-contracts EthMainnetCodec, CM_IDX_*), and the
 * first seven items are a bundle delivery's (clpr-evm-endpoint EthereumPosBundleConstructor). It is built from the
 * peer's latest light-client finality update, checked to be signed in the config's committee window, and proves
 * slot 14 of the peer's ClprService at the finalized execution block, where `keccak256(manifestPreimage)` sits.
 */

import { ethers } from "ethers";
import type { FinalityUpdate } from "#clpr/eth/beacon-api.js";
import { g2CompressedToEip2537 } from "#clpr/eth/bls-points.js";
import type { EthClprServiceAccess } from "#clpr/eth/clpr-service-access.js";
import { finalizedExecutionHeader } from "#clpr/eth/finality.js";
import { headerItem } from "#clpr/eth/payload.js";
import { type BeaconBlockHeader, periodOfSlot } from "#clpr/eth/beacon.js";
import { nonSignerProofs, signingCommittee } from "#clpr/eth/sync-committee.js";
import { EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT, liveEvmEndpointManifest } from "#clpr/evm/endpoint-manifest.js";
import { rlpUint, withRetry } from "#clpr/qbft-config-proof.js";

/** Waiting for the finalized block to carry the live manifest: finality trails the head by a few epochs. */
const FINALIZED_MANIFEST_TIMEOUT_MS = 4 * 60_000;
const FINALIZED_MANIFEST_POLL_MS = 1_000;

export interface EthManifestProofInput {
  attestedHeader: BeaconBlockHeader;
  signatureSlot: bigint;
  /** `Bitvector[SYNC_COMMITTEE_SIZE]`, LSB first. */
  participationBits: Buffer;
  /** EIP-2537 uncompressed G2, 256 bytes. */
  signature: Buffer;
  /** `key ‖ siblings` of each member of the signing committee whose bit is clear, in index order. */
  nonSignerProofs: Buffer[];
  finalizedHeader: BeaconBlockHeader;
  /** Bottom-up siblings of the execution block hash to `finalizedHeader.bodyRoot` (gindex 2856). */
  executionBranch: Buffer[];
  /** The RLP execution block header whose keccak256 is the committed execution block hash. */
  executionHeader: string;
  finalityBranch: Buffer[];
  /** The `eth_getProof` account proof nodes of the ClprService. */
  accountProof: string[];
  /** The `eth_getProof` storage proof nodes of slot 14. */
  manifestStorageProof: string[];
  /** The protobuf `ClprEndpointManifest` whose keccak256 slot 14 holds. */
  manifestPreimage: string;
}

/**
 * The manifest proof of the Ethereum peer, once its finalized execution block carries the manifest the peer's
 * ClprService holds now. The config anchored in `anchorPeriod` installs that period's committee and the next, so the
 * proof must be signed in one of them: it is checked here, as are the finality and execution branches and the
 * execution header's hash, so a late proof or an inconsistent beacon or execution node fails by name rather than in
 * the verifier. The signature and its participation are left to the verifier. Each read is retried, not the build.
 */
export async function buildEthManifestProof(access: EthClprServiceAccess, anchorPeriod: bigint): Promise<string> {
  const { beacon, provider, service, label } = access;
  const { update, executionHeader, blockTag, commitment } = await finalizedManifest(access);
  const preset = await withRetry(`${label} beacon preset`, () => beacon.preset());
  const signaturePeriod = periodOfSlot(update.signatureSlot, preset);
  if (signaturePeriod !== anchorPeriod && signaturePeriod !== anchorPeriod + 1n) {
    throw new Error(
      `${label}: the manifest proof is signed at slot ${update.signatureSlot}, in period ${signaturePeriod}, outside the ` +
        `config's committee window (periods ${anchorPeriod} and ${anchorPeriod + 1n})`,
    );
  }
  const signer = await withRetry(`${label} signing committee`, () => signingCommittee(beacon, update, preset));
  const proof = await withRetry(
    `${label} eth_getProof`,
    () =>
      provider.send("eth_getProof", [service, [EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT], blockTag]) as Promise<{
        accountProof: string[];
        storageProof: { proof: string[] }[];
      }>,
  );
  const manifestPreimage = await withRetry(`${label} getEndpointManifest`, () =>
    liveEvmEndpointManifest({ peerProvider: provider, peerService: service, blockTag, commitment }),
  );
  const manifestProof = encodeEthManifestProof({
    attestedHeader: update.attestedHeader,
    signatureSlot: update.signatureSlot,
    participationBits: update.participationBits,
    signature: g2CompressedToEip2537(update.signature),
    nonSignerProofs: nonSignerProofs(signer, update.participationBits),
    finalizedHeader: update.finalizedHeader,
    executionBranch: update.executionBranch,
    executionHeader,
    finalityBranch: update.finalityBranch,
    accountProof: proof.accountProof,
    manifestStorageProof: proof.storageProof[0].proof,
    manifestPreimage,
  });
  console.log(
    `${label} manifest proof: commitment ${commitment} at finalized execution block ${BigInt(blockTag)}, signed at slot ` +
      `${update.signatureSlot} in period ${signaturePeriod} (config anchor period ${anchorPeriod}), ` +
      `${ethers.dataLength(manifestProof)} bytes`,
  );
  return manifestProof;
}

/**
 * Wait until the peer's finalized execution block carries the manifest its ClprService holds now. Build the config
 * proof after this wait, so the manifest proof built right after it is signed in the config's committee window.
 */
export async function waitForFinalizedManifest(access: EthClprServiceAccess): Promise<void> {
  const { blockTag, commitment } = await finalizedManifest(access);
  console.log(`${access.label} finalized execution block ${BigInt(blockTag)} carries manifest commitment ${commitment}`);
}

/**
 * The peer's latest finality update once it names an execution block whose slot 14 holds the commitment the
 * ClprService holds at the head, with that block's raw header, number and commitment. A failed read (a chain not
 * yet finalizing Gloas blocks, the beacon API's port-forward reconnecting) counts as "not yet", as in
 * `waitForAnchorPeriod`, and each status is logged once.
 */
export async function finalizedManifest(access: EthClprServiceAccess): Promise<{
  update: FinalityUpdate;
  executionHeader: string;
  blockTag: string;
  commitment: string;
}> {
  const { beacon, provider, service, label } = access;
  const deadline = Date.now() + FINALIZED_MANIFEST_TIMEOUT_MS;
  let logged: string | undefined;
  for (;;) {
    let status: string;
    try {
      const update = await beacon.finalityUpdate();
      const executionHeader = await finalizedExecutionHeader(provider, update);
      const blockTag = ethers.toQuantity((ethers.decodeRlp(executionHeader) as string[])[8]);
      const [commitment, live] = await Promise.all([
        provider.getStorage(service, EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT, blockTag),
        provider.getStorage(service, EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT, "latest"),
      ]);
      if (commitment !== ethers.ZeroHash && commitment === live) {
        return { update, executionHeader, blockTag, commitment };
      }
      status = `finalized execution block ${BigInt(blockTag)} holds manifest commitment ${commitment}, the head ${live}`;
    } catch (err) {
      status = `the finalized manifest could not be read (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`;
    }
    if (Date.now() > deadline) {
      throw new Error(`${label}: after ${FINALIZED_MANIFEST_TIMEOUT_MS / 60_000} min, ${status}`);
    }
    if (status !== logged) {
      console.log(`${label} ${status}; waiting for finality`);
      logged = status;
    }
    await new Promise((r) => setTimeout(r, FINALIZED_MANIFEST_POLL_MS));
  }
}

/** The 9-item RLP manifest proof, as hex. */
export function encodeEthManifestProof(p: EthManifestProofInput): string {
  return ethers.encodeRlp([
    headerItem(p.attestedHeader),
    rlpUint(p.signatureSlot),
    [ethers.hexlify(p.participationBits), ethers.hexlify(p.signature)],
    p.nonSignerProofs.map((b) => ethers.hexlify(b)),
    [headerItem(p.finalizedHeader), p.executionBranch.map((b) => ethers.hexlify(b)), p.executionHeader],
    p.finalityBranch.map((b) => ethers.hexlify(b)),
    p.accountProof,
    [[EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT, p.manifestStorageProof]],
    p.manifestPreimage,
  ]);
}
