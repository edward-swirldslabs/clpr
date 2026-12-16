import { describe, expect, it } from "vitest";
import { getNetworkDef } from "#catalog/networks.js";
import type { PresetDef } from "#catalog/presets.js";
import { PROFILES, SHARDING } from "#catalog/profiles.js";
import { GUIDES } from "./check.js";
import { parseAreaFile } from "./parse.js";
import { missingEarlierCases, planFindings, presentValues, renderUncovered, uncoveredValues } from "./plan-check.js";
import { planProfile, type Plan, type PlannerInput } from "./planner.js";

// Fixture presets over the catalog's networks, and one fixture case: each test states the facts it leans on.

const FILE = "clpr/test/pair.test.ts";

const AREA = parseAreaFile(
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

### P1 — a case

\`\`\`yaml case
id: P1
title: "a case"
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`
`,
  "docs/test-catalog/clpr/pingpong.md",
  "clpr",
);

const PRESETS: PresetDef[] = [{ id: "bb", product: "clpr", networks: ["besu1", "besu2"], suites: ["pair"] }];

/** besu1↔besu2 as the primary, and an eth1 group at stage pr. */
const INPUT: PlannerInput = {
  areas: [AREA],
  titles: [{ file: FILE, line: 1, ids: ["P1"], kind: "e2e" }],
  product: {
    product: "clpr",
    presets: PRESETS,
    suites: { pair: { files: [FILE], phase: "main" } },
    sharding: { groups: [{ id: "eth", networks: ["eth1"], stage: "pr" }], peers: SHARDING.clpr.peers },
  },
};

/** The plan with the eth shard's executions taken out: what a shard whose cases can't bind there would plan. */
function withoutEthExecutions(plan: Plan): Plan {
  return { ...plan, shards: plan.shards.map((s) => (s.id === "eth" ? { ...s, executions: [] } : s)) };
}

describe("the plan-time check", () => {
  for (const [network, vm] of Object.entries({ besu1: "evm/besu", besu2: "evm/besu", eth1: "evm/geth" })) {
    it(`leans on ${network}'s vm, ${vm}`, () => expect(getNetworkDef(network).facts.vm).toBe(vm));
  }

  const plan = planProfile(PROFILES.pr, INPUT);

  it("passes a plan whose executions exercise every value its shards provide that a case depends on", () => {
    expect(presentValues(plan.shards.find((s) => s.id === "eth")!)).toContain("vm:evm/geth");
    expect(uncoveredValues(plan)).toEqual([]);
    expect(renderUncovered([])).toContain("every capability value");
  });

  it("names each value a shard provides that no planned execution exercises, where it is present, and who depends on it", () => {
    const gaps = uncoveredValues(withoutEthExecutions(plan));
    const vm = gaps.find((g) => g.ref === "vm:evm/geth");
    expect(vm).toEqual({ ref: "vm:evm/geth", shards: ["eth"], consumers: ["P1"] });
    expect(gaps.map((g) => g.ref)).toContain("prover:ethereum");
    expect(renderUncovered(gaps)).toContain("vm:evm/geth is in shard eth, and no planned execution exercises it; the cases that depend on it: P1");
  });

  it("counts an execution in any shard, so a value the primary exercises passes in a network shard too", () => {
    const eth = plan.shards.find((s) => s.id === "eth")!;
    expect(presentValues(eth)).toContain("vm:evm/besu");
    expect(uncoveredValues(withoutEthExecutions(plan)).map((g) => g.ref)).not.toContain("vm:evm/besu");
  });

  it("leaves out a value no case the plan asks for depends on", () => {
    // P1 neither requires a token standard nor is sensitive to one, so no execution exercises token:erc20.
    expect(getNetworkDef("besu1").facts.token).toEqual(["erc20"]);
    expect(presentValues(plan.shards.find((s) => s.id === "primary")!)).toContain("token:erc20");
    expect(uncoveredValues(withoutEthExecutions(plan)).map((g) => g.ref)).not.toContain("token:erc20");
    expect(uncoveredValues({ ...withoutEthExecutions(plan), eligible: [] })).toEqual([]);
  });

  it("finds the edge values of each connection present, rotation:followed where the destination's anchor follows the source", () => {
    // besu3's set rotates by vote, which a Solidity verifier follows; besu1 and besu2 have no rotatable set.
    const groups = [{ id: "rot", networks: ["besu3"], stage: "pr" as const }];
    const rotating = planProfile(PROFILES.pr, { ...INPUT, product: { ...INPUT.product, sharding: { ...INPUT.product.sharding!, groups } } });
    expect(presentValues(rotating.shards.find((s) => s.id === "rot")!)).toContain("rotation:followed");
    expect(presentValues(rotating.shards.find((s) => s.id === "primary")!)).not.toContain("rotation:followed");
    expect(presentValues(plan.shards.find((s) => s.id === "primary")!)).toContain("verifier:qbft@solidity");
  });

  it("reports each gap as a catalog:check error", () => {
    const findings = planFindings([withoutEthExecutions(plan)]);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.level === "error" && f.check === "plan" && f.guide === GUIDES.plan)).toBe(true);
    expect(findings.map((f) => f.message)).toContain(
      "clpr, profile pr: vm:evm/geth is in shard eth, and no planned execution exercises it; the cases that depend on it: P1",
    );
  });
});

describe("cases that build on an earlier one", () => {
  // P2 builds on P1, on the same pattern.
  const CHAIN = parseAreaFile(
    `---
area: clpr/pingpong
owner: t
defaults:
  roles:
    a: { requires: [role:clpr/endpoint] }
    b: { requires: [role:clpr/endpoint] }
  routes:
    - { name: there, from: a, to: b }
  distinct: [[a, b]]
---
# Ping-pong

## Cases

### P1 — the earlier case

\`\`\`yaml case
id: P1
title: "one"
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### P2 — the later case

\`\`\`yaml case
id: P2
title: "two"
buildsOn: [P1]
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`
`,
    "docs/test-catalog/clpr/pingpong.md",
    "clpr",
  );
  const plan = planProfile(PROFILES.pr, {
    ...INPUT,
    areas: [CHAIN],
    titles: ["P1", "P2"].map((id) => ({ file: FILE, line: 1, ids: [id], kind: "e2e" as const })),
  });
  /** The plan with P1 taken out of the primary: what a planner that lost the earlier case would plan. */
  const withoutP1: Plan = {
    ...plan,
    shards: plan.shards.map((s) => (s.id === "primary" ? { ...s, executions: s.executions.filter((e) => e.case.id !== "P1") } : s)),
  };

  it("passes a plan that runs the earlier case on each binding of the later one", () => {
    expect(missingEarlierCases(plan)).toEqual([]);
  });

  it("names each execution whose shard runs none of its earlier cases on its binding, as a catalog:check error", () => {
    expect(missingEarlierCases(withoutP1)).toEqual([{ shard: "primary", case: "P2", binding: "a=besu1 b=besu2", missing: ["P1"] }]);
    expect(planFindings([withoutP1]).filter((f) => f.message.includes("builds on"))).toEqual([
      {
        level: "error",
        check: "plan",
        message: "clpr, profile pr: shard primary runs P2 on {a=besu1 b=besu2} without the case it builds on (P1)",
        guide: GUIDES.plan,
      },
    ]);
  });
});
