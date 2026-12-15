import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getNetworkDef, NETWORKS } from "#catalog/networks.js";
import type { PresetDef } from "#catalog/presets.js";
import type { ImpactMap } from "#catalog/impact.js";
import { PROFILES, SHARDING, type ProductSharding, type RunProfile } from "#catalog/profiles.js";
import { runInstances } from "../scenarios/resolve.js";
import type { ProductWiring } from "../scenarios/types.js";
import type { BindingScan } from "./bindings.js";
import { toCapabilities } from "./instances.js";
import { parseAreaFile, type AreaFile } from "./parse.js";
import { bindingKey, filePlan, localExecutions, PlanFileSchema, readPlanFile, readPlanShard } from "./plan.js";
import { missingEarlierCases, uncoveredValues } from "./plan-check.js";
import {
  planProfile,
  renderPlan,
  renderPlanMarkdown,
  summarizePlan,
  toPlanFile,
  type Plan,
  type PlannerInput,
  type PlannerProduct,
  type PlannedShard,
} from "./planner.js";
import type { TestTitle } from "./collect.js";

// No CLPR suite sits in an opt-in phase today, so no profile leaves one out. These specs put that exclusion back,
// as every profile had it, to hold the planner's phase handling to it; afterAll restores the profiles.
const leftOutPhases = Object.values(PROFILES).map((p) => [p.eligible.excludePhases as string[], [...p.eligible.excludePhases]] as const);
for (const [phases] of leftOutPhases) phases.splice(0, phases.length, "opt-in");
afterAll(() => {
  for (const [phases, saved] of leftOutPhases) phases.splice(0, phases.length, ...saved);
});

// Fixture presets over the catalog's networks, and fixture cases. Each test states the network facts it leans on.

const PAIR_FILE = "clpr/test/pair.test.ts";
const OPT_IN_FILE = "clpr/test/opt-in.test.ts";
const LOOSE_FILE = "clpr/test/loose.test.ts";

const clprPreset = (id: string, networks: string[], extra: Partial<PresetDef> = {}): PresetDef => ({ id, product: "clpr", networks, ...extra });

const CLPR_PRESETS: PresetDef[] = [
  clprPreset("bh", ["besu1", "hiero1"], { suites: ["pair"] }),
  clprPreset("bb", ["besu1", "besu2"], { curated: ["parallel-connections"], suites: ["pair", "opt-in"] }),
  clprPreset("be", ["besu1", "eth1"], { suites: ["pair"], enabledByDefault: false }),
];

const CLPR_SUITES = { pair: { files: [PAIR_FILE], phase: "main" }, "opt-in": { files: [OPT_IN_FILE], phase: "opt-in" } };

function section(id: string, fields: Record<string, string> = {}): string {
  const body = Object.entries({ title: `"a case"`, tags: "[class:happy]", status: "{ lifecycle: implemented }", ...fields })
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `\n### ${id} — a case\n\n\`\`\`yaml case\nid: ${id}\n${body}\n\`\`\`\n`;
}

const PINGPONG: AreaFile = parseAreaFile(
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
      section("P1", { tags: "[class:happy, probe]" }),
      section("P2", { tags: "[class:stress]" }),
      section("P3", { tags: "[class:happy, probe]" }),
      section("P4", { status: "{ lifecycle: proposed }" }),
      section("P5", { roles: "{ a: { requires: [role:clpr/endpoint, vm:evm/geth] }, b: { requires: [role:clpr/endpoint] } }" }),
      section("P6"),
      section("P7", { status: `{ lifecycle: implemented, pin: { issue: "https://example.com/issues/1" } }` }),
      section("P8"),
      section("P9"),
      section("P10", { tags: "[class:happy, known-issue]" }),
    ].join(""),
  "docs/test-catalog/clpr/pingpong.md",
  "clpr",
);

function title(file: string, id: string): TestTitle {
  return { file, line: 1, ids: [id], kind: "e2e" };
}

const CLPR_TITLES = [
  ...["P1", "P2", "P4", "P5", "P7", "P10"].map((id) => title(PAIR_FILE, id)),
  title(OPT_IN_FILE, "P3"),
  title(LOOSE_FILE, "P8"),
];

function clpr(product: Partial<PlannerProduct> = {}): PlannerInput {
  return { areas: [PINGPONG], titles: CLPR_TITLES, product: { product: "clpr", presets: CLPR_PRESETS, suites: CLPR_SUITES, ...product } };
}

const ids = (items: readonly { id: string }[]) => items.map((i) => i.id);
const instanceIds = (shard: PlannedShard) => shard.instances.map((i) => i.instance.id);
const executionsOf = (shard: PlannedShard, id: string) => shard.executions.filter((e) => e.case.id === id).map((e) => bindingKey(e.binding.roles));
const shard = (plan: Plan, id: string) => plan.shards.find((s) => s.id === id)!;
const reasonOf = (notes: Plan["unrunnable"], id: string) => notes.find((n) => n.case.id === id)?.reason;

/** A product's sharding with no network groups, so a plan holds no network shard. */
const ungrouped = (product: "clpr"): ProductSharding => ({ groups: [], peers: SHARDING[product].peers });

/** Every case, the opt-in phase and the stress cases included, in the primary a pull request runs. */
const EVERY_CASE: RunProfile = {
  ...PROFILES.nightly,
  id: "every-case",
  eligible: { ...PROFILES.nightly.eligible, excludePhases: [] },
  shards: {},
};

/** An Ethereum group at `stage`, its peers chosen by CLPR's rule. */
const ethGroup = (stage: "manual" | "nightly" | "pr"): ProductSharding => ({ groups: [{ id: "eth", networks: ["eth1"], stage }], peers: SHARDING.clpr.peers });

describe("the primary shard", () => {
  const plan = planProfile(PROFILES.pr, clpr());
  const primary = shard(plan, "primary");

  it("holds the default presets' networks and instances, and only those", () => {
    expect(ids(plan.shards)).toEqual(["primary"]);
    expect(primary.networks).toEqual(["besu1", "besu2", "hiero1"]);
    expect(instanceIds(primary)).toEqual(["direct-pair(besu1,hiero1)", "direct-pair(besu1,besu2)", "parallel-connections(besu1,besu2)"]);
  });

  it("runs an eligible case on every compatible binding, once per binding and once per set of equivalent bindings", () => {
    // besu1 and besu2 agree on every slot P1 is sensitive to, so a=besu2 b=besu1 is equivalent to a=besu1 b=besu2.
    expect(executionsOf(primary, "P1")).toEqual(["a=besu1 b=hiero1", "a=hiero1 b=besu1", "a=besu1 b=besu2"]);
    const onBoth = primary.executions.find((e) => e.case.id === "P1" && bindingKey(e.binding.roles) === "a=besu1 b=besu2")!;
    expect(onBoth.in.map((i) => i.instance.id)).toEqual(["direct-pair(besu1,besu2)", "parallel-connections(besu1,besu2)"]);
    expect(onBoth.reason).toBe("on direct-pair(besu1,besu2), parallel-connections(besu1,besu2)");
  });

  it("holds every execution the default presets run of the cases it asks for", () => {
    const planned = new Set(primary.executions.map((e) => `${e.case.id} ${bindingKey(e.binding.roles)}`));
    const asked = new Set(plan.eligible.map((c) => c.id));
    for (const preset of CLPR_PRESETS.filter((p) => p.enabledByDefault !== false)) {
      const files = new Set((preset.suites ?? []).flatMap((suite) => CLPR_SUITES[suite as keyof typeof CLPR_SUITES].files));
      const runs = new Set(CLPR_TITLES.filter((t) => files.has(t.file)).flatMap((t) => t.ids));
      const instances = runInstances([preset]).instances.map(toCapabilities);
      for (const e of localExecutions(PINGPONG, instances)) {
        if (asked.has(e.case) && runs.has(e.case)) expect(planned, `${preset.id}: ${e.case}`).toContain(`${e.case} ${bindingKey(e.roles)}`);
      }
    }
  });

  it("plans a pinned case, which runs non-gating", () => {
    expect(executionsOf(primary, "P7")).toHaveLength(3);
    expect(primary.executions.find((e) => e.case.id === "P7")!.reason).toContain("pinned to a known defect: non-gating");
  });

  it("leaves an instance out when the product can't wire one of its pairs", () => {
    const wiring: ProductWiring = { pair: (a, b) => (a === "besu1" && b === "besu2" ? { unwired: "no wiring" } : "primitives"), describe: () => [] };
    const unwired = shard(planProfile(PROFILES.pr, clpr({ wiring })), "primary");
    expect(instanceIds(unwired)).toEqual(["direct-pair(besu1,hiero1)"]);
    expect(unwired.unwired.map((u) => u.instance)).toEqual(["direct-pair(besu1,besu2)", "parallel-connections(besu1,besu2)"]);
  });
});

