/**
 * The verifier each side of a connection runs, and how to wire it.
 *
 * The side `on` checks its peer's proofs with the verifier of the edge peer→on, which the catalog
 * derives from the peer's `proof` and `on`'s CLPR service (shared/lib/catalog/edges.ts, over
 * IMPLEMENTATIONS). A verifier hosted in a Solidity ClprService is deployed in stage 3; one built
 * into Hiero's CLPR service is a system contract. Either way, `connect` asks it for the config proof
 * the side's channel opens with: createChannel on a Solidity ClprService, create-channel on Hiero.
 */

import { ethers } from "ethers";
import { getNetworkDef } from "#catalog/networks.js";
import type { ValueOf } from "#catalog/capabilities.js";
import { getHieroVerifierAbi } from "#shared/abis.js";
import { loadArtifact } from "#shared/artifacts.js";
import { buildBesuQbftConfigProofHex } from "#shared/build-config-proof.js";
import { deriveEdge, isUnsupported } from "#shared/catalog/edges.js";
import { nodeFacts } from "#shared/catalog/facts.js";
import { waitForDeploymentWithTimeout, withNonceRetry } from "#shared/evm-signer.js";
import { fetchFramedHieroProofs } from "#shared/hiero-proofs.js";
import { hieroProofSigningKey } from "#shared/hiero-v2-proof.js";
import { siblingDir } from "#shared/paths.js";
import { throttlesJson } from "#clpr/besu-hiero-config.js";
import { deployClprContracts, deployHieroVerifierStack } from "#clpr/deploy-clpr-core.js";
import { BeaconApi } from "#clpr/eth/beacon-api.js";
import { buildEthConfigProof, buildHieroEthConfigProof, waitForAnchorPeriod } from "#clpr/eth/config-proof.js";
import type { EthClprServiceAccess } from "#clpr/eth/clpr-service-access.js";
import { buildEthManifestProof, waitForFinalizedManifest } from "#clpr/eth/manifest-proof.js";
import { syncCommitteeDepth } from "#clpr/eth/beacon.js";
import {
  buildQbftConfigProof,
  buildQbftContractConfigProof,
  buildQbftManifestConfigProof,
  steadyContractBlock,
  withContractModeValidatorSource,
} from "#clpr/qbft-config-proof.js";
import { VALIDATOR_ARRAY } from "#shared/qbft-validator-contract.js";
import {
  beaconUrl,
  coreKeys,
  deployerKey,
  evmInitConfig,
  openEvm,
  qbftValidatorSelection,
  requireRecorded,
  type EvmEndpoint,
} from "./networks.js";
import type { RelaySide } from "./pairs.js";

export type Verifier = ValueOf<"verifier">;

/** The verifier `on` runs to check `peer`'s proofs. */
export function verifierOn(on: string, peer: string): Verifier {
  const edge = deriveEdge(nodeFacts(getNetworkDef(peer)), nodeFacts(getNetworkDef(on)));
  if (isUnsupported(edge)) throw new Error(`${peer}→${on}: ${edge.unsupported}`);
  return edge.verifier;
}

/**
 * What createChannel on an EVM side takes of its peer: the config and endpoint-manifest proofs,
 * and the verifier that checks them, for channels without one of their own.
 */
export interface PeerProofs {
  configProof: string;
  manifestProof: string;
  verifier?: string;
  /** A Hiero peer's: the hash of the hinTS key that signed the exact config proof, which the channel's stored anchors carry. */
  expectedHieroAnchor?: string;
}

/** A verifier hosted in an EVM's Solidity ClprService. `deployed` is what `deploy` returned. */
export interface SolidityVerifierWiring {
  /** Stage 3: deploy on `on` what checks `peer`'s proofs. Returns the addresses, by the deploy's names. */
  deploy(on: EvmEndpoint, clprService: string, peer: string): Promise<Record<string, string>>;
  /**
   * Stage 5, once per connect: the proofs of `peer` that `on`'s createChannel takes. `block` pins the
   * peer block they prove, where the verifier proves a block (QBFT); absent, the latest.
   */
  peerProofs(on: EvmEndpoint, peer: string, deployed: Record<string, string>, block?: number): Promise<PeerProofs>;
}

