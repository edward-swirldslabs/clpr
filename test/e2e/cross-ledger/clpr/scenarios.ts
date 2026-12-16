/**
 * CLPR's test catalog: what each suite id runs, and where it runs when stage 6 runs suites
 * concurrently. The runs that select suites are presets (catalog/presets.ts), and the topology
 * templates wire their networks (catalog/topologies.ts).
 */

import { presetsOf } from "#catalog/presets.js";
import { CLPR_WIRING } from "#clpr/wiring/run.js";
import { UNIT_PHASE, UNIT_SUITE_PLACEMENT } from "#shared/scenarios/schedule.js";
import type { SuiteCatalog, SuitePlacement, TestPhase } from "#shared/scenarios/types.js";

/** Maps a preset `suites` id to its vitest test file (repo-relative). */
export const SUITE_FILES: Record<string, string> = {
  unit: "clpr/vitest.unit.config.ts",
  pingpong: "clpr/test/transport/pingpong.test.ts",
  "hiero-compact-proof": "clpr/test/transport/hiero-compact-proof.test.ts",
  happy: "clpr/test/apps/one-way-messaging.test.ts",
  failure: "clpr/test/failure/failure-cases.test.ts",
  "hiero-failure": "clpr/test/failure/hiero-failure-paths.test.ts",
  "read-apis": "clpr/test/transport/read-apis.test.ts",
  stress: "clpr/test/load/stress.test.ts",
  "endpoint-manifest-advance": "clpr/test/transport/endpoint-manifest.test.ts",
  "endpoint-manifest-quiet": "clpr/test/transport/endpoint-manifest-quiet.test.ts",
  lifecycle: "clpr/test/transport/lifecycle.test.ts",
  "parallel-connections": "clpr/test/transport/parallel.test.ts",
  "bundle-adversarial": "clpr/test/adversarial/bundle-adversarial.test.ts",
  "service-reverts": "clpr/test/failure/service-reverts.test.ts",
  "relay-outage": "clpr/test/adversarial/relay-outage.test.ts",
  "bundle-prefix-backlog": "clpr/test/adversarial/bundle-prefix-backlog.test.ts",
  "app-oracle-relay": "clpr/test/apps/oracle-relay.test.ts",
  "app-token-bridges": "clpr/test/apps/token-bridges.test.ts",
  "app-nft-bridge": "clpr/test/apps/nft-bridge.test.ts",
  "app-cross-chain-governance": "clpr/test/apps/cross-chain-governance.test.ts",
  "connector-economics": "clpr/test/failure/connector-economics.test.ts",
  "channel-close": "clpr/test/transport/channel-close.test.ts",
  "signer-rotation": "clpr/test/verifier/signer-rotation.test.ts",
  "qbft-contract-mode": "clpr/test/verifier/qbft-contract-mode.test.ts",
  "eth-sync-committee": "clpr/test/verifier/eth-sync-committee.test.ts",
};

/** Stage 6's phases in a concurrent run, in run order (see TestPhase). */
export const TEST_PHASES: TestPhase[] = [
  UNIT_PHASE,
  { id: "main", reason: "the suites that run next to each other, each on its own connection" },
  {
    id: "alone",
    reason: "suites that change state the main tracks use, or that were never assessed; one at a time, after them",
  },
  {
    id: "stress",
    reason: "load and backlog cases (class:stress, known-issue), which only the nightly runs, on a speed shard of their own",
  },
];

const RELAYS_INTO_DESTINATION_DOWN =
  "scales every relay into the destination to 0 (besu1's clpr-relay and clpr-relay-besu, or besu2's), which the two-relays track's bundles go through";
const TWO_RELAYS_TRACK: SuitePlacement = {
  phase: "main",
  track: "two-relays",
  sender: "deployer",
  reason:
    "share the besu1↔besu2 main channel: service-reverts completes a connector on it and sends through it; " +
    "lifecycle makes an owner-gated call (deleteChannel)",
};
const BESU_HIERO_TRACK: SuitePlacement = {
  phase: "main",
  track: "besu-hiero",
  reason: "share the besu1↔hiero1 main channel, whose state read-apis reads back",
};
/** ST1–ST3 hold load on their channel for minutes: a phase and a track of their own. */
const STRESS: SuitePlacement = {
  phase: "stress",
  track: "stress",
  sender: "deployer",
  reason: "sustained load on their channel; one at a time, from the deployer key",
};
/** One at a time, in planner order, from the deployer key as in a sequential run. */
const alone = (reason: string): SuitePlacement => ({ phase: "alone", track: "alone", sender: "deployer", reason });

/** Where each suite runs when stage 6 runs suites concurrently (see SuitePlacement). */
export const SUITE_PLACEMENT: Record<string, SuitePlacement> = {
  unit: UNIT_SUITE_PLACEMENT,
  pingpong: TWO_RELAYS_TRACK,
  "hiero-compact-proof": alone("observes both sync directions by routing the HAPI and relay Services through a byte-preserving proxy and restarting the relay"),
  happy: BESU_HIERO_TRACK,
  failure: BESU_HIERO_TRACK,
  "hiero-failure": { phase: "main" },
  "read-apis": BESU_HIERO_TRACK,
  stress: STRESS,
  "endpoint-manifest-advance": alone(
    "advances besu1's endpoint manifest, which every besu1 channel carries; updateEndpointManifest is owner-gated",
  ),
  "endpoint-manifest-quiet": alone("counts the failed CLPR transactions hiero1's node pays for, which any suite's traffic can add to"),
  lifecycle: TWO_RELAYS_TRACK,
  "parallel-connections": TWO_RELAYS_TRACK,
  "bundle-adversarial": { phase: "main" },
  "service-reverts": TWO_RELAYS_TRACK,
  "relay-outage": alone(RELAYS_INTO_DESTINATION_DOWN),
  "bundle-prefix-backlog": alone(RELAYS_INTO_DESTINATION_DOWN),
  "app-oracle-relay": { phase: "main" },
  "app-token-bridges": { phase: "main" },
  "app-nft-bridge": { phase: "main" },
  "app-cross-chain-governance": { phase: "main" },
  "connector-economics": alone(
    "updateEconomicConfiguration is owner-only and changes besu1's economic configuration, which every besu1 suite reads",
  ),
  "channel-close": alone(
    "closes channels served by clpr-relay, which also carries the besu-hiero track; deleteChannel is owner-gated",
  ),
  "signer-rotation": alone("rotates the source's validator set, which every channel from that network is verified against"),
  "qbft-contract-mode": alone("writes the source's validator contract, which every channel from that network is verified against"),
  "eth-sync-committee": alone(
    "SC2 stops every relay of an Ethereum endpoint's main channel for several sync-committee periods, which the " +
      "other suites on that channel would wait out",
  ),
};

/** Everything the planner reads for CLPR. */
export const CATALOG: SuiteCatalog = {
  product: "clpr",
  presets: presetsOf("clpr"),
  suiteFiles: SUITE_FILES,
  testPhases: TEST_PHASES,
  suitePlacement: SUITE_PLACEMENT,
  wiring: CLPR_WIRING,
};