describe("eligibility", () => {
  it("leaves out the profile's tags and phases, and runs them where the profile includes them", () => {
    const pr = planProfile(PROFILES.pr, clpr());
    expect(pr.excluded.map((x) => [x.case.id, x.reason])).toEqual([
      ["P2", "tag class:stress"],
      ["P3", "phase opt-in"],
      ["P10", "tag known-issue"],
    ]);
    const nightly = planProfile(PROFILES.nightly, clpr({ sharding: ungrouped("clpr") }));
    expect(nightly.excluded.map((x) => [x.case.id, x.reason])).toEqual([["P3", "phase opt-in"]]);
    // The nightly primary holds besu1 and hiero1, so both directions between them.
    expect(executionsOf(shard(nightly, "nightly-primary"), "P2")).toHaveLength(2);
    expect(executionsOf(shard(nightly, "nightly-primary"), "P10")).toHaveLength(2);
    const named = planProfile(PROFILES.nightly, clpr({ sharding: ungrouped("clpr") }), { cases: ["P3"] });
    expect(executionsOf(shard(named, "nightly-primary"), "P3")).toHaveLength(2);
  });

  it("leaves a known issue out of every profile but the nightly", () => {
    for (const id of ["pr", "push", "manual"] as const) {
      expect(planProfile(PROFILES[id], clpr()).excluded.find((x) => x.case.id === "P10")?.reason, id).toBe("tag known-issue");
    }
  });

  it("asks only for implemented cases", () => {
    const plan = planProfile(PROFILES.nightly, clpr());
    expect(plan.eligible.map((c) => c.id)).not.toContain("P4");
    expect(plan.unrunnable.map((u) => u.case.id)).not.toContain("P4");
  });

  it("names why each case it asks for runs nowhere", () => {
    const plan = planProfile(PROFILES.pr, clpr());
    expect(reasonOf(plan.unrunnable, "P5")).toBe("no shard provides vm:evm/geth");
    expect(reasonOf(plan.unrunnable, "P6")).toBe("no test carries its ID");
    expect(reasonOf(plan.unrunnable, "P8")).toBe(`no suite runs its test: ${LOOSE_FILE}`);
    expect(reasonOf(plan.unrunnable, "P9")).toBe("no test carries its ID");
  });

  it("runs a probe only where the profile allows probes, non-gating", () => {
    // Every catalog network declares its tokens, so hiero1's are left undeclared for this test only.
    const hts = PINGPONG.cases.find((c) => c.id === "P1")!;
    const input: PlannerInput = {
      ...clpr(),
      areas: [{ ...PINGPONG, cases: [{ ...hts, id: "H1", roles: { ...hts.roles, a: { ...hts.roles.a, requires: ["role:clpr/endpoint", "token:hts"] } } }] }],
      titles: [title(PAIR_FILE, "H1")],
    };
    const facts = NETWORKS.hiero1.facts as { token?: unknown };
    const token = facts.token;
    delete facts.token;
    try {
      const pr = planProfile(PROFILES.pr, input);
      expect(reasonOf(pr.unrunnable, "H1")).toBe("only probe bindings, which pr doesn't run: unknown token:hts on hiero1");
      const nightly = planProfile(PROFILES.nightly, { ...input, product: { ...input.product, sharding: ungrouped("clpr") } });
      const probe = shard(nightly, "nightly-primary").executions.find((e) => e.case.id === "H1")!;
      expect(probe.binding.verdict).toBe("probe");
      expect(probe.reason).toContain("probe, unknown token:hts on hiero1: non-gating");
    } finally {
      facts.token = token;
    }
  });
});

describe("scheduling requirements", () => {
  // S1's `a` is held to hiero1 (vm:evm/hiero) only for scheduling; its code runs from any endpoint.
  const SCHEDULED: AreaFile = parseAreaFile(
    `---
area: clpr/scheduled
owner: t
---
# Scheduled
` +
      section("S1", {
        roles: "{ a: { requires: [role:clpr/endpoint], schedule: [vm:evm/hiero] }, b: { requires: [role:clpr/endpoint] } }",
        routes: "[{ name: there, from: a, to: b }]",
        distinct: "[[a, b]]",
      }),
    "docs/test-catalog/clpr/scheduled.md",
    "clpr",
  );
  const input = (): PlannerInput => ({ ...clpr(), areas: [SCHEDULED], titles: [title(PAIR_FILE, "S1")] });

  it("holds on a PR plan: only the bindings it allows run, and the rest are held back to the nightly", () => {
    expect(getNetworkDef("hiero1").facts.vm).toBe("evm/hiero");
    const pr = planProfile(PROFILES.pr, input());
    expect(executionsOf(shard(pr, "primary"), "S1")).toEqual(["a=hiero1 b=besu1"]);
    expect(pr.heldBack!.map((e) => bindingKey(e.binding.roles))).toEqual(["a=besu1 b=hiero1", "a=besu1 b=besu2"]);
    expect(renderPlan(pr, { explain: true })).toContain("the cases' scheduling requirements hold back 2 executions, which the nightly lifts");
  });

  it("counts a held-back execution as scheduled in the plan-time check", () => {
    const pr = planProfile(PROFILES.pr, input());
    expect(uncoveredValues(pr)).toEqual([]);
    // Without it, besu1→besu2's edge would have no execution: only a=besu1 b=besu2 crosses it.
    expect(uncoveredValues({ ...pr, heldBack: [] }).length).toBeGreaterThan(0);
  });

  it("is lifted on the nightly, which runs the bindings it rules out and says so", () => {
    const nightly = planProfile(PROFILES.nightly, { ...input(), product: { ...input().product, sharding: ungrouped("clpr") } });
    const lifted = (id: string) => shard(nightly, id).executions.filter((e) => e.lifted).map((e) => bindingKey(e.binding.roles));
    // The nightly primary holds besu1 and hiero1; besu2, a second network of a kind it holds, runs in a shard of its own.
    expect(executionsOf(shard(nightly, "nightly-primary"), "S1")).toEqual(["a=besu1 b=hiero1", "a=hiero1 b=besu1"]);
    expect(lifted("nightly-primary")).toEqual(["a=besu1 b=hiero1"]);
    expect(executionsOf(shard(nightly, "besu2"), "S1")).toEqual(["a=besu1 b=besu2"]);
    expect(lifted("besu2")).toEqual(["a=besu1 b=besu2"]);
    expect(nightly.heldBack).toEqual([]);
    const text = renderPlan(nightly, { explain: true });
    expect(text).toContain("nightly lifts the cases' scheduling requirements, which adds 2 executions");
    expect(text).toContain("S1  {a=besu1 b=besu2}  on direct-pair(besu1,besu2), parallel-connections(besu1,besu2); only because nightly lifts its scheduling requirements");
  });

  it("names the requirements as the reason when they hold back every binding", () => {
    const geth = SCHEDULED.cases.map((c) => ({ ...c, schedule: ["vm:evm/geth"] }));
    const pr = planProfile(PROFILES.pr, { ...input(), areas: [{ ...SCHEDULED, cases: geth }] });
    expect(reasonOf(pr.unrunnable, "S1")).toBe("its scheduling requirements hold back every binding; the nightly lifts them");
  });

  it("applies on every PR-type profile, and is lifted only where the profile says so", () => {
    for (const id of ["pr", "push", "manual"] as const) expect(PROFILES[id].eligible, id).not.toHaveProperty("schedulingRequirements", false);
    expect(PROFILES.nightly.eligible.schedulingRequirements).toBe(false);
  });
});

