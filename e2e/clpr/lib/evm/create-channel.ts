/**
 * Creating a channel on a Solidity ClprService (ChannelLogic.createChannel): one call on each ledger, under
 * the id both derive from one salt. Each side passes its own verifier and the peer's as `peerVerifier`,
 * and its service checks the id against its own derivation over the peer chain id and service address
 * that its verifier proves. Those are read here the same way, so a mismatch fails before any transaction.
 */

import { ethers } from "ethers";
import { getClprVerifierAbi } from "#shared/abis.js";
import { deriveChannelId } from "#shared/clpr-ids.js";

/** One Solidity ClprService's side of a channel, and the proofs of the peer its createChannel takes. */
export interface EvmChannelSide {
  /** Names the side in errors. */
  label: string;
  /** Its ClprService, connected to the signer that sends createChannel. */
  clpr: ethers.Contract;
  /** The verifier its service checks the peer with. */
  verifier: string;
  /** The peer's config and endpoint-manifest proofs, as `verifier` takes them ("0x" where it takes none). */
  configProof: string;
  manifestProof: string;
}

/** The peer's chain id and service address, as `side`'s verifier proves them from its proofs. */
export async function provenPeer(side: EvmChannelSide): Promise<{ chainId: string; serviceAddress: string }> {
  const verifier = new ethers.Contract(side.verifier, getClprVerifierAbi(), side.clpr.runner);
  const proven = await verifier.verifyConfig.staticCall(side.configProof, ethers.ZeroHash, side.manifestProof);
  return { chainId: String(proven.chainId), serviceAddress: ethers.hexlify(proven.serviceAddress) };
}

/**
 * The channel id `side`'s service accepts for `salt` from a peer whose verifier is `peerVerifier`, which
 * must also be what shared/lib/clpr-ids.ts derives over the same fields.
 */
export async function serviceChannelId(side: EvmChannelSide, peerVerifier: string, salt: string): Promise<string> {
  const [peer, config, service] = await Promise.all([
    provenPeer(side),
    side.clpr.getLedgerConfiguration.staticCall(),
    side.clpr.getAddress(),
  ]);
  const onChain = String(await side.clpr.deriveChannelId.staticCall(peer.chainId, peer.serviceAddress, side.verifier, peerVerifier, salt));
  const ported = deriveChannelId({
    a: { chainId: String(config.chainId), serviceAddress: service, verifier: side.verifier },
    b: { chainId: peer.chainId, serviceAddress: peer.serviceAddress, verifier: peerVerifier },
    salt,
  });
  if (onChain.toLowerCase() !== ported.toLowerCase()) {
    throw new Error(
      `${side.label}: ClprService derives channel id ${onChain}, shared/lib/clpr-ids.ts ${ported}; ` +
        "the port no longer matches ChannelLogic._deriveChannelId",
    );
  }
  return onChain;
}

/**
 * The id of the channel between two Solidity ClprServices for `salt`. Each derives it over the peer its
 * own verifier proves, so it is one id only when each verifier proves the other side's chain id and
 * service address as that side's own configuration holds them.
 */
export async function evmChannelId(a: EvmChannelSide, b: EvmChannelSide, salt: string): Promise<string> {
  const [idA, idB] = await Promise.all([serviceChannelId(a, b.verifier, salt), serviceChannelId(b, a.verifier, salt)]);
  if (idA.toLowerCase() !== idB.toLowerCase()) {
    const [peerOfA, peerOfB] = await Promise.all([provenPeer(a), provenPeer(b)]);
    throw new Error(
      `channel ids differ: ${a.label} derives ${idA} (its verifier proves ${peerOfA.chainId} / ${peerOfA.serviceAddress}), ` +
        `${b.label} derives ${idB} (its verifier proves ${peerOfB.chainId} / ${peerOfB.serviceAddress})`,
    );
  }
  return idA;
}

/** The createChannel arguments for `channel` on `side`, naming the peer's verifier `peerVerifier`. */
export function createChannelArgs(
  side: EvmChannelSide,
  channel: { id: string; salt: string; peerVerifier: string },
): [string, string, string, string, string, string] {
  return [channel.id, channel.salt, side.verifier, channel.peerVerifier, side.configProof, side.manifestProof];
}

/** Send createChannel for `channel` on `side`. */
export function createChannel(
  side: EvmChannelSide,
  channel: { id: string; salt: string; peerVerifier: string },
  overrides: ethers.Overrides = {},
): Promise<ethers.ContractTransactionResponse> {
  return side.clpr.createChannel(...createChannelArgs(side, channel), overrides);
}
