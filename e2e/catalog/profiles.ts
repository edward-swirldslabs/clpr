/**
 * Run profiles: what each trigger runs. A profile says which cases are eligible and which shards it
 * groups a product's networks into; the planner (shared/lib/catalog/planner.ts) turns it into a plan,
 * every eligible case on every compatible binding in each of its shards, one of each set of equivalent
 * bindings (equal signatures).
 *
 * A shard is one cluster, so one CI job:
 *   - primary: the networks and scenario instances of the product's default presets
 *     (catalog/presets.ts). Its networks are fixed: a network outside it has a stage in the product
 *     instead, and runs in shards of its own.
 *   - nightly primary: on a profile with `shards.kinds`, the primary holds one network of each kind
 *     instead (onePerKind), under its own id, so its runs never share a baseline with the primary's.
 *   - a network shard: a group of networks outside the primary, with the primary networks the group
 *     needs beside it (`peers`). It holds only the executions whose binding includes a network of the
 *     group; the rest are the primary's.
 *   - a probe slice: a network shard holding only the cases tagged `probe`, for a network whose catalog
 *     entry the change under test adds or edits and that no other shard holds. So a pull request that
 *     onboards a network runs a cheap representative of every route on it, whatever its stage but `off`.
 *   - a speed shard: stage-6 phases of a shard (but a probe slice) split off onto a cluster of their
 *     own, `<shard>-<id>`, with the same networks and setup, so the shard's job ends sooner. The rest
 *     keeps the shard's id. Every profile splits the same way.
 *
 * Data and pure functions only, so the catalog engine reads it without importing product code.
 */

import { deriveEdge, isUnsupported } from "#shared/catalog/edges.js";
import { nodeFacts } from "#shared/catalog/facts.js";
import type { Product } from "#shared/paths.js";
import type { ValueOf } from "./capabilities.js";
import { environmentIds, getEnvironment } from "./environments.js";
import { getNetworkDef } from "./networks.js";
import { catalogOrder, type Component } from "./topologies.js";

/**
 * How widely a network outside a product's primary runs. Each stage also runs where the ones before
 * it do: `off`, only in a run that binds it by name (`--bind`); `manual`, also in its probe slice when
 * a change edits its catalog entry; `nightly`, also in a network shard of its own on the nightly; `pr`, also in a
 * network shard of its own on every pull request and push. A network whose wiring hasn't joined runs
 * is at `off`, so a change to its entry doesn't fail on wiring that nothing runs.
 */
export const STAGES = ["off", "manual", "nightly", "pr"] as const;
export type Stage = (typeof STAGES)[number];

/** Whether a network at `stage` runs where `at` does. */
export function reaches(stage: Stage, at: Stage): boolean {
  return STAGES.indexOf(stage) >= STAGES.indexOf(at);
}

/** Networks that onboard together, and so share a network shard. */
export interface NetworkGroup {
  /** The network shard's id. */
  id: string;
  networks: readonly string[];
  stage: Stage;
}

/** The ids the planner gives the primary shard, and the nightly primary (`shards.kinds`). */
export const PRIMARY_SHARD = "primary";
export const NIGHTLY_PRIMARY_SHARD = "nightly-primary";

/** The tag of the cases a probe slice runs: a cheap representative worth running on every network. */
export const PROBE_TAG = "probe";

/**
 * A probe slice's shard id: its group's, suffixed, so its runs never share a name, and so a baseline,
 * with the group's network shard.
 */
export const probeShardId = (group: string) => `${group}-probe`;

/**
 * The tag of a case that fails while a known product defect stands, and passes once it is fixed. It never
 * gates: its suite runs non-gating wherever it runs.
 */
export const KNOWN_ISSUE_TAG = "known-issue";

/** What a network shard's primary peers are chosen from. */
export interface PrimaryShape {
  networks: readonly string[];
  /** The components the primary installs. */
  components: readonly Component[];
}

/**
 * Stage-6 phases that run on a cluster of their own: split off every shard that runs a suite in them,
 * but a probe slice, as `<shard>-<id>`. Its own setup, the same as the shard's, gives it its own
 * contracts and keys, so it shares no state with the rest.
 */
export interface SpeedShard {
  /** Suffixes the split shard's id; lowercase letters and digits, with inner dashes. */
  id: string;
  /** The phases it takes (TEST_PHASES in <product>/scenarios.ts). */
  phases: readonly string[];
  /** Why they run apart. */
  reason: string;
}