describe("network shards", () => {
  it("runs a group at stage pr in a shard of its own, with its peers, holding only bindings that include it", () => {
    for (const [network, proof] of Object.entries({ besu1: "qbft", hiero1: "hiero", eth1: "ethereum" })) {
      expect(getNetworkDef(network).facts.proof, network).toBe(proof);
    }
    const plan = planProfile(PROFILES.pr, clpr({ sharding: ethGroup("pr") }));
    expect(ids(plan.shards)).toEqual(["primary", "eth"]);
    const eth = shard(plan, "eth");
    expect(eth.networks).toEqual(["besu1", "hiero1", "eth1"]);
    expect(instanceIds(eth)).toContain("direct-pair(besu1,eth1)");
    expect(eth.instances.every((i) => i.instance.networks.includes("eth1"))).toBe(true);
    expect(eth.executions.every((e) => Object.values(e.binding.roles).includes("eth1"))).toBe(true);
    expect(executionsOf(eth, "P5").length).toBeGreaterThan(0);
    expect(reasonOf(plan.unrunnable, "P5")).toBeUndefined();
  });

  it("runs a group at stage nightly of a kind the nightly primary holds in a network shard of its own, not on pull requests", () => {
    expect(getNetworkDef("besu3").type).toBe("besu");
    const sharding: ProductSharding = { groups: [{ id: "rot", networks: ["besu3"], stage: "nightly" }], peers: SHARDING.clpr.peers };
    expect(ids(planProfile(PROFILES.pr, clpr({ sharding })).shards)).toEqual(["primary"]);
    const nightly = planProfile(PROFILES.nightly, clpr({ sharding }));
    expect(ids(nightly.shards)).toEqual(["nightly-primary", "rot", "besu2"]);
    expect(shard(nightly, "rot").networks).toEqual(["besu1", "hiero1", "besu3"]);
  });

  describe("equivalence across shards", () => {
    // N1's result depends only on a's vm, so its bindings are equivalent wherever a's vm agrees.
    const NARROW = parseAreaFile(
      `---
area: clpr/narrow
owner: t
defaults:
  roles:
    a: { requires: [role:clpr/endpoint] }
    b: { requires: [role:clpr/endpoint] }
  routes:
    - { name: there, from: a, to: b }
  distinct: [[a, b]]
---
# Narrow

## Cases
` + section("N1", { tags: "[class:happy, probe]", varies: "[a.vm]", varyReason: `"only a's vm decides it"` }),
      "docs/test-catalog/clpr/narrow.md",
      "clpr",
    );
    const narrow = (product: Partial<PlannerProduct>): PlannerInput => ({
      ...clpr(product),
      areas: [NARROW],
      titles: [title(PAIR_FILE, "N1")],
      bindings: [{ ...boundFile(PAIR_FILE), areas: ["clpr/narrow"] }],
    });
    const vmOf = (network: string) => getNetworkDef(network).facts.vm;

    it("drops a network shard's execution whose signature an earlier shard runs; the primary keeps everything", () => {
      expect(["besu1", "besu2", "hiero1", "eth1"].map(vmOf)).toEqual(["evm/besu", "evm/besu", "evm/hiero", "evm/geth"]);
      const plan = planProfile(PROFILES.pr, narrow({ sharding: ethGroup("pr") }));
      expect(executionsOf(shard(plan, "primary"), "N1")).toEqual(["a=besu1 b=hiero1", "a=hiero1 b=besu1"]);
      // a=besu1 b=eth1 and a=hiero1 b=eth1 are equivalent to what the primary runs, so only a Geth a is left.
      expect(executionsOf(shard(plan, "eth"), "N1")).toEqual(["a=eth1 b=besu1"]);
    });

    it("leaves a probe slice its equivalent executions: it exists to run on the edited network", () => {
      const plan = planProfile(PROFILES.pr, narrow({ sharding: { groups: [], peers: SHARDING.clpr.peers } }), { edited: ["eth1"] });
      expect(executionsOf(shard(plan, "eth1-probe"), "N1").map((key) => vmOf(key.split(" ")[0].slice("a=".length)))).toEqual(
        expect.arrayContaining(["evm/besu", "evm/hiero", "evm/geth"]),
      );
    });
  });

  it("gives a network --bind names its group's shard when no shard holds it", () => {
    const plan = planProfile(PROFILES.manual, clpr(), { bind: { a: "eth1" } });
    expect(ids(plan.shards)).toEqual(["primary", "eth"]);
    expect(shard(plan, "eth").reason).toBe("--bind names eth1: eth1, with besu1, hiero1 from the primary");
    expect(plan.shards.flatMap((s) => s.executions).every((e) => e.binding.roles.a === "eth1")).toBe(true);
  });
});

describe("the nightly primary", () => {
  const nightly = planProfile(PROFILES.nightly, clpr({ sharding: ungrouped("clpr") }));

  it("holds one network of each kind, under its own id, with the default presets it holds every network of", () => {
    expect(ids(nightly.shards)).toEqual(["nightly-primary", "besu2"]);
    const primary = shard(nightly, "nightly-primary");
    expect(primary.networks).toEqual(["besu1", "hiero1"]);
    expect(ids(primary.presets)).toEqual(["bh"]);
    expect(instanceIds(primary)).toEqual(["direct-pair(besu1,hiero1)"]);
  });

  it("runs a default preset's network it leaves out in a network shard, with that preset's curated instances and suites", () => {
    const besu2 = shard(nightly, "besu2");
    expect(besu2.networks).toEqual(["besu1", "besu2", "hiero1"]);
    expect(ids(besu2.presets)).toEqual(["bb"]);
    expect(instanceIds(besu2)).toEqual(["direct-pair(besu1,besu2)", "direct-pair(besu2,hiero1)", "parallel-connections(besu1,besu2)"]);
    expect(besu2.suites.gating).toEqual(["pair", "opt-in"]);
  });

  it("takes in a group at its stage of a kind it lacks, which then gets no network shard", () => {
    expect(getNetworkDef("eth1").type).toBe("eth");
    const plan = planProfile(PROFILES.nightly, clpr({ sharding: ethGroup("nightly") }));
    expect(ids(plan.shards)).toEqual(["nightly-primary", "besu2"]);
    expect(shard(plan, "nightly-primary").networks).toEqual(["besu1", "hiero1", "eth1"]);
  });

  it("passes the plan-time check while the plan runs every execution of the pull request's primary, or one equivalent to it", () => {
    expect(nightly.primaryGaps).toEqual([]);
    expect(planProfile(PROFILES.pr, clpr()).primaryGaps).toBeUndefined();
  });

  it("fails it on an execution of the pull request's primary that no shard runs", () => {
    // No peers: besu2's shard holds besu2 alone, so nothing runs besu1↔besu2.
    const plan = planProfile(PROFILES.nightly, clpr({ sharding: { groups: [], peers: () => [] } }));
    expect(plan.primaryGaps!.map((g) => g.case.id)).toContain("P1");
    expect(plan.primaryGaps!.find((g) => g.case.id === "P1")!.reason).toBe(
      "the primary of a pull request runs it on {a=besu1 b=besu2}, and no shard runs it or one equivalent to it",
    );
    expect(renderPlanMarkdown(plan, uncoveredValues(plan))).toContain("of the pull request's primary:");
  });

  it("is the primary again when the run selects its presets", () => {
    expect(ids(planProfile(PROFILES.nightly, clpr({ sharding: ungrouped("clpr") }), { scenarios: ["bb"] }).shards)).toEqual(["primary"]);
  });
});

