/**
 * The network catalog — the single source of truth for every network the repo
 * knows how to stand up. Both stage 1 (create the selected networks) and the
 * tests (resolve a provider/signer by id) read this. Each entry also declares
 * the network's capability facts (catalog/capabilities.ts), what it can host,
 * and what it costs to bring up.
 *
 * Note: static config only (how to create it, how to reach it, what it is).
 * Deployed values (ClprService address, CAIP chain id) are runtime output and
 * live in the generated state store (shared/lib/state.ts), never here.
 *
 * shared/lib/scenarios/networks.ts re-exports this module, so existing imports keep working.
 */

import type { Axis, ValueOf } from "./capabilities.js";
import type { Component } from "./topologies.js";

export type NetworkType = "besu" | "eth" | "hiero";

/** How stage 1 stands up a network: which create-network script + its args. */
export interface NetworkCreateSpec {
  /** Basename of the script under shared/scripts/networks/, e.g. create-network-besu-single-node.sh. */
  script: string;
  /** Parameters passed to the create script (release name, chain id, ports, …). */
  args: Record<string, string | number>;
}

/** A single-valued fact: its value, or null when the network has none (declared, absent). */
type One<A extends Axis> = ValueOf<A> | null;
/** A multi-valued fact: [] when the network has none (declared, absent). */
type Many<A extends Axis> = readonly ValueOf<A>[];

/**
 * A network's node capability facts. Leave an axis out only when it isn't known: an undeclared
 * axis is UNKNOWN, which makes the network a non-gating probe for cases that require it, not a
 * mismatch. `interface` and `env` are derived (shared/lib/catalog/facts.ts), never declared here.
 */
export interface NetworkFacts {
  vm?: One<"vm">;
  proof?: One<"proof">;
  /** How a test can rotate the set that signs the network's proofs; null where it can't. */
  signers?: One<"signers">;
  "clpr-service"?: One<"clpr-service">;
  fee?: One<"fee">;
  token?: Many<"token">;
  role?: Many<"role">;
}

export interface NetworkCost {
  /**
   * Minutes the network's stage-1 task takes in CI: its create script, not the image prep it waits
   * on. The median of recent green runs unless the entry says otherwise.
   */
  setupMinutes: number;
}

/**
 * Who pays for the account creations the HAPI client makes: an account named by env vars, with an
 * ECDSA key, or the network's genesis treasury (`<shard>.<realm>.2`), whose Ed25519 key a node
 * repo ships in its bootstrap data.
 */
export type HapiPayer =
  | { accountIdEnv: string; keyEnv: string }
  | { genesisKeyRepoEnv: string };

/** How the harness reaches a network's native API (HAPI, over gRPC). */
export interface HapiConnection {
  /** A node's plaintext gRPC endpoint: the env var holding it (`host:port`, or a bare port on 127.0.0.1), and the local default. */
  endpoint: { env: string; default: string };
  /** That node's account id. Its shard and realm are the network's. */
  nodeAccountId: string;
  /** The network's name in shared/fixtures/yahcli-config.yml. */
  yahcliNetwork: string;
  payer: HapiPayer;
}

