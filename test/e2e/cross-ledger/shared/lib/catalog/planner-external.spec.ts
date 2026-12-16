import { afterAll, describe, expect, it } from "vitest";
import { ENVIRONMENTS } from "#catalog/environments.js";
import { externalProfile, externalProfiles, PROFILES } from "#catalog/profiles.js";
import type { TestTitle } from "./collect.js";
import { registerFixtureEnvironments, unregisterFixtureEnvironments } from "./environments.fixture.js";
import { externalCapabilities } from "./instances.js";
import { parseAreaFile, type AreaFile } from "./parse.js";
import { planFindings } from "./plan-check.js";
import { addressableNetworks, externalShardId, planProfile, type PlannerInput } from "./planner.js";

// A run against an external environment: one shard from its registry entry, closed world, no harness control.
// The registry holds none, so the spec fixtures stand in; the plan below reads them while the file loads.
registerFixtureEnvironments();
afterAll(unregisterFixtureEnvironments);

const FILE = "clpr/test/pair.test.ts";

function section(id: string, fields: Record<string, string> = {}): string {
  const body = Object.entries({ title: `"a case"`, tags: "[class:happy]", status: "{ lifecycle: implemented }", ...fields })
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `\n### ${id} — a case\n\n\`\`\`yaml case\nid: ${id}\n${body}\n\`\`\`\n`;
}

const AREA: AreaFile = parseAreaFile(
  `---
area: clpr/pingpong
owner: t
defaults:
  roles:
    a: { requires: [role:clpr/endpoint] }
    b: { requires: [role:clpr/endpoint] }
  routes:
    - { name: there, from: a, to: b }
    - { name: back,  from: b, to: a }
  distinct: [[a, b]]
---
# Ping-pong

## Cases
` +
    [
      section("X1"),
      section("X2", { roles: "{ a: { requires: [role:clpr/endpoint, env:local] }, b: { requires: [role:clpr/endpoint] } }" }),
      section("X3", { tags: "[class:stress]" }),
      section("X4", { requires: "[harness:relay-outage]" }),
      section("X5", { tags: "[class:fault]" }),
      section("X6", { roles: "{ a: { requires: [role:clpr/endpoint, vm:evm/geth] }, b: { requires: [role:clpr/endpoint] } }" }),
      section("X7", { roles: "{ a: { requires: [role:clpr/endpoint, token:hts, env:local] }, b: { requires: [role:clpr/endpoint] } }" }),
    ].join(""),
  "docs/test-catalog/clpr/pingpong.md",
  "clpr",
);

const titles: TestTitle[] = ["X1", "X2", "X3", "X4", "X5", "X6", "X7"].map((id) => ({ file: FILE, line: 1, ids: [id], kind: "e2e" }));

/** Bound to the catalog, its file skips the cases a plan leaves out; an unbound file would run every case it holds. */
function input(bound = true): PlannerInput {
  return {
    areas: [AREA],
    titles,
    bindings: bound ? [{ file: FILE, migrated: true, areas: ["clpr/pingpong"], problems: [], facets: [] }] : [],
    product: { product: "clpr", presets: [{ id: "bh", product: "clpr", networks: ["besu1", "hiero1"], suites: ["pair"] }], suites: { pair: { files: [FILE], phase: "main" } } },
  };
}

const plan = planProfile(externalProfile("staging"), input());
const ran = (p = plan) => [...new Set(p.shards.flatMap((s) => s.executions.map((e) => e.case.id)))].sort();
const reasonOf = (id: string) => [...plan.excluded, ...plan.unrunnable].find((x) => x.case.id === id)?.reason;

describe("externalProfile", () => {
  it("names its environment, never probes, and runs no shard beside it", () => {
    const profile = externalProfile("staging");
    expect(profile).toMatchObject({ id: "external-staging", environment: "staging", eligible: { probes: false }, shards: {} });
    expect(externalProfiles().map((p) => p.id)).toEqual(["external-staging", "external-testnet"]);
  });

  it("throws on an unknown environment, naming the known ones", () => {
    expect(() => externalProfile("nope")).toThrow(/known environments are staging, testnet/);
  });

  it("leaves the routine profiles as they were", () => {
    expect(Object.values(PROFILES).every((p) => !("environment" in p))).toBe(true);
  });
});