/** How one product groups its networks into shards. */
export interface ProductSharding {
  /**
   * The groups of networks outside the primary that have a stage. A network no group lists is at
   * `manual`, in a group of its own.
   */
  groups: readonly NetworkGroup[];
  /** The primary networks a network shard holds beside its group's, in catalog order. */
  peers(group: readonly string[], primary: PrimaryShape): string[];
  /** The phases split off each shard, in the order their shards follow it. */
  speed?: readonly SpeedShard[];
}

export interface RunProfile {
  id: string;
  /** What it runs, in a line. */
  description: string;
  /**
   * The external environment it runs against (catalog/environments.ts): one shard of its already deployed
   * networks, built from its entry rather than from presets, with no setup and no other shard.
   */
  environment?: string;
  /** Which of the product's implemented cases it runs. A case `--cases` names runs whatever its tags and phase. */
  eligible: {
    /** Cases that carry any of these tags are left out. */
    excludeTags: readonly string[];
    /**
     * Stage-6 phases (TEST_PHASES in <product>/scenarios.ts) whose suites are left out: a case is out
     * when every file that carries it runs in one of them.
     */
    excludePhases: readonly string[];
    /** Whether a binding that a requirement resolved unknown for runs, as a non-gating probe. */
    probes: boolean;
    /**
     * Whether the cases' scheduling-only requirements (`schedule:`) hold, as they do unless this is false. A
     * profile that lifts them also runs the bindings they rule out.
     */
    schedulingRequirements?: boolean;
  };
  /** The shards beside the primary, which every profile runs. */
  shards: {
    /** A network shard for each group at this stage or later. */
    network?: Stage;
    /**
     * The primary holds one network of each kind instead (onePerKind), counting the groups at this stage
     * or later. A group that joins it gets no network shard. A default preset's network it leaves out runs
     * in a network shard of its own, with the curated instances and suites of the presets that name it.
     */
    kinds?: Stage;
  };
}

const hasRole = (id: string, role: ValueOf<"role">) => (getNetworkDef(id).facts.role ?? []).includes(role);
const derives = (a: string, b: string) => !isUnsupported(deriveEdge(nodeFacts(getNetworkDef(a)), nodeFacts(getNetworkDef(b))));

/**
 * Direct pairs: for each proof among the primary's endpoints, the first endpoint in catalog order with
 * that proof that a network of the group pairs with (its edges derive both ways).
 */
function onePerProof(group: readonly string[], primary: PrimaryShape): string[] {
  const chosen = new Map<string, string>();
  for (const id of catalogOrder(primary.networks)) {
    const proof = getNetworkDef(id).facts.proof;
    if (!proof || chosen.has(proof) || !hasRole(id, "clpr/endpoint")) continue;
    if (group.some((g) => derives(g, id) && derives(id, g))) chosen.set(proof, id);
  }
  return catalogOrder(chosen.values());
}

/** A network's kind: its type. */
export const kindOf = (id: string): string => getNetworkDef(id).type;

/**
 * One network of each kind: the first of each kind among `primary` (catalog order), then each group, in
 * order, none of whose kinds that holds already. Returns the networks, the groups that joined, and the
 * networks of `primary` it leaves out.
 */
export function onePerKind(primary: readonly string[], groups: readonly NetworkGroup[]): { networks: string[]; joined: NetworkGroup[]; leftOut: string[] } {
  const kinds = new Set<string>();
  const networks: string[] = [];
  for (const id of catalogOrder(primary)) {
    if (kinds.has(kindOf(id))) continue;
    kinds.add(kindOf(id));
    networks.push(id);
  }
  const joined = groups.filter((g) => {
    if (g.networks.some((id) => kinds.has(kindOf(id)))) return false;
    g.networks.forEach((id) => kinds.add(kindOf(id)));
    return true;
  });
  return {
    networks: catalogOrder([...networks, ...joined.flatMap((g) => g.networks)]),
    joined,
    leftOut: primary.filter((id) => !networks.includes(id)),
  };
}

/** Networks at `off`, each in a group of its own, so a run that binds one by name holds only it. */
const off = (...networks: string[]): NetworkGroup[] => networks.map((id) => ({ id, networks: [id], stage: "off" }));

/** Each product's network groups, and the peers a network shard of it holds. */
export const SHARDING: Record<Product, ProductSharding> = {
  clpr: {
    groups: [
      // besu3, the four-validator header-mode QBFT network the signer-rotation cases rotate: a
      // network shard of its own on the nightly, with besu1 and hiero1 as the peers that verify it (VR1–VR5 and VR7).
      { id: "qbftrot", networks: ["besu3"], stage: "nightly" },
      // besu4 (QBFT contract mode): its Solidity and Hiero edges are wired, each by an opt-in preset
      // dispatched by name (clpr-qbft-contract, clpr-qbft-contract-hiero).
      { id: "qbftcm", networks: ["besu4"], stage: "off" },
      // Ethereum's shard: a network shard of its own on the nightly, not on pull requests (its run is
      // too long for their budget). `manual` is the stage below it.
      { id: "eth", networks: ["eth1"], stage: "nightly" },
    ],
    peers: onePerProof,
    speed: [
      {
        id: "stress",
        phases: ["stress"],
        reason: "ST1–ST3 hold load on a channel for minutes",
      },
    ],
  },
};