describe("the run's inputs", () => {
  const planned = (plan: Plan) => [...new Set(plan.shards.flatMap((s) => s.executions.map((e) => e.case.id)))];

  it("picks cases by ID, glob, area and tag", () => {
    expect(planned(planProfile(PROFILES.manual, clpr(), { cases: ["P1"] }))).toEqual(["P1"]);
    expect(planned(planProfile(PROFILES.manual, clpr(), { cases: ["P*"] }))).toEqual(["P1", "P2", "P3", "P7", "P10"]);
    expect(planned(planProfile(PROFILES.manual, clpr(), { cases: ["area:clpr"] }))).toEqual(["P1", "P2", "P3", "P7", "P10"]);
    expect(planned(planProfile(PROFILES.manual, clpr(), { cases: ["tag:class:stress"] }))).toEqual(["P2"]);
  });

  it("runs a picked case whatever its tags and phase", () => {
    const plan = planProfile(PROFILES.pr, clpr(), { cases: ["P2", "P3", "P10"] });
    expect(planned(plan)).toEqual(["P2", "P3", "P10"]);
    expect(plan.excluded).toEqual([]);
    expect(shard(plan, "primary").executions[0].reason).toContain("picked by --cases");
  });

  it("names a picked case that isn't implemented, and refuses inputs that can pick nothing", () => {
    expect(reasonOf(planProfile(PROFILES.manual, clpr(), { cases: ["P4"] }).unrunnable, "P4")).toBe("it is proposed, not implemented");
    expect(() => planProfile(PROFILES.manual, clpr(), { cases: ["Q1"] })).toThrow('--cases: "Q1" picks no case of clpr');
    expect(() => planProfile(PROFILES.manual, clpr(), { bind: { source: "besu1" } })).toThrow('--bind: no case of clpr has a role "source"');
    expect(() => planProfile(PROFILES.manual, clpr(), { bind: { a: "nope" } })).toThrow('Unknown network id "nope"');
  });

  it("keeps only the bindings --bind pins", () => {
    const plan = planProfile(PROFILES.manual, clpr(), { cases: ["P1"], bind: { a: "besu2" } });
    expect(executionsOf(shard(plan, "primary"), "P1")).toEqual(["a=besu2 b=besu1"]);
    const missed = planProfile(PROFILES.manual, clpr(), { cases: ["P1"], bind: { a: "besu2", b: "hiero1" } });
    expect(reasonOf(missed.unrunnable, "P1")).toBe("no binding matches --bind a=besu2,b=hiero1");
  });
});

describe("cases that build on an earlier one", () => {
  // B2 uses what B1 leaves on its binding; B1's result depends only on a's vm, so it has fewer distinct bindings.
  // B4 builds on B3, which pr leaves out by its tag. C3 builds on C1 where a is Hiero and on C2 where a is Besu.
  // D2 builds on D1, which needs a Geth a.
  const CHAIN = parseAreaFile(
    `---
area: clpr/chain
owner: t
defaults:
  roles:
    a: { requires: [role:clpr/endpoint] }
    b: { requires: [role:clpr/endpoint] }
  routes:
    - { name: there, from: a, to: b }
  distinct: [[a, b]]
---
# Chain

## Cases
` +
      [
        section("B1", { varies: "[a.vm]", varyReason: `"only a's vm decides it"` }),
        section("B2", { buildsOn: "[B1]" }),
        section("B3", { tags: "[class:stress]" }),
        section("B4", { buildsOn: "[B3]" }),
        section("C1", { roles: "{ a: { requires: [role:clpr/endpoint, vm:evm/hiero] }, b: { requires: [role:clpr/endpoint] } }" }),
        section("C2", { roles: "{ a: { requires: [role:clpr/endpoint, vm:evm/besu] }, b: { requires: [role:clpr/endpoint] } }" }),
        section("C3", { buildsOn: "[C1, C2]" }),
        section("D1", { roles: "{ a: { requires: [role:clpr/endpoint, vm:evm/geth] }, b: { requires: [role:clpr/endpoint] } }" }),
        section("D2", { buildsOn: "[D1]" }),
      ].join(""),
    "docs/test-catalog/clpr/chain.md",
    "clpr",
  );
  const chain = (product: Partial<PlannerProduct> = {}): PlannerInput => ({
    ...clpr(product),
    areas: [CHAIN],
    titles: CHAIN.cases.map((c) => title(PAIR_FILE, c.id)),
    bindings: [{ ...boundFile(PAIR_FILE), areas: ["clpr/chain"] }],
  });
  /** Whether each shard runs `earlier` on every binding it runs `later` on. */
  const alongside = (plan: Plan, later: string, earlier: string) =>
    plan.shards.every((s) => executionsOf(s, later).every((key) => executionsOf(s, earlier).includes(key)));

  it("runs the earlier case where a network shard would drop it as equivalent to an earlier shard's", () => {
    const plan = planProfile(PROFILES.pr, chain({ sharding: ethGroup("pr") }));
    const eth = shard(plan, "eth");
    expect(executionsOf(eth, "B2")).toContain("a=besu1 b=eth1");
    expect(executionsOf(eth, "B1")).toContain("a=besu1 b=eth1");
    expect(alongside(plan, "B2", "B1")).toBe(true);
    const added = eth.executions.find((e) => e.case.id === "B1" && bindingKey(e.binding.roles) === "a=besu1 b=eth1")!;
    expect(added.reason).toContain("B2 builds on it");
    expect(missingEarlierCases(plan)).toEqual([]);
  });

  it("adds the earlier case to a narrowing that picks only the later one, on the later one's bindings only", () => {
    const plan = planProfile(PROFILES.manual, chain(), { cases: ["B2"] });
    const primary = shard(plan, "primary");
    expect(executionsOf(primary, "B1")).toEqual(executionsOf(primary, "B2"));
    expect(plan.eligible.map((c) => c.id)).toEqual(["B2"]);
  });

  it("runs an earlier case the profile leaves out, where its later case runs", () => {
    const plan = planProfile(PROFILES.pr, chain());
    expect(executionsOf(shard(plan, "primary"), "B4").length).toBeGreaterThan(0);
    expect(alongside(plan, "B4", "B3")).toBe(true);
    expect(PROFILES.pr.eligible.excludeTags).toContain("class:stress");
    expect(shard(plan, "primary").executions.filter((e) => e.case.id === "B3").every((e) => e.reason.includes("B4 builds on it"))).toBe(true);
    expect(plan.excluded.map((n) => n.case.id)).not.toContain("B3");
  });

  it("adds, of the cases a later one builds on, those that bind on each of its bindings", () => {
    const plan = planProfile(PROFILES.manual, chain(), { cases: ["C3"] });
    const primary = shard(plan, "primary");
    const onA = (keys: string[], network: string) => keys.filter((key) => key.startsWith(`a=${network} `));
    expect(executionsOf(primary, "C1")).toEqual(onA(executionsOf(primary, "C3"), "hiero1"));
    expect(executionsOf(primary, "C2")).toEqual([...onA(executionsOf(primary, "C3"), "besu1"), ...onA(executionsOf(primary, "C3"), "besu2")]);
  });

  it("doesn't run a later case where none of the cases it builds on binds", () => {
    const plan = planProfile(PROFILES.pr, chain({ sharding: ungrouped("clpr") }));
    expect(plan.shards.flatMap((s) => executionsOf(s, "D2"))).toEqual([]);
    expect(reasonOf(plan.unrunnable, "D2")).toBe("none of the cases it builds on (D1) binds where it does");
    expect(missingEarlierCases(plan)).toEqual([]);
  });
});

