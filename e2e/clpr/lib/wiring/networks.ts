/**
 * What the wiring primitives need to know about a CLPR endpoint beyond its catalog entry: how to
 * reach and sign on it, the configuration init gives its CLPR service, and the state-store keys its
 * core is recorded under.
 *
 * The keys are the names the tests and later stages read. A network with no entry in CORE_KEYS gets
 * names derived from its id, so a new network needs no entry here.
 */

import { ethers } from "ethers";
import { getNetworkDef, jsonRpcOf } from "#catalog/networks.js";
import { createJsonRpcProvider } from "#shared/chains.js";
import { makeEvmSigner } from "#shared/evm-signer.js";
import { BESU_ECONOMIC_CONFIG, BESU_THROTTLES } from "#clpr/besu-hiero-config.js";
import { DEFAULT_PEER_THROTTLES } from "#clpr/qbft-config-proof.js";

/** Where a network's CLPR service runs: a Solidity contract on its EVM, or Hiero's native service. */
export type Family = "evm" | "hiero";

const FAMILIES: Record<string, Family> = { solidity: "evm", "native/hcn": "hiero" };

export function familyOf(id: string): Family {
  const service = getNetworkDef(id).facts["clpr-service"];
  const family = service ? FAMILIES[service] : undefined;
  if (!family) throw new Error(`${id}: nothing wires a CLPR service of kind ${service ?? "(undeclared)"}`);
  return family;
}

/**
 * The VMs on which deploy-core deploys a Solidity CLPR core with the deploy CLI's defaults. A Solidity
 * endpoint on another VM would be wired by setup scripts of its own.
 */
const CORE_VMS: readonly string[] = ["evm/besu", "evm/geth"];

/** Whether the wiring primitives handle `id`'s CLPR core: a native one (Hiero's), or a Solidity core on a VM above. */
export function onPrimitives(id: string): boolean {
  const { facts } = getNetworkDef(id);
  if (facts["clpr-service"] === "native/hcn") return true;
  return facts["clpr-service"] === "solidity" && CORE_VMS.includes(facts.vm ?? "");
}

/** How a relay submits to an EVM network from inside the cluster. */
export interface RelayNetwork {
  /** The chart's JSON-RPC Service, `<release>-rpc`. */
  rpcUrl: string;
  chainId: number;
  /** The relay chart's name for the network's proof. */
  proofType: "QBFT" | "QBFTContractMode" | "EthereumPOS";
}

const RELAY_PROOF_TYPES: Partial<Record<string, RelayNetwork["proofType"]>> = { qbft: "QBFT", ethereum: "EthereumPOS" };

/** Where a QBFT network keeps its validator set: its headers, or a validator contract (its create args' validatorSelection). */
export function qbftValidatorSelection(id: string): "header" | "contract" {
  return getNetworkDef(id).create.args.validatorSelection === "contract" ? "contract" : "header";
}

export function relayNetwork(id: string): RelayNetwork {
  const def = getNetworkDef(id);
  const proof = RELAY_PROOF_TYPES[def.facts.proof ?? ""];
  // A contract-mode network proves its set from the validator contract, which the relay reads as QBFTContractMode.
  const proofType = proof === "QBFT" && qbftValidatorSelection(id) === "contract" ? "QBFTContractMode" : proof;
  const { releaseName, chainId } = def.create.args;
  if (!proofType) throw new Error(`${id}: no relay submits to a ${def.facts.proof ?? "(undeclared)"} network`);
  if (typeof releaseName !== "string" || typeof chainId !== "number") {
    throw new Error(`${id}: its create args give no releaseName and chainId for a relay`);
  }
  return { rpcUrl: `http://${releaseName}-rpc:8545`, chainId, proofType };
}

/** How a relay reads a peer's bundles: the state key holding the peer's CAIP-2 chain ID, and the relay chart's name for its proof. */
export interface RelayPeer {
  chainIdKey: string;
  proofType: RelayNetwork["proofType"] | "Hiero";
}

/** A peer the relay doesn't map to its proof type is read as QBFT, so every peer's is set. */
export function relayPeer(id: string): RelayPeer {
  if (familyOf(id) === "hiero") return { chainIdKey: "HIERO_CAIP_CHAIN_ID", proofType: "Hiero" };
  return { chainIdKey: coreKeys(id).caipChainId, proofType: relayNetwork(id).proofType };
}

