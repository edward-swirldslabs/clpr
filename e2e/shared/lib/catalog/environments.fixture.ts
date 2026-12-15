/**
 * Spec-only external environments. The registry (catalog/environments.ts) holds none, so the specs of the
 * external-environment mechanism register these two for their own run: `staging` and `testnet`, two copies of one
 * CLPR mesh (a Besu ledger and two HCN ledgers, with direct channels between them). An environment's networks
 * provide `env:external/<id>`, which must be a registered value: registering the fixtures registers theirs too.
 */

import { afterAll, beforeAll } from "vitest";
import { CAPABILITIES } from "#catalog/capabilities.js";
import { ENVIRONMENTS, type ExternalEnvironment } from "#catalog/environments.js";
import type { NetworkFacts } from "#catalog/networks.js";

/** The facts of a Besu network: QBFT proofs, a Solidity ClprService, ERC-20 tokens. */
const BESU_FACTS: NetworkFacts = {
  vm: "evm/besu",
  proof: "qbft",
  "clpr-service": "solidity",
  fee: "native",
  token: ["erc20"],
  role: ["clpr/endpoint"],
};

/** The facts of a Hiero consensus node (HCN): the native CLPR service, ERC-20 and HTS tokens. */
const HCN_FACTS: NetworkFacts = {
  vm: "evm/hiero",
  proof: "hiero",
  "clpr-service": "native/hcn",
  fee: "native",
  token: ["erc20", "hts"],
  role: ["clpr/endpoint"],
};

/** A function, so each environment gets its own copy. */
function mesh(): Pick<ExternalEnvironment, "networks" | "connections"> {
  return {
    networks: {
      besu1: {
        type: "besu",
        rpcUrlEnv: "BESU_RPC_URL",
        signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
        facts: BESU_FACTS,
        caipChainIdEnv: "BESU_CAIP_CHAIN_ID",
        state: { clpr: ["CLPR_SERVICE_ADDRESS", "BESU_CAIP_CHAIN_ID"] },
      },
      // No `hapi`: a network here serves no `interface:hapi`.
      hiero1: {
        type: "hiero",
        rpcUrlEnv: "HIERO_RPC_URL",
        mirrorRestUrlEnv: "MIRROR_REST_URL",
        signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
        facts: HCN_FACTS,
        caipChainIdEnv: "HIERO_CAIP_CHAIN_ID",
      },
      // No test code addresses a second HCN, so `hiero3` names no variable: a plan leaves it out, and a template
      // asks for no value nothing reads.
      hiero3: {
        type: "hiero",
        facts: HCN_FACTS,
      },
    },
    connections: [
      { name: "direct", endpoints: ["besu1", "hiero1"], topology: "two-relays", state: { clpr: ["CONNECTION_ID", "CONNECTOR_ID"] } },
      { name: "direct", endpoints: ["hiero1", "hiero3"], topology: "two-relays" },
    ],
  };
}

export const FIXTURE_ENVIRONMENTS: Record<string, ExternalEnvironment> = {
  staging: { id: "staging", description: "A sample deployment.", ...mesh() },
  testnet: { id: "testnet", description: "Another sample deployment, with the same mesh.", ...mesh() },
};

const envValues = CAPABILITIES.env.values as Record<string, { description: string }>;

/** Registers the fixture environments now, with their `env:external/<id>` values. */
export function registerFixtureEnvironments(): void {
  Object.assign(ENVIRONMENTS, FIXTURE_ENVIRONMENTS);
  for (const id of Object.keys(FIXTURE_ENVIRONMENTS)) envValues[`external/${id}`] = { description: `The ${id} fixture environment.` };
}

/** Removes what registerFixtureEnvironments added. */
export function unregisterFixtureEnvironments(): void {
  for (const id of Object.keys(FIXTURE_ENVIRONMENTS)) {
    delete ENVIRONMENTS[id];
    delete envValues[`external/${id}`];
  }
}

/** Registers the fixture environments for the calling spec file, and removes them after it. */
export function useFixtureEnvironments(): void {
  beforeAll(registerFixtureEnvironments);
  afterAll(unregisterFixtureEnvironments);
}
