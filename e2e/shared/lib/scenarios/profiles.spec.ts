/**
 * Holds the run profiles (catalog/profiles.ts) to their rules: each network group names networks of its
 * product outside the primary, in one group each, each speed shard splits off phases that exist, and
 * each profile leaves out only phases that exist.
 */

import { describe, expect, it } from "vitest";
import { getNetworkDef } from "#catalog/networks.js";
import { groupOf, NIGHTLY_PRIMARY_SHARD, onePerKind, PRIMARY_SHARD, PROFILES, reaches, SHARDING, type ProductSharding } from "#catalog/profiles.js";
import * as clpr from "../../../clpr/scenarios.js";
import { requiredNetworks, selectPresets } from "./resolve.js";

const CATALOGS = { clpr: clpr.CATALOG };

describe("the profiles", () => {
  it("are keyed by their ids", () => {
    for (const [key, profile] of Object.entries(PROFILES)) expect(profile.id).toBe(key);
  });

  it("leave out only phases some product runs its suites in", () => {
    const phases = new Set(Object.values(CATALOGS).flatMap((c) => c.testPhases.map((p) => p.id)));
    for (const profile of Object.values(PROFILES)) {
      for (const phase of profile.eligible.excludePhases) expect(phases, `${profile.id}: ${phase}`).toContain(phase);
    }
  });

  it("run slow cases on every trigger", () => {
    for (const profile of Object.values(PROFILES)) expect(profile.eligible.excludeTags, profile.id).not.toContain("slow");
  });

  it("order the stages, each reaching where the ones before it do", () => {
    expect(reaches("pr", "nightly")).toBe(true);
    expect(reaches("nightly", "manual")).toBe(true);
    expect(reaches("manual", "nightly")).toBe(false);
    expect(reaches("nightly", "pr")).toBe(false);
  });

  it("run the stress cases and the known issues on the nightly only, each on a speed shard of its own", () => {
    for (const profile of Object.values(PROFILES)) {
      expect(profile.eligible.excludeTags.length === 0, profile.id).toBe(profile.id === "nightly");
    }
    expect(SHARDING.clpr.speed?.map((s) => s.phases)).toContainEqual(["stress"]);
    expect(clpr.SUITE_PLACEMENT.stress.phase).toBe("stress");
  });
});

describe.each(Object.entries(SHARDING))("%s's network groups", (product, sharding) => {
  const primary = requiredNetworks(selectPresets(CATALOGS[product as keyof typeof CATALOGS].presets));

  it("name networks of the product outside its primary, each in one group, under ids of their own", () => {
    const seen = new Set<string>();
    for (const group of sharding.groups) {
      expect([PRIMARY_SHARD, NIGHTLY_PRIMARY_SHARD], group.id).not.toContain(group.id);
      expect(sharding.groups.filter((g) => g.id === group.id), group.id).toHaveLength(1);
      for (const network of group.networks) {
        expect((getNetworkDef(network).facts.role ?? []).some((role) => role.startsWith(`${product}/`)), network).toBe(true);
        expect(primary, network).not.toContain(network);
        expect(seen.has(network), network).toBe(false);
        seen.add(network);
      }
    }
  });
});

describe("onePerKind", () => {
  it("keeps the first network of each kind, and adds the groups of kinds it lacks", () => {
    const groups = [
      { id: "qbftrot", networks: ["besu3"], stage: "nightly" as const },
      { id: "eth", networks: ["eth1"], stage: "nightly" as const },
    ];
    expect(onePerKind(["besu1", "besu2", "hiero1"], groups)).toEqual({
      networks: ["besu1", "hiero1", "eth1"],
      joined: [groups[1]],
      leftOut: ["besu2"],
    });
  });
});

describe.each(Object.entries(SHARDING))("%s's speed shards", (product, sharding) => {
  const phases = CATALOGS[product as keyof typeof CATALOGS].testPhases.map((p) => p.id);
  const speed = sharding.speed ?? [];

  it("split off phases the product has, each phase once, under ids a shard id can end in", () => {
    const named = speed.flatMap((s) => s.phases);
    expect(new Set(named).size).toBe(named.length);
    expect(new Set(speed.map((s) => s.id)).size).toBe(speed.length);
    for (const s of speed) {
      // plan-e2e.sh refuses a shard id outside this pattern.
      expect(s.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(s.reason.trim(), s.id).not.toBe("");
      expect(s.phases.length, s.id).toBeGreaterThan(0);
      for (const phase of s.phases) expect(phases, `${s.id}: ${phase}`).toContain(phase);
    }
  });

  it("leave some phase to the shard they split", () => {
    const named = new Set(speed.flatMap((s) => s.phases));
    if (named.size > 0) expect(phases.filter((p) => !named.has(p))).not.toEqual([]);
  });
});

describe("a network's group", () => {
  const sharding: ProductSharding = { groups: [{ id: "pair", networks: ["besu3", "besu4"], stage: "nightly" }], peers: () => [] };

  it("is the group that lists it, else a group of its own at manual", () => {
    expect(groupOf(sharding, "besu4").id).toBe("pair");
    expect(groupOf(sharding, "besu2")).toEqual({ id: "besu2", networks: ["besu2"], stage: "manual" });
    expect(() => groupOf(sharding, "nope")).toThrow('Unknown network id "nope"');
  });
});

describe("a network shard's peers", () => {
  it("are, for direct pairs, the first primary endpoint of each proof the group pairs with", () => {
    for (const [network, proof] of Object.entries({ besu1: "qbft", besu2: "qbft", hiero1: "hiero", eth1: "ethereum" })) {
      expect(getNetworkDef(network).facts.proof, network).toBe(proof);
    }
    expect(SHARDING.clpr.peers(["eth1"], { networks: ["besu1", "besu2", "hiero1"], components: [] })).toEqual(["besu1", "hiero1"]);
    expect(SHARDING.clpr.peers(["eth1"], { networks: ["besu2", "hiero1"], components: [] })).toEqual(["besu2", "hiero1"]);
  });
});