export function rpcUrl(id: string): string {
  const { rpc } = jsonRpcOf(getNetworkDef(id));
  return process.env[rpc.urlEnv] ?? rpc.default;
}

/** The key that deploys and owns the network's CLPR contracts. */
export function deployerKey(id: string): string {
  const def = getNetworkDef(id);
  const { signerKeyEnv } = jsonRpcOf(def);
  const key = process.env[signerKeyEnv] ?? (def.signerKeyFallbackEnv ? process.env[def.signerKeyFallbackEnv] : undefined);
  if (!key) {
    throw new Error(`${id}: ${[signerKeyEnv, def.signerKeyFallbackEnv].filter(Boolean).join(" / ")} is not set`);
  }
  return key;
}

/** The state-store keys an EVM network's core is recorded under. */
export interface CoreKeys {
  clprService: string;
  caipChainId: string;
  adminLogic?: string;
  /** Records the RPC URL the core was deployed through. */
  rpcUrl?: string;
}

const CORE_KEYS: Record<string, CoreKeys> = {
  besu1: { clprService: "CLPR_SERVICE_ADDRESS", caipChainId: "BESU_CAIP_CHAIN_ID", adminLogic: "ADMIN_LOGIC_ADDRESS" },
  besu2: { clprService: "CLPR_SERVICE_BESU2_ADDRESS", caipChainId: "BESU2_CAIP_CHAIN_ID", rpcUrl: "BESU2_RPC_URL" },
};

export function coreKeys(id: string): CoreKeys {
  const name = id.toUpperCase();
  return CORE_KEYS[id] ?? { clprService: `CLPR_SERVICE_${name}_ADDRESS`, caipChainId: `${name}_CAIP_CHAIN_ID` };
}

/** An Ethereum network's beacon REST API, which its create script records as <ID>_BEACON_URL. */
export function beaconUrl(id: string): string {
  return requireRecorded(`${id.toUpperCase()}_BEACON_URL`, `the networks stage for ${id}`);
}

/** What init gives an EVM network's ClprService: its throttles and its economic configuration. */
export interface EvmInitConfig {
  throttles: typeof DEFAULT_PEER_THROTTLES;
  economics: Record<string, bigint | number>;
}

const EVM_INIT_DEFAULT: EvmInitConfig = {
  throttles: DEFAULT_PEER_THROTTLES,
  economics: {
    // Non-zero keeps connectors paying for inbound execution; ClprService treats 0 as free execution.
    messageExecutionCost: ethers.parseEther("0.001"),
    endpointMarginPercent: 10n,
    minLockedStake: ethers.parseEther("0.1"),
    minEndpointBond: 0n,
    basePenalty: ethers.parseEther("0.01"),
    penaltyMultiplier: 2n,
    slashBanThreshold: 5,
    connectorQueueQuotaPct: 50,
    connectorInboundGasStipend: 500_000n,
    maxChannels: 0,
    maxConnectors: 0,
    connectorPaymentGasLimit: 200_000n,
  },
};

const EVM_INIT: Record<string, EvmInitConfig> = {
  // besu1 hosts the besu1↔hiero1 connector, whose stake is below the default minimum locked stake.
  besu1: { throttles: BESU_THROTTLES, economics: BESU_ECONOMIC_CONFIG },
};

export function evmInitConfig(id: string): EvmInitConfig {
  return EVM_INIT[id] ?? EVM_INIT_DEFAULT;
}

/** An EVM endpoint, connected: `wallet` signs messages, `txSigner` sends every transaction. */
export interface EvmEndpoint {
  id: string;
  rpcUrl: string;
  provider: ethers.JsonRpcProvider;
  wallet: ethers.Wallet;
  txSigner: ethers.NonceManager;
  /** The CAIP-2 id of its EVM chain. */
  caip: string;
}

export async function openEvm(id: string): Promise<EvmEndpoint> {
  const url = rpcUrl(id);
  const provider = createJsonRpcProvider(url);
  const { wallet, txSigner } = makeEvmSigner(deployerKey(id), provider);
  const caip = `eip155:${Number((await provider.getNetwork()).chainId)}`;
  return { id, rpcUrl: url, provider, wallet, txSigner, caip };
}

/** A recorded value the stage needs, with the stage that records it in the error. */
export function requireRecorded(key: string, recordedBy: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`${key} is not set — run ${recordedBy} first`);
  return value;
}