export interface NetworkDef {
  /** Stable id referenced by scenarios and by getProvider()/getSigner(). */
  id: string;
  type: NetworkType;
  create: NetworkCreateSpec;
  /** Static JSON-RPC config: which .env var holds the URL, and the local default. Absent on a network with no JSON-RPC. */
  rpc?: { urlEnv: string; default: string };
  /** .env var holding the deployer/signer key for this network. Absent on a network with no EVM key. */
  signerKeyEnv?: string;
  /** Fallback signer-key env var (e.g. the global deployer). */
  signerKeyFallbackEnv?: string;
  /** Wrap the provider in the transient-failure retrying provider (Hiero mirror). */
  retrying?: boolean;
  /** Native API config, on a network whose interfaces include `hapi`. */
  hapi?: HapiConnection;
  /** Beacon Node API config, on a network whose interfaces include `beacon`: which env var holds its URL, and the local default. */
  beacon?: { urlEnv: string; default: string };
  facts: NetworkFacts;
  /**
   * The longest a message sent on this network can take to reach its peer: its finality, and anything
   * else its proof waits for. Tests waiting for a delivery from it wait this long (deliveryWaitMs,
   * clpr/test/helpers/app-harness.ts). Absent: the usual wait, EVENT_WAIT_TIMEOUT_MS.
   */
  deliveryLatencyMs?: number;
  /**
   * On a network whose `signers` fact is `rotatable/*`: the longest one change of its signing set takes to
   * land. Its rotation handle and the rotation cases wait this long per change (rotationWaitMs,
   * clpr/test/helpers/app-harness.ts). Absent: the usual wait, EVENT_WAIT_TIMEOUT_MS.
   */
  rotationLatencyMs?: number;
  /**
   * On a QBFT network: the relay's hop cap for it (`qbft.maxHopsPerBundle`, or `qbftContractMode.maxHopsPerBundle`
   * on a contract-mode network), the most validator-set changes one bundle of its headers
   * walks before the bundle's own header. Absent: the relay's default, 25 in header mode and 5 in contract mode.
   */
  relayHopCap?: number;
  /** Components the network can host: the deploy and init scripts install them on it. */
  supports?: readonly Component[];
  cost: NetworkCost;
}

