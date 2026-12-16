/**
 * Presets: short names for "these networks, these components, these suites". `--scenarios <id>`,
 * the `test_suites=` dispatch input and the npm scripts select runs by these names. A preset says
 * where a run happens; the topology templates (catalog/topologies.ts) say how its networks are
 * wired, so a preset never lists connections. It names only the curated instances its suites need.
 *
 * A product's presets are selected in the order they are declared here, and that order is
 * load-bearing: stage 6 runs the selected presets' suites in it, and stage 5 wires their instances
 * in it.
 *
 * Data only, so the catalog engine reads it without importing product code. Suite ids resolve
 * through the product's SUITE_FILES (<product>/scenarios.ts). How to add a preset:
 * docs/scenario-catalog/README.md, "Adding a preset".
 */

import type { Product } from "#shared/paths.js";
import type { Component, CuratedId } from "./topologies.js";

export interface Preset {
  product: Product;
  /** The networks setup brings up, and the topology templates wire. */
  networks: readonly string[];
  /** Stage-3 components, each installed on every network that supports it. */
  components?: readonly Component[];
  /** Components used only as setup fixtures for an opt-in preset, rather than suites under test. */
  fixtureComponents?: readonly Component[];
  /** Curated instances to wire beside the generated ones (catalog/topologies.ts). */
  curated?: readonly CuratedId[];
  /**
   * Stage 6's suite ids, in run order. None: a provisioning-only preset (demo app, load rig), which
   * runs stages 1–5 only.
   */
  suites?: readonly string[];
  /** Whether failing suites fail the run (default true). */
  gating?: boolean;
  /** In the product's default set, which a run without --scenarios selects (default true). */
  enabledByDefault?: boolean;
}

export interface PresetDef extends Preset {
  id: string;
}

export const PRESETS = {
  // ── CLPR ──
  "clpr-happy-besu-hiero": {
    product: "clpr",
    networks: ["besu1", "hiero1"],
    curated: ["channel-close"],
    suites: [
      "unit",
      "pingpong",
      "happy",
      "failure",
      "hiero-failure",
      "read-apis",
      "endpoint-manifest-advance",
      "endpoint-manifest-quiet",
      "app-oracle-relay",
      "app-token-bridges",
      "app-nft-bridge",
      "app-cross-chain-governance",
      "channel-close",
      "hiero-compact-proof",
    ],
  },
  "clpr-dual-evm-two-relays": {
    product: "clpr",
    networks: ["besu1", "besu2"],
    curated: ["connection-lifecycle", "parallel-connections"],
    suites: [
      "pingpong",
      "lifecycle",
      "parallel-connections",
      "endpoint-manifest-advance",
      "connector-economics",
      "service-reverts",
    ],
  },
  // besu1↔besu2 with a channel one multi-chain relay serves, and no suite: provisioning only.
  "clpr-dual-evm-single-relay": {
    product: "clpr",
    networks: ["besu1", "besu2"],
    curated: ["single-relay"],
    enabledByDefault: false,
  },
  "clpr-dual-evm-bundle-prefix-backlog": {
    product: "clpr",
    networks: ["besu1", "besu2"],
    curated: ["bundle-prefix-backlog"],
    suites: ["bundle-prefix-backlog"],
    gating: true, // wedges its connection when the backlog cannot drain
    enabledByDefault: true,
  },
  // Two four-validator QBFT networks whose sets the signer-rotation cases vote in and out. Opt-in: its
  // networks are outside the primary, and the cases need the header-mode verifiers.
  "clpr-qbft-rotation": {
    product: "clpr",
    networks: ["besu3", "besu1"],
    suites: ["signer-rotation"],
    enabledByDefault: false,
  },
  // besu4, whose validators come from a validator contract (QBFT contract mode), paired with besu1 by its main
  // connection: besu1 checks besu4's seals on QbftContractModeVerifier, the signer-rotation cases rotate
  // besu4's set by rewriting the contract's array, and the qbft-contract-mode cases make the writes only a
  // validator contract allows. Opt-in: besu4 is outside the primary.
  "clpr-qbft-contract": {
    product: "clpr",
    networks: ["besu1", "besu4"],
    suites: ["pingpong", "signer-rotation", "qbft-contract-mode"],
    enabledByDefault: false,
  },
  // besu4 paired with hiero1 by its main connection: hiero1 checks besu4's seals on its BesuQBFT verifier
  // (qbft@hcn) in contract mode, from the validator source its config payload carries, and the signer-rotation
  // and qbft-contract-mode cases that take a Hiero destination follow hiero1's anchor through the writes. Opt-in,
  // as clpr-qbft-contract.
  "clpr-qbft-contract-hiero": {
    product: "clpr",
    networks: ["besu4", "hiero1"],
    suites: ["pingpong", "signer-rotation", "qbft-contract-mode"],
    enabledByDefault: false,
  },
  // eth1, an Ethereum proof-of-stake devnet, paired with besu1 by its main connection: besu1 checks eth1's
  // sync-committee proofs (ethereum@solidity), eth1 checks besu1's seals (qbft@solidity). Opt-in until eth1's
  // relay and verifier land.
  "clpr-eth": {
    product: "clpr",
    networks: ["besu1", "eth1"],
    suites: ["pingpong"],
    enabledByDefault: false,
  },
  // hiero1 and eth1 paired by their main connection: hiero1 checks eth1's sync-committee proofs on Hiero's
  // Ethereum verifier (0x171), eth1 checks hiero1's TSS proofs (hiero@solidity). The Besu↔Hiero suites whose
  // roles eth1 fills run here too, then the Ethereum-only sync-committee cases. Opt-in until hiero1's proofs reach
  // eth1's HieroVerifier in the compact form it takes on the pinned hiero-consensus-node.
  "clpr-hiero-eth": {
    product: "clpr",
    networks: ["hiero1", "eth1"],
    suites: [
      "pingpong",
      "happy",
      "failure",
      "hiero-failure",
      "read-apis",
      "endpoint-manifest-advance",
      "endpoint-manifest-quiet",
      "app-oracle-relay",
      "app-token-bridges",
      "app-nft-bridge",
      "app-cross-chain-governance",
      "eth-sync-committee",
    ],
    enabledByDefault: false,
  },
  "clpr-adversarial-transport": {
    product: "clpr",
    networks: ["besu1", "besu2"],
    curated: ["adversarial-transport"],
    suites: ["bundle-adversarial", "relay-outage"],
    enabledByDefault: true,
    gating: true,
  },
  // Two networks and no suite: environment provisioning only (demo/load). Disabled by default.
  "clpr-networks": {
    product: "clpr",
    networks: ["besu1", "hiero1"],
    enabledByDefault: false,
  },
  "clpr-hiero-only": {
    product: "clpr",
    networks: ["hiero1"],
    suites: [],
    enabledByDefault: false,
  },
} as const satisfies Record<string, Preset>;

/** A product's presets, in declaration order. */
export function presetsOf(product: Product): PresetDef[] {
  return Object.entries(PRESETS as Record<string, Preset>)
    .filter(([, p]) => p.product === product)
    .map(([id, p]) => ({ id, ...p }));
}