describe("a plan", () => {
  afterEach(() => vi.useRealTimers());

  it("depends on nothing but the catalog, the profile and the inputs", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const first = toPlanFile(planProfile(PROFILES.pr, clpr()));
    vi.setSystemTime(new Date("2031-06-15T12:34:56Z"));
    expect(toPlanFile(planProfile(PROFILES.pr, clpr()))).toEqual(first);
  });

  it("plans a push as a pull request", () => {
    expect({ ...toPlanFile(planProfile(PROFILES.push, clpr())), profile: "pr" }).toEqual(toPlanFile(planProfile(PROFILES.pr, clpr())));
  });

  it("is a plan file a run reads its shard from", () => {
    const plan = planProfile(PROFILES.nightly, clpr());
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "planner-")), "plan.json");
    fs.writeFileSync(file, JSON.stringify(PlanFileSchema.parse(toPlanFile(plan))));
    const besu2 = readPlanShard(file, "besu2");
    expect(besu2.instances?.map((i) => i.id)).toEqual(instanceIds(shard(plan, "besu2")));
    const pair = besu2.instances!.find((i) => i.id === "direct-pair(besu2,hiero1)")!;
    expect(pair.networks).toEqual(["besu2", "hiero1"]);
    expect(pair.connections.map((c) => c.endpoints)).toEqual([["besu2", "hiero1"]]);
    expect(besu2.presets).toEqual(["bb"]);
    expect(besu2.suites).toEqual({ gating: ["pair", "opt-in"], nonGating: [] });
    const executions = filePlan(besu2).executions(PINGPONG);
    expect(executions.filter((e) => e.case === "P1").map((e) => bindingKey(e.roles))).toEqual(executionsOf(shard(plan, "besu2"), "P1"));
    expect(JSON.parse(fs.readFileSync(file, "utf8")).unrunnable.map((u: { case: string }) => u.case)).toEqual(plan.unrunnable.map((u) => u.case.id));
  });

  it("summarizes and explains itself", () => {
    const plan = planProfile(PROFILES.pr, clpr());
    expect(summarizePlan(plan)).toBe(`pr (clpr): 1 shard · ${shard(plan, "primary").executions.length} executions · 4 can't run anywhere`);
    const text = renderPlan(plan, { explain: true });
    expect(text).toContain(`    ${PAIR_FILE} (suite pair, phase main)`);
    expect(text).toContain("      P1  {a=besu1 b=hiero1}  on direct-pair(besu1,hiero1)");
    expect(text).toContain("  tag class:stress: P2");
    expect(renderPlan(plan)).not.toContain(PAIR_FILE);
  });
});

/** A test file bound to the catalog with `bindCases`. */
const boundFile = (file: string): BindingScan => ({ file, migrated: true, areas: ["clpr/pingpong"], problems: [], facets: [] });

describe("the suites a shard runs", () => {
  it("runs the presets' suites when no file is bound, in their order, gating as each preset does", () => {
    const presets = [...CLPR_PRESETS, clprPreset("known", ["besu1", "hiero1"], { suites: ["loose"], gating: false })];
    const suites = { ...CLPR_SUITES, loose: { files: [LOOSE_FILE], phase: "main" } };
    const plan = planProfile(PROFILES.pr, clpr({ presets, suites }));
    // opt-in's case is left out of pr, but an unbound file binds its tests itself, so its preset still runs it.
    expect(shard(plan, "primary").suites).toEqual({ gating: ["pair", "opt-in"], nonGating: ["loose"] });
  });

  it("runs a bound file only where the shard holds one of its cases, gating when one of those executions gates", () => {
    const bindings = [boundFile(PAIR_FILE), boundFile(OPT_IN_FILE)];
    const pr = planProfile(PROFILES.pr, { ...clpr(), bindings });
    expect(shard(pr, "primary").suites).toEqual({ gating: ["pair"], nonGating: [] });
    const weekly = planProfile(EVERY_CASE, { ...clpr(), bindings });
    expect(shard(weekly, "primary").suites).toEqual({ gating: ["pair", "opt-in"], nonGating: [] });
    const pinnedOnly = planProfile(PROFILES.pr, { ...clpr(), bindings }, { cases: ["P7"] });
    expect(shard(pinnedOnly, "primary").suites).toEqual({ gating: [], nonGating: ["pair"] });
    // A known issue never gates: its file runs non-gating, after the gating suites.
    const knownIssueOnly = planProfile(PROFILES.pr, { ...clpr(), bindings }, { cases: ["P10"] });
    expect(shard(knownIssueOnly, "primary").suites).toEqual({ gating: [], nonGating: ["pair"] });
  });

  it("runs only bound files in a network shard, which holds no preset", () => {
    const plan = planProfile(PROFILES.pr, { ...clpr({ sharding: ethGroup("pr") }), bindings: [boundFile(PAIR_FILE)] });
    expect(shard(plan, "eth").presets).toEqual([]);
    expect(shard(plan, "eth").suites).toEqual({ gating: ["pair"], nonGating: [] });
    expect(shard(planProfile(PROFILES.pr, clpr({ sharding: ethGroup("pr") })), "eth").suites).toEqual({ gating: [], nonGating: [] });
  });
});