/** What create-channel on Hiero takes of an EVM peer. */
export interface HieroPeerProofs {
  /** The peer's config proof, as the system contract reads it. */
  configProof: string;
  /** The peer's endpoint-manifest proof, which create-channel stores as the peer's manifest; absent unless asked. */
  manifestProof?: string;
}

/** A verifier built into Hiero's CLPR service, as a system contract. */
export interface HieroVerifierWiring {
  /** The system contract create-channel names. */
  systemContract: string;
  /**
   * Stage 5, once per channel: the EVM peer's proofs, with its manifest proof when `withManifest` (a yahcli that
   * knows endpoint manifests). One call builds both, so a verifier whose manifest proof must fall in its config's
   * window can order and check them. `relay` serves the peer.
   */
  peerProofs(
    peer: EvmEndpoint,
    args: { clprService: string; chainId: string; relay: RelaySide; withManifest: boolean },
  ): Promise<HieroPeerProofs>;
}

const smartContractsDir = (): string => siblingDir("clpr-smart-contracts", "CLPR_SMART_CONTRACTS_DIR");
const ethVerifierArtifact = () => loadArtifact(smartContractsDir(), "EthE2EVerifier.sol", "EthE2EVerifier");

export const SOLIDITY_VERIFIERS: Partial<Record<Verifier, SolidityVerifierWiring>> = {
  // The v2 HieroVerifier (hinTS signatures), over a HintsVerifier. It takes no trust input at deployment:
  // each channel's anchor and the peer's manifest are what the peer's own config and manifest proofs prove.
  "hiero@solidity": {
    async deploy(on, clprService) {
      return deployHieroVerifierStack({
        repoRoot: smartContractsDir(),
        rpcUrl: on.rpcUrl,
        privateKey: deployerKey(on.id),
        owner: on.wallet.address,
        caip: on.caip,
        label: `${on.id}-hiero-verifier`,
        clprService,
      });
    },

    async peerProofs(on, peer, deployed) {
      const verifier = deployed.HIERO_VERIFIER;
      const network = getNetworkDef(peer).hapi?.yahcliNetwork;
      if (!network) throw new Error(`${peer}: proofs are fetched over HAPI, and the catalog names no hapi`);
      const { configProof, manifestProof } = fetchFramedHieroProofs({ network }, `proofs-${peer}-for-${on.id}`);
      // The verifier must accept them before createChannel uses them.
      await new ethers.Contract(verifier, getHieroVerifierAbi(), on.wallet).verifyConfig(configProof, ethers.ZeroHash, manifestProof);
      console.log(`${on.id} HieroVerifier: ${verifier} (${peer}'s real config and manifest proofs)`);
      return {
        verifier,
        configProof,
        manifestProof,
        expectedHieroAnchor: ethers.keccak256(hieroProofSigningKey(ethers.getBytes(configProof))),
      };
    },
  },

  // The production QBFT verifiers, checking the peer's validator seals against its set: the one its headers
  // list (QbftHeaderModeVerifier), or, on a peer that keeps it in a validator contract, the one that
  // contract's storage proves (QbftContractModeVerifier). The peer manifest it returns is the one proven,
  // which lists the peer's admitted relays.
  "qbft@solidity": {
    async deploy(on, _clprService, peer) {
      const name = qbftValidatorSelection(peer) === "contract" ? "QbftContractModeVerifier" : "QbftHeaderModeVerifier";
      const artifact = loadArtifact(smartContractsDir(), `${name}.sol`, name);
      const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, on.txSigner);
      const deployed = await withNonceRetry(on.txSigner, `deploy ${name} ${on.id}`, async () => factory.deploy());
      await waitForDeploymentWithTimeout(deployed);
      const address = await deployed.getAddress();
      console.log(`${on.id} ${name}: ${address}`);
      return { QBFT_VERIFIER: address };
    },

    async peerProofs(on, peer, deployed, block) {
      // Proofs of the peer's state: its header and ClprService (config), and its live slot-14
      // endpoint-manifest commitment (manifest). The verifier checks both.
      const peerEvm = await openEvm(peer);
      const peerService = requireRecorded(coreKeys(peer).clprService, `deploy-core ${peer}`);
      console.log(`${on.id} proves ${peer} (${peerEvm.caip})`);
      if (qbftValidatorSelection(peer) === "contract") {
        // Both at one block that is not a change block, so the set its state proves sealed it.
        const at = await steadyContractBlock(peerEvm.provider, VALIDATOR_ARRAY, block);
        const [configProof, manifestProof] = await Promise.all([
          buildQbftContractConfigProof({ peerProvider: peerEvm.provider, peerService, peerChainId: peerEvm.caip, array: VALIDATOR_ARRAY, block: at }),
          buildQbftManifestConfigProof({ peerProvider: peerEvm.provider, peerService, block: at }),
        ]);
        return { configProof, manifestProof, verifier: deployed.QBFT_VERIFIER };
      }
      const [configProof, manifestProof] = await Promise.all([
        buildQbftConfigProof({ peerProvider: peerEvm.provider, peerService, peerChainId: peerEvm.caip, block }),
        buildQbftManifestConfigProof({ peerProvider: peerEvm.provider, peerService, block }),
      ]);
      return { configProof, manifestProof, verifier: deployed.QBFT_VERIFIER };
    },
  },

  // EthMainnetVerifier, checking the peer's sync-committee finality proofs. It is deployed as the
  // EthE2EVerifier, which takes the beacon preset at deployment: a local devnet runs the minimal one
  // (EthMainnetVerifier hardcodes mainnet's), so the preset is read from the peer's beacon node. The peer
  // manifest it returns is the one proven, which lists the peer's admitted relays.
  "ethereum@solidity": {
    async deploy(on, _clprService, peer) {
      const preset = await new BeaconApi(beaconUrl(peer)).preset();
      const depth = syncCommitteeDepth(preset);
      console.log(
        `${peer} preset: ${preset.slotsPerEpoch} slots/epoch, ${preset.epochsPerSyncCommitteePeriod} epochs/period, ` +
          `${preset.syncCommitteeSize}-member sync committee (depth ${depth})`,
      );
      const artifact = ethVerifierArtifact();
      const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, on.txSigner);
      const deployed = await withNonceRetry(on.txSigner, `deploy EthE2EVerifier ${on.id}`, async () =>
        factory.deploy(preset.slotsPerEpoch, preset.epochsPerSyncCommitteePeriod, depth),
      );
      await waitForDeploymentWithTimeout(deployed);
      const address = await deployed.getAddress();
      console.log(`${on.id} EthE2EVerifier: ${address}`);
      return { ETH_VERIFIER: address };
    },

    async peerProofs(on, peer, deployed) {
      // The peer's committee window at its finalized checkpoint, and its manifest proven at a finalized block
      // signed in that window. As for Hiero's Ethereum verifier, the config is taken once the anchor period is
      // reached and the finalized block carries the head's manifest, so the manifest proof built right after it
      // falls in the config's window.
      const peerEvm = await openEvm(peer);
      const access = ethClprServiceAccess(peerEvm, requireRecorded(coreKeys(peer).clprService, `deploy-core ${peer}`));
      await waitForAnchorPeriod(access.beacon, access.label);
      await waitForFinalizedManifest(access);
      const config = await buildEthConfigProof(access);
      console.log(`${on.id} proves ${peer}: period ${config.period} (header slot ${config.slot}), ${(config.proof.length - 2) / 2} bytes`);
      const manifestProof = await buildEthManifestProof(access, config.period);
      // The verifier must accept them before createChannel uses them.
      await new ethers.Contract(deployed.ETH_VERIFIER, ethVerifierArtifact().abi, on.wallet).verifyConfig.staticCall(
        config.proof,
        ethers.ZeroHash,
        manifestProof,
      );
      return { configProof: config.proof, manifestProof, verifier: deployed.ETH_VERIFIER };
    },
  },
};

