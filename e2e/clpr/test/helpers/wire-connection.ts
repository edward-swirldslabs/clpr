/**
 * Opens a fresh channel between two EVM endpoints AT TEST TIME, after the stack and its relays are up:
 * the runtime analogue of what `connect <a> <b>` (clpr/lib/wiring/connect.ts) does for a pair's channels
 * at setup, on the same verifiers setup deployed and through the same proof builders.
 *
 * Every CLPR relay runs with `discoverChannels: true` (shared/scripts/connections/wire-relays.lib.sh), so
 * the relays serving the pair pick the channel up from the chain; nothing is re-rolled.
 *
 * `proofBlock` pins the block a side's config proof is built at, per proven network: a channel opened from
 * an old proof starts with its trust anchor that far back (QbftHeaderModeVerifier.verifyConfig takes any
 * sealed header, whatever its age).
 */

import { ethers } from "ethers";
import { getClprServiceAbi } from "#shared/abis.js";
import { loadArtifact } from "#shared/artifacts.js";
import { deriveConnectorId, uncompressedPubKey64 } from "#shared/clpr-ids.js";
import { createConnector } from "#clpr/evm/create-connector.js";
import { waitForDeploymentWithTimeout, waitTxWithNonceRetry, withNonceRetry } from "#shared/evm-signer.js";
import { siblingDir } from "#shared/paths.js";
import { evmChannelId, createChannel } from "#clpr/evm/create-channel.js";
import { deployedVerifier } from "#clpr/wiring/connect.js";
import { coreKeys, deployerKey, openEvm, requireRecorded, type EvmEndpoint } from "#clpr/wiring/networks.js";
import { definedPair } from "#clpr/wiring/pairs.js";
import { solidityVerifier } from "#clpr/wiring/verifiers.js";
import type { Channel } from "./channels.js";

/** What payForExecution draws on for inbound gas, as setup funds a connector. */
const CONNECTOR_FUND = ethers.parseEther("1");

/**
 * Open the channel `name` between the EVM endpoints `a` and `b`, with a connector on each side, and return
 * it. A fresh random salt gives ids that never collide with setup's channels. `proofBlock[x]` is the block
 * of `x` that the other side's config and manifest proofs of `x` are built at; absent, the latest.
 */
export async function openFreshChannel(a: string, b: string, name: string, proofBlock: Partial<Record<string, number>> = {}): Promise<Channel> {
  const pair = definedPair(a, b);
  const [evmA, evmB] = await Promise.all([openEvm(a), openEvm(b)]);
  // One operator owns the connector on both sides, as at setup.
  const operator = evmA.wallet;
  const pubKey64 = uncompressedPubKey64(deployerKey(a));
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const connectorArtifact = loadArtifact(siblingDir("clpr-smart-contracts", "CLPR_SMART_CONTRACTS_DIR"), "MockClprConnector.sol", "MockClprConnector");

  const open = async (evm: EvmEndpoint, peer: string) => {
    const proofs = await solidityVerifier(evm.id, peer).peerProofs(evm, peer, deployedVerifier(pair, evm.id, peer), proofBlock[peer]);
    if (!proofs.verifier) throw new Error(`[wire-connection] no verifier of ${peer} on ${evm.id}`);
    const service = requireRecorded(coreKeys(evm.id).clprService, `deploy-core ${evm.id}`);
    const clpr = new ethers.Contract(service, getClprServiceAbi(), evm.txSigner);
    const opening = { label: evm.id, clpr, verifier: proofs.verifier, configProof: proofs.configProof, manifestProof: proofs.manifestProof };
    return { evm, service, clpr, opening };
  };
  const sides = await Promise.all([open(evmA, b), open(evmB, a)]);
  const tx = (side: (typeof sides)[number], label: string, send: () => Promise<ethers.ContractTransactionResponse | ethers.TransactionResponse>) =>
    waitTxWithNonceRetry(side.evm.txSigner, `${name} ${label} ${side.evm.id}`, send);
  const connectionId = await evmChannelId(sides[0].opening, sides[1].opening, salt);
  const connectorId = deriveConnectorId({ pubKey64, salt });

  // 1. The channel on both sides, each naming the other's verifier and passing the other's proofs.
  await Promise.all(
    sides.map((s, i) => tx(s, "createChannel", () => createChannel(s.opening, { id: connectionId, salt, peerVerifier: sides[1 - i].opening.verifier }))),
  );

  // 2. A connector of its own on each side, funded for inbound gas.
  for (const s of sides) {
    const factory = new ethers.ContractFactory(connectorArtifact.abi, connectorArtifact.bytecode, s.evm.txSigner);
    const connector = await withNonceRetry(s.evm.txSigner, `${name} deploy connector ${s.evm.id}`, async () => factory.deploy()).then((c) =>
      waitForDeploymentWithTimeout(c),
    );
    const address = await connector.getAddress();
    await tx(s, "createConnector", () =>
      createConnector({
        clpr: s.clpr,
        operator,
        pubKey64,
        salt,
        channelId: connectionId,
        connectorId,
        connectorContract: address,
        admin: s.evm.wallet.address,
        stake: pair.connectorStake,
      }),
    );
    await tx(s, "fund connector", () => s.evm.txSigner.sendTransaction({ to: address, value: CONNECTOR_FUND }));
  }

  return { name, id: connectionId.toLowerCase(), connectorId };
}