describe("speed shards", () => {
  const bindings = [boundFile(PAIR_FILE), boundFile(OPT_IN_FILE)];
  /** CLPR's sharding, with the opt-in phase (the fixture suite `opt-in`) split off as `late`, and `groups`. */
  const late = (groups: ProductSharding["groups"] = []): ProductSharding => ({
    groups,
    peers: SHARDING.clpr.peers,
    speed: [{ id: "late", phases: ["opt-in"], reason: "it runs long" }],
  });
  const keys = (s: PlannedShard) => s.executions.map((e) => `${e.case.id} ${bindingKey(e.binding.roles)}`);

  it("split a shard's phases off onto a shard of their own, with the executions of their suites' files", () => {
    const whole = shard(planProfile(EVERY_CASE, { ...clpr(), bindings }), "primary");
    const plan = planProfile(EVERY_CASE, { ...clpr({ sharding: late() }), bindings });
    expect(ids(plan.shards)).toEqual(["primary", "primary-late"]);
    const [rest, split] = [shard(plan, "primary"), shard(plan, "primary-late")];
    expect(rest.suites).toEqual({ gating: ["pair"], nonGating: [] });
    expect(split.suites).toEqual({ gating: ["opt-in"], nonGating: [] });
    expect(new Set(split.executions.map((e) => e.case.id))).toEqual(new Set(["P3"]));
    expect(split.executions.every((e) => e.files.every((file) => file === OPT_IN_FILE))).toBe(true);
    expect([...keys(rest), ...keys(split)].sort()).toEqual(keys(whole).sort());
    for (const part of [rest, split]) {
      expect(part.speedOf).toBe("primary");
      expect(part.networks).toEqual(whole.networks);
      expect(instanceIds(part)).toEqual(instanceIds(whole));
      expect(ids(part.presets)).toEqual(ids(whole.presets));
    }
    expect(split.reason).toBe(`${whole.reason}; phase opt-in, split off primary for speed: it runs long`);
    expect(rest.reason).toBe(`${whole.reason}; phase opt-in runs in primary-late`);
  });

  it("leave the rest every execution they don't take, those of a file no suite of the shard runs included", () => {
    // `loose` is in no preset, and its file isn't bound, so the primary plans P8 but runs no suite of it.
    const suites = { ...CLPR_SUITES, loose: { files: [LOOSE_FILE], phase: "main" } };
    const whole = planProfile(EVERY_CASE, clpr({ suites, sharding: { groups: [], peers: SHARDING.clpr.peers } }));
    const split = planProfile(EVERY_CASE, clpr({ suites, sharding: late() }));
    expect(executionsOf(shard(whole, "primary"), "P8").length).toBeGreaterThan(0);
    expect(shard(split, "primary").suites.gating).not.toContain("loose");
    expect(executionsOf(shard(split, "primary"), "P8")).toEqual(executionsOf(shard(whole, "primary"), "P8"));
    expect([...keys(shard(split, "primary")), ...keys(shard(split, "primary-late"))].sort()).toEqual(keys(shard(whole, "primary")).sort());
    expect(split.unbound).toBe(whole.unbound);
  });

  it("don't split a shard that runs none of their phases, or only theirs", () => {
    const pr = planProfile(PROFILES.pr, { ...clpr({ sharding: late() }), bindings });
    expect(ids(pr.shards)).toEqual(["primary"]);
    expect(shard(pr, "primary").speedOf).toBeUndefined();
    const onlyLate = planProfile(EVERY_CASE, { ...clpr({ sharding: late() }), bindings }, { cases: ["P3"] });
    expect(ids(onlyLate.shards)).toEqual(["primary"]);
    expect(shard(onlyLate, "primary").suites).toEqual({ gating: ["opt-in"], nonGating: [] });
  });

  it("split a network shard the same way, and never a probe slice", () => {
    // Picked, P3 runs in a pull request's shards whatever its phase.
    const eth = late([{ id: "eth", networks: ["eth1"], stage: "pr" }]);
    const plan = planProfile(PROFILES.pr, { ...clpr({ sharding: eth }), bindings }, { cases: ["P1", "P3"] });
    expect(ids(plan.shards)).toEqual(["primary", "primary-late", "eth", "eth-late"]);
    expect(shard(plan, "eth-late").speedOf).toBe("eth");

    const probe = planProfile(PROFILES.pr, { ...clpr({ sharding: late() }), bindings }, { cases: ["P1", "P3"], edited: ["eth1"] });
    expect(ids(probe.shards)).toEqual(["primary", "primary-late", "eth1-probe"]);
    expect(shard(probe, "eth1-probe").suites).toEqual({ gating: ["pair", "opt-in"], nonGating: [] });
  });

  it("are in the plan file, each naming the shard it was split off", () => {
    const plan = planProfile(EVERY_CASE, { ...clpr({ sharding: late() }), bindings });
    const file = PlanFileSchema.parse(JSON.parse(JSON.stringify(toPlanFile(plan))));
    expect(file.shards.map((s) => [s.id, s.speedOf])).toEqual([
      ["primary", "primary"],
      ["primary-late", "primary"],
    ]);
    expect(toPlanFile(planProfile(PROFILES.pr, clpr())).shards[0]).not.toHaveProperty("speedOf");
    expect(renderPlanMarkdown(plan, [])).toContain("| `primary-late` (speed shard of `primary`) |");
  });
});

describe("the presets a run selects", () => {
  it("builds the primary shard from them instead of the default set, and so narrows the plan", () => {
    const plan = planProfile(PROFILES.manual, clpr(), { scenarios: ["be"] });
    const primary = shard(plan, "primary");
    expect(primary.reason).toBe("the selected presets: be");
    expect(primary.networks).toEqual(["besu1", "eth1"]);
    expect(primary.presets.map((p) => p.id)).toEqual(["be"]);
    expect(executionsOf(primary, "P5")).toContain("a=eth1 b=besu1");
    expect(primary.executions.every((e) => Object.values(e.binding.roles).every((network) => ["besu1", "eth1"].includes(network)))).toBe(true);
    expect(renderPlan(plan)).toContain("presets     be");
  });

  it("refuses an id the product has no preset for", () => {
    expect(() => planProfile(PROFILES.manual, clpr(), { scenarios: ["nope"] })).toThrow("Unknown scenario id(s): nope");
  });
});

describe("product scoping", () => {
  const impact: ImpactMap = {
    repo: "fixture",
    products: ["clpr"],
    rules: [
      { paths: ["**/*.md"], products: [], scope: "none", reason: "prose" },
      { paths: ["clpr/**"], products: ["clpr"], scope: "none", reason: "CLPR's" },
      { paths: ["other/**"], products: [], scope: "none", reason: "no run's" },
    ],
  };

  it("plans no shard when no changed path affects the product, and says why", () => {
    const plan = planProfile(PROFILES.pr, { ...clpr(), impact }, { changed: ["other/test/x.test.ts", "README.md"] });
    expect(plan.shards).toEqual([]);
    expect(plan.skipped).toBe("the diff doesn't affect clpr");
    expect(summarizePlan(plan)).toBe("pr (clpr): 0 shards · 0 executions · 0 can't run anywhere — the diff doesn't affect clpr");
    expect(renderPlan(plan)).toContain("scoped by the diff: 2 changed paths, 0 affecting clpr");
    expect(renderPlan(plan)).toContain("other/test/x.test.ts");
    expect(uncoveredValues(plan)).toEqual([]);

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "planner-")), "plan.json");
    fs.writeFileSync(file, JSON.stringify(PlanFileSchema.parse(toPlanFile(plan))));
    expect(readPlanFile(file)).toMatchObject({ skipped: "the diff doesn't affect clpr", shards: [] });
    expect(() => readPlanShard(file)).toThrow(`E2E_PLAN=${file} runs nothing: the diff doesn't affect clpr`);
  });

  it("plans in full when a changed path affects the product, or no rule matches it", () => {
    const full = toPlanFile(planProfile(PROFILES.pr, clpr()));
    for (const changed of [["clpr/lib/x.ts"], ["shared/lib/x.ts"], ["README.md", "clpr/test/a.test.ts"]]) {
      const plan = planProfile(PROFILES.pr, { ...clpr(), impact }, { changed });
      expect(plan.skipped, changed.join(" ")).toBeUndefined();
      expect(toPlanFile(plan)).toEqual(full);
    }
    const unmatched = planProfile(PROFILES.pr, { ...clpr(), impact }, { changed: ["shared/lib/x.ts"] });
    expect(renderPlan(unmatched)).toContain("no rule matches, so every product (clpr): shared/lib/x.ts");
  });

  it("plans no shard for an empty change", () => {
    expect(planProfile(PROFILES.pr, { ...clpr(), impact }, { changed: [] }).skipped).toBe("the diff doesn't affect clpr");
  });
});

describe("a plan as a job summary", () => {
  it("shows the shards, what can't run, and the plan-time check", () => {
    const plan = planProfile(PROFILES.pr, clpr());
    const text = renderPlanMarkdown(plan, uncoveredValues(plan));
    expect(text).toContain(`### Plan: ${summarizePlan(plan)}`);
    expect(text).toContain("| `primary` | besu1, besu2, hiero1 | `direct-pair(besu1,hiero1)`, `direct-pair(besu1,besu2)`, `parallel-connections(besu1,besu2)` | gating pair, opt-in |");
    expect(text).toContain("<details><summary>Can't run anywhere (4)</summary>");
    expect(text).toContain("| P5 | no shard provides vm:evm/geth |");
    expect(text).toContain("Plan-time check: passed.");
    expect(renderPlanMarkdown(plan, undefined)).toContain("Plan-time check: skipped, the inputs narrow the plan.");
  });

  it("says a skipped plan starts no cluster", () => {
    const plan = planProfile(PROFILES.pr, clpr(), { changed: ["docs/notes.md"] });
    expect(renderPlanMarkdown(plan, [])).toContain("No shard: the diff doesn't affect clpr, so this run starts no cluster.");
  });
});