export const NETWORKS: Record<string, NetworkDef> = {
  besu1: {
    id: "besu1",
    type: "besu",
    create: {
      script: "create-network-besu-single-node.sh",
      args: { releaseName: "besu", chainId: 31337, hostPort: 8545 },
    },
    rpc: { urlEnv: "BESU_RPC_URL", default: "http://localhost:8545" },
    signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
    facts: {
      vm: "evm/besu",
      proof: "qbft",
      signers: null,
      "clpr-service": "solidity",
      fee: "native",
      token: ["erc20"],
      role: ["clpr/endpoint"],
    },
    cost: { setupMinutes: 0.4 },
  },
  besu2: {
    id: "besu2",
    type: "besu",
    create: {
      script: "create-network-besu-single-node.sh",
      args: { releaseName: "besu2", chainId: 31338, hostPort: 8546 },
    },
    rpc: { urlEnv: "BESU2_RPC_URL", default: "http://localhost:8546" },
    signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
    facts: {
      vm: "evm/besu",
      proof: "qbft",
      signers: null,
      "clpr-service": "solidity",
      fee: "native",
      token: ["erc20"],
      role: ["clpr/endpoint"],
    },
    cost: { setupMinutes: 0.4 },
  },
  hiero1: {
    id: "hiero1",
    type: "hiero",
    create: {
      script: "create-network-hiero-single-node.sh",
      args: { deployment: "clpr-e2e" },
    },
    rpc: { urlEnv: "HIERO_RPC_URL", default: "http://localhost:37546" },
    signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
    retrying: true,
    hapi: {
      endpoint: { env: "HIERO_HAPI_PORT", default: "127.0.0.1:50211" },
      nodeAccountId: "0.0.3",
      yahcliNetwork: "localhost",
      // A user account (above 0.0.1000), never a system one, so what it pays for is paid as a user would.
      payer: { accountIdEnv: "HIERO_DEPLOYER_ACCOUNT_ID", keyEnv: "DEPLOYER_PRIVATE_KEY" },
    },
    facts: {
      vm: "evm/hiero",
      proof: "hiero",
      signers: null,
      "clpr-service": "native/hcn",
      fee: "native",
      token: ["erc20", "hts"],
      role: ["clpr/endpoint"],
    },
    cost: { setupMinutes: 5.2 },
  },
  // Four QBFT validators, one pod each, so a test can rotate the set.
  besu3: {
    id: "besu3",
    type: "besu",
    create: {
      script: "create-network-besu-single-node.sh",
      args: { releaseName: "besu3", chainId: 31341, hostPort: 8551, validators: 4 },
    },
    rpc: { urlEnv: "BESU3_RPC_URL", default: "http://localhost:8551" },
    signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
    facts: {
      vm: "evm/besu",
      proof: "qbft",
      signers: "rotatable/qbft-vote",
      "clpr-service": "solidity",
      fee: "native",
      token: ["erc20"],
      role: ["clpr/endpoint"],
    },
    // A vote passes once more than half the validators have proposed a block carrying it: a few one-second
    // blocks (generate-besu-genesis.ts), with headroom for a round change.
    rotationLatencyMs: 90_000,
    // Low, so a catch-up of a few rotations spans several bundles (signer-rotation VR3).
    relayHopCap: 1,
    // Not measured: besu1's figure, for four pods instead of one.
    cost: { setupMinutes: 0.6 },
  },
  // An Ethereum proof-of-stake devnet: geth and nimbus on the minimal beacon preset, with Sepolia's chain id
  // and fork versions. Its beacon API serves the relay's and the verifier wiring's proofs.
  eth1: {
    id: "eth1",
    type: "eth",
    create: {
      script: "create-network-eth-single-node.sh",
      args: { releaseName: "eth1", chainId: 11155111, elHostPort: 8549, beaconHostPort: 5052 },
    },
    rpc: { urlEnv: "ETH1_RPC_URL", default: "http://localhost:8549" },
    // The create script records the beacon API's port-forward under ETH1_BEACON_URL.
    beacon: { urlEnv: "ETH1_BEACON_URL", default: "http://localhost:5052" },
    // Funded in eth1's execution genesis.
    signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
    facts: {
      vm: "evm/geth",
      proof: "ethereum",
      signers: null,
      "clpr-service": "solidity",
      fee: "native",
      token: ["erc20"],
      role: ["clpr/endpoint"],
    },
    // A relay proves a message only once its block is finalized, about two epochs behind the head, and at
    // each sync-committee period boundary its verifier refuses bundles until the rotation is finalized.
    // Measured on 2026-11-05 with 4 s slots (64 s epochs, a boundary every 4m16s): 73-92 s, and up to about
    // 160 s across a boundary. eth1 now runs 2 s slots, which halves both; the budget is kept until remeasured.
    deliveryLatencyMs: 240_000,
    // An estimate, not measured in CI: genesis comes about a minute after the create script starts, then the first block.
    cost: { setupMinutes: 2.5 },
  },
  // Four QBFT validators whose set a validator contract holds (contract mode), one pod each, so a test can
  // rotate the set by rewriting the contract's array.
  besu4: {
    id: "besu4",
    type: "besu",
    create: {
      script: "create-network-besu-single-node.sh",
      args: { releaseName: "besu4", chainId: 31343, hostPort: 8553, validators: 4, validatorSelection: "contract" },
    },
    rpc: { urlEnv: "BESU4_RPC_URL", default: "http://localhost:8553" },
    signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
    facts: {
      vm: "evm/besu",
      proof: "qbft",
      signers: "rotatable/qbft-contract",
      "clpr-service": "solidity",
      fee: "native",
      token: ["erc20"],
      role: ["clpr/endpoint"],
    },
    // One setValidators transaction, then the next block, which the new set seals.
    rotationLatencyMs: 60_000,
    // Low, so a catch-up of a few rotations spans several bundles (signer-rotation VR3).
    relayHopCap: 1,
    // Not measured: besu3's figure.
    cost: { setupMinutes: 0.6 },
  },
};

/** The JSON-RPC endpoint and signer key of a network that has them; throws on one that doesn't. */
export function jsonRpcOf(def: NetworkDef): {
  rpc: NonNullable<NetworkDef["rpc"]>;
  signerKeyEnv: NonNullable<NetworkDef["signerKeyEnv"]>;
} {
  if (!def.rpc || !def.signerKeyEnv) throw new Error(`${def.id} exposes no JSON-RPC`);
  return { rpc: def.rpc, signerKeyEnv: def.signerKeyEnv };
}

/** Look up a network by id (throws on unknown id — catches scenario typos). */
export function getNetworkDef(id: string): NetworkDef {
  const def = NETWORKS[id];
  if (!def) throw new Error(`Unknown network id "${id}" (not in the network catalog)`);
  return def;
}

/** The union of all networks referenced by the given scenarios, in catalog order. */
export function resolveNetworks(scenarioNetworks: string[][]): string[] {
  const wanted = new Set(scenarioNetworks.flat());
  return Object.keys(NETWORKS).filter((id) => wanted.has(id));
}