export const HIERO_VERIFIERS: Partial<Record<Verifier, HieroVerifierWiring>> = {
  // Hiero's Ethereum sync-committee verifier system contract (0x171). Its config proof is the peer's committee
  // window at its finalized checkpoint, as the protobuf EthereumPosLedgerConfigurationPayload: the committees of
  // the anchor's period P and of P+1. Its manifest proof (hiero-consensus-node) is a light-client proof of the
  // live manifest's commitment in the peer's ClprService, which lists the relays that serve the peer, and Hiero takes
  // it only when signed in P or P+1. So the config waits for the anchor period, then for the finalized block to carry
  // that manifest, and the manifest proof built right after it is checked against the config's window.
  "ethereum@hcn": {
    systemContract: "0.0.369",
    async peerProofs(peer, { clprService, withManifest }) {
      const clprServiceAccess = ethClprServiceAccess(peer, clprService);
      await waitForAnchorPeriod(clprServiceAccess.beacon, clprServiceAccess.label);
      if (withManifest) await waitForFinalizedManifest(clprServiceAccess);
      const config = await buildHieroEthConfigProof(clprServiceAccess);
      console.log(`Hiero's config of ${peer.id}: period ${config.period} (header slot ${config.slot}), ${(config.proof.length - 2) / 2} bytes`);
      if (!withManifest) {
        return { configProof: config.proof };
      }
      const manifestProof = await buildEthManifestProof(clprServiceAccess, config.period);
      return {
        configProof: config.proof,
        manifestProof: manifestProof };
    },
  },
  // Hiero's BesuQBFT verifier system contract (0x16f).
  "qbft@hcn": {
    systemContract: "0.0.367",
    async peerProofs(peer, { clprService, chainId, withManifest }) {
      // A ClprQbftLedgerConfigurationPayload, built by the Hiero repo's tool from the peer's headers and
      // an eth_getProof. The peer's endpoints come from its manifest proof, not from this payload.
      const build = (blockTag?: string) =>
        buildBesuQbftConfigProofHex({
          besuRpcUrl: peer.rpcUrl,
          service: clprService,
          chainId,
          protocolVersion: 1,
          throttles: throttlesJson(evmInitConfig(peer.id).throttles),
          blockTag,
        });
      let configProof: string;
      if (qbftValidatorSelection(peer.id) !== "contract") {
        configProof = build();
      } else {
        // Contract mode: the set comes from the validator contract (field 6), proven at a block it sealed.
        const at = await steadyContractBlock(peer.provider, VALIDATOR_ARRAY);
        configProof = await withContractModeValidatorSource(build(ethers.toQuantity(at)), peer.provider, VALIDATOR_ARRAY, at);
      }
      if (!withManifest) return { configProof };
      let manifestProof = await buildQbftManifestConfigProof({ peerProvider: peer.provider, peerService: clprService });
      return { configProof, manifestProof: manifestProof };
    },
  },
};

/** The access to `peer`'s ClprService `clprService` that the Ethereum verifiers' wiring reads its proofs through. */
function ethClprServiceAccess(peer: EvmEndpoint, clprService: string): EthClprServiceAccess {
  return { beacon: new BeaconApi(beaconUrl(peer.id), 60_000), provider: peer.provider, service: clprService, label: peer.id };
}

export function solidityVerifier(on: string, peer: string): SolidityVerifierWiring {
  const verifier = verifierOn(on, peer);
  const wiring = SOLIDITY_VERIFIERS[verifier];
  if (!wiring) throw new Error(`${on} for ${peer}: nothing wires the Solidity verifier ${verifier}`);
  return wiring;
}

export function hieroVerifier(on: string, peer: string): HieroVerifierWiring {
  const verifier = verifierOn(on, peer);
  const wiring = HIERO_VERIFIERS[verifier];
  if (!wiring) throw new Error(`${on} for ${peer}: nothing wires the Hiero verifier ${verifier}`);
  return wiring;
}