/** The group `network` is in: the one that lists it, else a group of its own at `manual`. */
export function groupOf(sharding: ProductSharding, network: string): NetworkGroup {
  getNetworkDef(network);
  return sharding.groups.find((g) => g.networks.includes(network)) ?? { id: network, networks: [network], stage: "manual" };
}

/**
 * What every profile but the nightly leaves out: the stress cases and the known issues.
 * The nightly runs the stress cases and the known issues, each on a speed shard of its own.
 */
const ROUTINE: Pick<RunProfile["eligible"], "excludeTags" | "excludePhases"> = {
  excludeTags: ["class:stress", KNOWN_ISSUE_TAG],
  excludePhases: [],
};

/**
 * What the nightly leaves out: nothing. A run that names cases
 * (`--cases`, a dispatch's `E2E_CASES`) still runs them, on a speed shard of its own. The nightly's speed shards
 * split the stress cases off.
 */
const NIGHTLY: Pick<RunProfile["eligible"], "excludeTags" | "excludePhases"> = { excludeTags: [], excludePhases: [] };

export const PROFILES = {
  pr: {
    id: "pr",
    description: "a pull request: the primary shard, and a network shard for each network that has joined PR runs",
    eligible: { ...ROUTINE, probes: false },
    shards: { network: "pr" },
  },
  push: {
    id: "push",
    description: "a merge: the same plan as a pull request",
    eligible: { ...ROUTINE, probes: false },
    shards: { network: "pr" },
  },
  nightly: {
    id: "nightly",
    description:
      "the nightly: the nightly primary (one network of each kind), and a network shard for each other network configuration on the nightly",
    eligible: { ...NIGHTLY, probes: true, schedulingRequirements: false },
    shards: { network: "nightly", kinds: "nightly" },
  },
  manual: {
    id: "manual",
    description: "a dispatch by hand: a pull request's shards, narrowed by --cases and --bind",
    eligible: { ...ROUTINE, probes: true },
    shards: { network: "pr" },
  },
  // A sibling's PR (--repo, --changed): the same plan for each of its PRs, the pr baseline, and what its change focuses on added to it (catalog/impact.ts).
  "cross-repo": {
    id: "cross-repo",
    description: "a sibling repo's pull request: the pull request baseline of each product its impact map lists, plus its change's focus",
    eligible: { ...ROUTINE, probes: false },
    shards: { network: "pr" },
  },
} as const satisfies Record<string, RunProfile>;

export type ProfileId = keyof typeof PROFILES;

/**
 * What a run against an external environment leaves out beyond the routine: volume and attack traffic (other
 * people use these networks, and every transaction costs real gas) and the cases that inject a fault. A case
 * that needs a fresh chain (`env:local`) or harness control (`harness:*`) drops out by matching instead: an
 * environment provides neither.
 */
export const EXTERNAL_EXCLUDED_TAGS = ["class:stress", "class:burst", "class:replay", "class:fault", KNOWN_ISSUE_TAG] as const;

/** The profile id of a run against environment `id`. */
export const externalProfileId = (id: string): string => `external-${id}`;

/** The profile of a run against environment `id` (`--env <id>`). Never probes: closed world, no probe runs there. */
export function externalProfile(id: string): RunProfile {
  const env = getEnvironment(id);
  return {
    id: externalProfileId(env.id),
    description: `a run against ${env.id}, already deployed: no setup, its eligible cases only`,
    environment: env.id,
    eligible: { excludeTags: EXTERNAL_EXCLUDED_TAGS, excludePhases: [], probes: false },
    shards: {},
  };
}

/** The profile of each external environment, in registry order. */
export function externalProfiles(): RunProfile[] {
  return environmentIds().map(externalProfile);
}

/** A profile by id: a routine one, or `external-<environment>`. Undefined for an unknown id. */
export function profileById(id: string): RunProfile | undefined {
  if (isProfileId(id)) return PROFILES[id];
  return externalProfiles().find((profile) => profile.id === id);
}

export function isProfileId(id: string): id is ProfileId {
  return Object.hasOwn(PROFILES, id);
}