describe("probe slices", () => {
  const bound = (input: PlannerInput): PlannerInput => ({ ...input, bindings: [boundFile(PAIR_FILE)] });
  /** CLPR with no network groups, so every network outside the primary is at manual and has a probe slice. */
  const onboarding = (product: Partial<PlannerProduct> = {}) => clpr({ sharding: { groups: [], peers: SHARDING.clpr.peers }, ...product });

  it("runs the probe cases on a network the change edits that no shard holds, in a shard of its own", () => {
    // P3, the other probe case, is in the opt-in phase, which pr leaves out.
    expect(PINGPONG.cases.filter((c) => c.tags.includes("probe")).map((c) => c.id)).toEqual(["P1", "P3"]);
    const plan = planProfile(PROFILES.pr, bound(onboarding()), { edited: ["eth1"] });
    expect(ids(plan.shards)).toEqual(["primary", "eth1-probe"]);
    const slice = shard(plan, "eth1-probe");
    expect(slice.reason).toBe("the change adds or edits eth1's catalog entry, so its probe slice runs (the cases tagged probe): eth1, with besu1, hiero1 from the primary");
    expect(slice.slice).toBe("probe");
    expect(new Set(slice.executions.map((e) => e.case.id))).toEqual(new Set(["P1"]));
    expect(slice.executions.every((e) => Object.values(e.binding.roles).includes("eth1"))).toBe(true);
    expect(slice.suites).toEqual({ gating: ["pair"], nonGating: [] });
    expect(plan.slices).toEqual([{ network: "eth1", shard: "eth1-probe", note: `its probe slice runs in shard eth1-probe: ${slice.executions.length} executions of P1` }]);
    // It adds to the plan: the primary is the plan without the change.
    expect(shard(plan, "primary").executions).toEqual(shard(planProfile(PROFILES.pr, bound(onboarding())), "primary").executions);
  });

  it("adds nothing for a network a shard already holds, and says which", () => {
    const primary = planProfile(PROFILES.pr, bound(clpr()), { edited: ["besu2"] });
    expect(ids(primary.shards)).toEqual(["primary"]);
    expect(primary.slices).toEqual([{ network: "besu2", note: "shard primary runs every case on it already" }]);

    const atPr = planProfile(PROFILES.pr, bound(clpr({ sharding: ethGroup("pr") })), { edited: ["eth1"] });
    expect(ids(atPr.shards)).toEqual(["primary", "eth"]);
    expect(atPr.slices).toEqual([{ network: "eth1", note: "shard eth runs every case on it already" }]);

    const rot: ProductSharding = { groups: [{ id: "rot", networks: ["besu3", "besu4"], stage: "manual" }], peers: SHARDING.clpr.peers };
    const both = planProfile(PROFILES.pr, bound(clpr({ sharding: rot })), { edited: ["besu3", "besu4"] });
    expect(ids(both.shards)).toEqual(["primary", "rot-probe"]);
    expect(both.slices?.[1]).toEqual({ network: "besu4", note: "its group's probe slice, shard rot-probe, runs on it" });
  });

  it("names the probe cases it holds that a network shard can't run, their files not bound yet", () => {
    // The nightly, with P3's opt-in phase in.
    const everyPhase: RunProfile = { ...PROFILES.nightly, eligible: { ...PROFILES.nightly.eligible, excludePhases: [] } };
    const nightly = planProfile(everyPhase, bound(onboarding()), { edited: ["eth1"] });
    const slice = shard(nightly, "eth1-probe");
    expect(new Set(slice.executions.map((e) => e.case.id))).toEqual(new Set(["P1", "P3"]));
    expect(slice.suites).toEqual({ gating: ["pair"], nonGating: [] });
    expect(nightly.slices?.[0].note).toMatch(/^its probe slice runs in shard eth1-probe: \d+ executions of P1, P3 \(P3 in test files not bound to the catalog yet, which a network shard doesn't run\)$/);
  });

  it("drops a slice that would run nothing, and says why", () => {
    const unbound = planProfile(PROFILES.pr, onboarding(), { edited: ["eth1"] });
    expect(ids(unbound.shards)).toEqual(["primary"]);
    expect(unbound.slices?.[0].note).toBe(
      "no probe slice: its probe cases (P1) are in test files not bound to the catalog yet, which a network shard doesn't run",
    );
    expect(unbound.unbound).toBe(planProfile(PROFILES.pr, clpr()).unbound);

    const wiring: ProductWiring = { pair: (a, b) => (a === "eth1" || b === "eth1" ? { unwired: "no wiring" } : "primitives"), describe: () => [] };
    const unwired = planProfile(PROFILES.pr, bound(onboarding({ wiring })), { edited: ["eth1"] });
    expect(ids(unwired.shards)).toEqual(["primary"]);
    expect(unwired.slices?.[0].note).toMatch(/^no probe slice: clpr wires no instance with it \(not wired: besu1↔eth1: no wiring; /);

  });

  it("runs no probe slice on a network at stage off, and says why, while --bind still reaches it", () => {
    expect(SHARDING.clpr.groups.find((g) => g.networks.includes("besu4"))?.stage).toBe("off");
    const plan = planProfile(PROFILES.pr, bound(clpr()), { edited: ["besu4"] });
    expect(ids(plan.shards)).toEqual(["primary"]);
    expect(plan.slices).toEqual([{ network: "besu4", note: "no probe slice: it is at stage off, which only a run that binds it with --bind reaches" }]);
    expect(ids(planProfile(PROFILES.manual, bound(clpr()), { bind: { a: "besu4" } }).shards)).toEqual(["primary", "qbftcm"]);
    // The groups already on the nightly (eth, qbftrot) add their own shards; leave them out, so besu4's off group is
    // seen adding none.
    const offOnly = { groups: SHARDING.clpr.groups.filter((g) => g.stage !== "nightly"), peers: SHARDING.clpr.peers };
    expect(ids(planProfile(PROFILES.nightly, bound(clpr({ sharding: offOnly }))).shards)).toEqual(ids(planProfile(PROFILES.nightly, bound(onboarding())).shards));
  });

  it("shows what the change runs on each edited network", () => {
    const plan = planProfile(PROFILES.pr, bound(onboarding()), { edited: ["eth1", "besu1"] });
    expect(renderPlan(plan)).toContain("  the change edits besu1's catalog entry: shard primary runs every case on it already");
    expect(renderPlanMarkdown(plan, [])).toContain("- eth1: its probe slice runs in shard eth1-probe:");
    expect(planProfile(PROFILES.pr, clpr()).slices).toBeUndefined();
  });
});

describe("focus", () => {
  // The default CLPR groups: besu4 at off, besu3 and eth1 at nightly, so below pr.
  const bound = (input: PlannerInput): PlannerInput => ({ ...input, bindings: [boundFile(PAIR_FILE)] });
  const base = planProfile(PROFILES.pr, bound(clpr()));
  /** CLPR's groups with eth1 at stage off. */
  const ethOff: ProductSharding = { ...SHARDING.clpr, groups: SHARDING.clpr.groups.map((g) => (g.id === "eth" ? { ...g, stage: "off" } : g)) };

  it("leaves this repo's change and a plan without focus as they were", () => {
    const plan = planProfile(PROFILES.pr, bound(clpr()), { changed: ["shared/lib/x.ts"] });
    expect(toPlanFile(plan)).toEqual(toPlanFile(base));
    expect(plan.focus).toBeUndefined();
    expect(plan.unsatisfiable).toBeUndefined();
  });

  it("plans a sibling's baseline whatever it changed, and nothing for a product its map doesn't list", () => {
    const docs = planProfile(PROFILES.pr, bound(clpr()), { repo: "clpr-smart-contracts", changed: [] });
    expect(docs.skipped).toBeUndefined();
    expect(ids(docs.shards)).toEqual(ids(base.shards));
    const impact: ImpactMap = { repo: "other-only", products: [], rules: [] };
    const skipped = planProfile(PROFILES.pr, { ...bound(clpr()), impact }, { repo: "other-only", changed: ["src/x.sol"] });
    expect(skipped.skipped).toBe("other-only's impact map doesn't list clpr");
  });

  it("adds the probe slice of each network below pr for an unmapped path, never its full shard (decision 10)", () => {
    const plan = planProfile(PROFILES.pr, bound(clpr()), { repo: "clpr-smart-contracts", changed: ["src/New.sol"] });
    expect(ids(plan.shards)).toEqual(["primary", "qbftrot-probe", "eth-probe"]);
    expect(plan.shards.slice(1).every((s) => s.slice === "probe")).toBe(true);
    expect(plan.focus).toEqual([{ value: "shared", from: ["src/New.sol"], shards: ids(plan.shards), note: "adds qbftrot-probe, eth-probe" }]);
    expect(plan.unsatisfiable).toEqual([]);
    // A probe slice's values are its full shard's to exercise, on the nightly: no plan-time gap.
    expect(uncoveredValues(plan)).toEqual([]);
  });

  it("adds the network shard of a network at pr that the profile doesn't hold", () => {
    const sharding: ProductSharding = { ...SHARDING.clpr, groups: SHARDING.clpr.groups.map((g) => (g.id === "eth" ? { ...g, stage: "pr" } : g)) };
    const noShards = { ...PROFILES.pr, shards: {} };
    const plan = planProfile(noShards, bound(clpr({ sharding })), { focus: ["prover:ethereum"] });
    expect(ids(plan.shards)).toEqual(["primary", "eth"]);
    expect(shard(plan, "eth").slice).toBeUndefined();
  });

  it("adds only the probe slice of the network that provides a specific value below pr", () => {
    const plan = planProfile(PROFILES.pr, bound(clpr()), { focus: ["prover:ethereum"] });
    expect(ids(plan.shards)).toEqual(["primary", "eth-probe"]);
    expect(shard(plan, "eth-probe").reason).toMatch(/^focus: prover:ethereum, which no other shard provides: eth1, with /);
    expect(plan.focus).toEqual([{ value: "prover:ethereum", from: ["--focus"], shards: ["eth-probe"], note: "adds eth-probe" }]);
  });

  describe("a specific value several networks below pr provide", () => {
    // No groups: besu3 and besu4 are at manual, below pr, and both provide a value signers:rotatable/* matches.
    const manual = bound(clpr({ sharding: { groups: [], peers: SHARDING.clpr.peers } }));

    it("adds one probe slice, the first in catalog order's, and names the others", () => {
      const plan = planProfile(PROFILES.pr, manual, { focus: ["signers:rotatable/*"] });
      expect(ids(plan.shards)).toEqual(["primary", "besu3-probe"]);
      const note = "adds besu3-probe (besu4 provides it too, below pr)";
      expect(plan.focus).toEqual([{ value: "signers:rotatable/*", from: ["--focus"], shards: ["besu3-probe"], note }]);
      expect(plan.unsatisfiable).toEqual([]);
      expect(renderPlan(plan)).toContain(`  focus signers:rotatable/* (from --focus): ${note}`);
    });

    it("still adds the probe slice of each for a shared path", () => {
      const plan = planProfile(PROFILES.pr, manual, { repo: "clpr-smart-contracts", changed: ["src/New.sol"], focus: ["signers:rotatable/*"] });
      expect(ids(plan.shards)).toEqual(expect.arrayContaining(["besu3-probe", "besu4-probe"]));
      expect(plan.focus!.find((f) => f.value === "signers:rotatable/*")!.shards).toEqual(["besu3-probe", "besu4-probe"]);
    });
  });

  it("adds nothing for a value a shard provides already, since the baseline runs its cases there", () => {
    const plan = planProfile(PROFILES.pr, bound(clpr()), { focus: ["prover:qbft"] });
    expect(ids(plan.shards)).toEqual(ids(base.shards));
    expect(plan.focus![0].note).toBe("provided in primary, which run every case the profile asks for");
  });

  it("records a value no shard can provide as unsatisfiable, with why", () => {
    const plan = planProfile(PROFILES.pr, bound(clpr({ sharding: ethOff })), { focus: ["prover:ethereum", "verifier:hiero@hcn"] });
    expect(ids(plan.shards)).toEqual(ids(base.shards));
    expect(plan.unsatisfiable).toEqual([
      { value: "prover:ethereum", from: ["--focus"], reason: "only eth1 provide it, at stage off" },
      { value: "verifier:hiero@hcn", from: ["--focus"], reason: "no network of clpr provides it" },
    ]);
  });

  it("records a value as unsatisfiable when the probe slice that provides it runs no case", () => {
    const plan = planProfile(PROFILES.pr, clpr(), { focus: ["prover:ethereum"] });
    expect(ids(plan.shards)).toEqual(["primary"]);
    expect(plan.unsatisfiable).toEqual([{ value: "prover:ethereum", from: ["--focus"], reason: "adds eth-probe, which runs no case" }]);
    expect(renderPlan(plan)).toContain("  no e2e path exercises prover:ethereum: adds eth-probe, which runs no case");
    expect(renderPlanMarkdown(plan, [])).toContain("- focus prover:ethereum (from --focus): adds eth-probe");
  });

  it("adds nothing, and records nothing, for a value no case of the product depends on", () => {
    const plan = planProfile(PROFILES.pr, bound(clpr()), { focus: ["signers:rotatable"] });
    expect(ids(plan.shards)).toEqual(ids(base.shards));
    expect(plan.focus![0].note).toBe("no clpr case depends on it");
    expect(plan.unsatisfiable).toEqual([]);
  });

  it("plans cross-repo as the pr baseline, the same for every change, with focus added", () => {
    const plain = planProfile(PROFILES["cross-repo"], bound(clpr()), { repo: "clpr-smart-contracts", changed: [] });
    expect(toPlanFile(plain).shards).toEqual(toPlanFile(base).shards);
    const focused = planProfile(PROFILES["cross-repo"], bound(clpr()), { repo: "clpr-smart-contracts", changed: [], focus: ["prover:ethereum"] });
    expect(ids(focused.shards)).toEqual(["primary", "eth-probe"]);
    expect(toPlanFile(focused)).toEqual(toPlanFile(planProfile(PROFILES["cross-repo"], bound(clpr()), { repo: "clpr-smart-contracts", changed: [], focus: ["prover:ethereum"] })));
  });

  it("treats a sibling's change whose paths are unknown as unmapped, which is broad", () => {
    const plan = planProfile(PROFILES["cross-repo"], bound(clpr()), { repo: "clpr-smart-contracts" });
    expect(ids(plan.shards)).toEqual(["primary", "qbftrot-probe", "eth-probe"]);
    expect(plan.focus![0].from).toEqual(["(its changed paths, unknown)"]);
  });

  it("writes the unsatisfiable values into the plan file, and nothing when the run has no focus", () => {
    const plan = planProfile(PROFILES["cross-repo"], bound(clpr({ sharding: ethOff })), { repo: "clpr-smart-contracts", changed: [], focus: ["prover:ethereum"] });
    const file = PlanFileSchema.parse(toPlanFile(plan));
    expect(file.unsatisfiable).toEqual([{ value: "prover:ethereum", from: ["--focus"], reason: "only eth1 provide it, at stage off" }]);
    expect(PlanFileSchema.parse(toPlanFile(base))).not.toHaveProperty("unsatisfiable");
  });

  it("refuses a value the registry doesn't spell", () => {
    expect(() => planProfile(PROFILES.pr, clpr(), { focus: ["prover:qbfft"] })).toThrow('unregistered capability "prover:qbfft"');
  });
});