describe("externalCapabilities", () => {
  const caps = externalCapabilities(ENVIRONMENTS.staging!);

  it("provides no harness value, and is closed world at the scenario level too", () => {
    expect(caps.facts.harness).toEqual([]);
    expect(caps.facts.env).toEqual(["external/staging"]);
  });

  it("carries the wired connections", () => {
    expect(caps.connections).toContainEqual(["besu1", "hiero1"]);
  });
});

describe("planning against an external environment", () => {
  it("plans one shard, the environment's, built from its entry rather than from the presets", () => {
    expect(plan.shards.map((s) => s.id)).toEqual([externalShardId("staging")]);
    expect(plan.shards[0]!.presets).toEqual([]);
    expect(plan.shards[0]!.networks).toEqual(["besu1", "hiero1"]);
    expect(plan.shards[0]!.instances.map((i) => i.instance.id)).toEqual(["environment(staging)"]);
  });

  it("leaves out a network no test code addresses, and says so, so that no case binds to it", () => {
    expect(addressableNetworks(ENVIRONMENTS.staging!)).toEqual({ networks: ["besu1", "hiero1"], unknown: ["hiero3"] });
    expect(plan.shards[0]!.reason).toMatch(/left out, as no test code addresses it: hiero3/);
    const bound = plan.shards.flatMap((s) => s.executions.flatMap((e) => Object.values(e.binding.roles)));
    expect(bound).not.toContain("hiero3");
    expect(plan.shards[0]!.instances[0]!.capabilities.connections).not.toContainEqual(["hiero1", "hiero3"]);
  });

  it("binds a route only over a wired connection", () => {
    const pairs = new Set(plan.shards[0]!.executions.map((e) => Object.values(e.binding.roles).sort().join("-")));
    expect([...pairs]).toEqual(["besu1-hiero1"]);
  });

  it("runs the eligible case on the environment's networks", () => {
    expect(ran()).toEqual(["X1"]);
    expect(plan.shards[0]!.suites.gating).toEqual(["pair"]);
  });

  it("runs no file that isn't bound to the catalog, since such a file would run the cases the plan leaves out too", () => {
    const unbound = planProfile(externalProfile("staging"), input(false));
    expect(ran(unbound)).toEqual(["X1"]);
    expect(unbound.shards[0]!.suites).toEqual({ gating: [], nonGating: [] });
    // Every execution of X1 is in an unbound file.
    expect(unbound.unbound).toBe(unbound.shards[0]!.executions.length);
    expect(unbound.unbound).toBeGreaterThan(0);
  });

  it("leaves out volume and fault cases by tag, each with its reason", () => {
    expect(reasonOf("X3")).toBe("tag class:stress");
    expect(reasonOf("X5")).toBe("tag class:fault");
  });

  it("can't run a case that needs a fresh chain, harness control or a network it doesn't have, and says so", () => {
    expect(reasonOf("X2")).toMatch(/no shard provides env:local/);
    expect(reasonOf("X4")).toMatch(/no shard provides harness:relay-outage/);
    expect(reasonOf("X6")).toMatch(/no shard provides vm:evm\/geth/);
  });

  it("warns, rather than fails, on a value the environment holds that no planned case exercises", () => {
    const findings = planFindings([plan]);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.level === "warning")).toBe(true);
    expect(findings.map((f) => f.message).join("\n")).toMatch(/token:hts.*X7/);
  });

  it("plans the same cases on the testnet, which deploys the same mesh", () => {
    const testnet = planProfile(externalProfile("testnet"), input());
    expect(testnet.shards.map((s) => s.id)).toEqual(["env-testnet"]);
    expect(ran(testnet)).toEqual(ran());
  });

  it("binds a role only to a network of the environment", () => {
    expect(ran(planProfile(externalProfile("staging"), input(), { bind: { a: "besu1" } }))).toEqual(["X1"]);
    expect(() => planProfile(externalProfile("staging"), input(), { bind: { a: "eth1" } })).toThrow(/eth1 is not a network of environment staging/);
  });

  it("ignores the presets a local run selects, and a network the change edits", () => {
    const narrowed = planProfile(externalProfile("staging"), input(), { scenarios: ["bh"], edited: ["besu1"] });
    expect(narrowed.shards.map((s) => s.id)).toEqual(["env-staging"]);
    expect(narrowed.slices).toEqual([]);
  });
});
