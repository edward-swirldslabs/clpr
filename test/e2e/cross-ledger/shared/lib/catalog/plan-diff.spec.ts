import { describe, expect, it } from "vitest";
import {
  diffNotices,
  diffPlans,
  groupDiffs,
  isUnchanged,
  readPlanDigest,
  renderPlanDiffMarkdown,
  renderPlanDiffText,
  type PlanDigest,
} from "./plan-diff.js";

// Plan files as the planner writes them (plan.ts, PlanFileSchema), cut to what each test reads.

const execution = (id: string, roles: Record<string, string>) => ({ product: "clpr", case: id, roles, verdict: "compatible", reason: "on x" });

function plan(profile: string, shards: PlanDigest["shards"], unrunnable: PlanDigest["unrunnable"] = []): PlanDigest {
  return readPlanDigest({ version: 1, profile, product: "clpr", shards, unrunnable });
}

const PRIMARY = {
  id: "primary",
  networks: ["besu1", "hiero1"],
  instances: [{ id: "direct-pair(besu1,hiero1)", template: "direct-pair", networks: ["besu1", "hiero1"], connections: [], components: {} }],
  suites: { gating: ["pingpong"], nonGating: [] },
  executions: [execution("PP1", { a: "besu1", b: "hiero1" }), execution("PP1", { a: "hiero1", b: "besu1" })],
};

const BASE = plan("pr", [PRIMARY], [{ product: "clpr", case: "FC9", reason: "no test carries its ID" }]);

describe("reading a plan file", () => {
  it("reads only what the diff compares, whatever else the file holds", () => {
    const read = readPlanDigest({ version: 1, profile: "pr", shards: [{ ...PRIMARY, futureField: 1 }], somethingNew: true });
    expect(read.shards[0].executions).toHaveLength(2);
  });

  it("refuses what isn't a plan file, naming the problem", () => {
    expect(() => readPlanDigest({ version: 2, profile: "pr", shards: [] })).toThrow("not a plan file: version:");
    expect(() => readPlanDigest({ version: 1, profile: "pr" })).toThrow("shards:");
  });
});

describe("a plan diff", () => {
  it("finds nothing between equal plans", () => {
    const diff = diffPlans(BASE, structuredClone(BASE));
    expect(isUnchanged(diff)).toBe(true);
    expect(diff.executions).toEqual({ before: 2, after: 2, added: 0, removed: 0 });
  });

  it("names the shards added and removed, and in a changed shard the networks, instances, suites and executions", () => {
    const head = plan("pr", [
      {
        ...PRIMARY,
        networks: ["besu1", "besu2", "hiero1"],
        instances: [...PRIMARY.instances, { id: "direct-pair(besu1,besu2)" }],
        suites: { gating: ["happy"], nonGating: ["pingpong"] },
        executions: [execution("PP1", { a: "besu1", b: "hiero1" }), execution("PP1", { b: "besu2", a: "besu1" })],
      },
      { id: "eth1-probe", networks: ["besu1", "eth1"], executions: [execution("PP1", { a: "eth1", b: "besu1" })] },
    ]);
    const diff = diffPlans(BASE, head);
    expect(diff.shards).toEqual({ before: 1, after: 2 });
    expect(diff.executions).toEqual({ before: 2, after: 3, added: 2, removed: 1 });
    const [primary, slice] = diff.changed;
    expect(primary).toMatchObject({
      id: "primary",
      change: "changed",
      networks: { added: ["besu2"], removed: [] },
      instances: { added: ["direct-pair(besu1,besu2)"], removed: [] },
      suites: { added: ["happy", "pingpong (non-gating)"], removed: ["pingpong"] },
      executions: { added: [{ case: "PP1", binding: "a=besu1 b=besu2" }], removed: [{ case: "PP1", binding: "a=hiero1 b=besu1" }] },
    });
    expect(slice).toMatchObject({ id: "eth1-probe", change: "added", executions: { before: 0, after: 1 } });
    expect(diffPlans(head, BASE).changed.map((d) => [d.id, d.change])).toEqual([
      ["primary", "changed"],
      ["eth1-probe", "removed"],
    ]);
  });

  it("names the cases that newly can't run anywhere, with why, and those that run now", () => {
    const head = plan("pr", [PRIMARY], [{ product: "clpr", case: "PP2", reason: "its test is skipped: it.skip" }]);
    const diff = diffPlans(BASE, head);
    expect(diff.changed).toEqual([]);
    expect(isUnchanged(diff)).toBe(false);
    expect(diff.unrunnable).toMatchObject({ added: [{ case: "PP2", reason: "its test is skipped: it.skip" }], removed: [{ case: "FC9" }] });
  });

  it("counts from nothing when the base has no plan for the profile, and says why", () => {
    const diff = diffPlans(undefined, BASE, "the base has no profile pr");
    expect(diff.noBase).toBe("the base has no profile pr");
    expect(diff.changed.map((d) => [d.id, d.change])).toEqual([["primary", "added"]]);
    expect(isUnchanged(diff)).toBe(false);
  });
});

describe("the diff, rendered", () => {
  const head = plan("nightly", [PRIMARY, { id: "full", networks: ["besu1", "besu2", "hiero1"], executions: [execution("PP1", { a: "besu2", b: "hiero1" })] }], BASE.unrunnable);
  const groups = groupDiffs([
    diffPlans(BASE, structuredClone(BASE)),
    { ...diffPlans(BASE, structuredClone(BASE)), profile: "push" },
    diffPlans({ ...BASE, profile: "nightly" }, head),
  ]);

  it("groups a product's profiles whose diffs agree", () => {
    expect(groups.map((g) => g.profiles)).toEqual([["pr", "push"], ["nightly"]]);
  });

  it("is a job summary section: a row per changed group, the unchanged ones, the detail and the probe slices", () => {
    const text = renderPlanDiffMarkdown(groups, { base: "abc123" }, { clpr: [{ network: "eth1", shard: "eth1-probe", note: "its probe slice runs in shard eth1-probe: 1 execution of PP1" }] });
    expect(text).toContain("against the base abc123");
    expect(text).toContain("| clpr | `nightly` | 1 → 2 | 2 → 3 (+1 −0) | 1 |");
    expect(text).toContain("Unchanged: clpr `pr`, `push`.");
    expect(text).toContain("<details><summary>clpr · nightly</summary>");
    expect(text).toContain("**shard full (added): executions 0 → 1 (+1 −0)**");
    expect(text).toContain("- networks + besu1, besu2, hiero1");
    expect(text).toContain("- + PP1: {a=besu2 b=hiero1}");
    expect(text).toContain("| Network | clpr |");
    expect(text).toContain("| eth1 | its probe slice runs in shard eth1-probe: 1 execution of PP1 |");
  });

  it("says when no plan changes, and names a base it couldn't plan", () => {
    const text = renderPlanDiffMarkdown(groups.slice(0, 1), { base: "abc123", problems: ["clpr: couldn't plan the base"] });
    expect(text).toContain("No profile's plan changes.");
    expect(text).toContain("⚠️ clpr: couldn't plan the base");
    expect(renderPlanDiffMarkdown([], { base: "abc123", problems: ["the base names no commit"] })).toContain("No plan was compared.");
    expect(renderPlanDiffText([], { base: "abc123" })).toContain("  no plan was compared");
  });

  it("is a terminal section, and a notice per changed group", () => {
    expect(renderPlanDiffText(groups, { base: "abc123" })).toContain("  clpr nightly: shards 1 → 2, executions 2 → 3 (+1 −0), can't run anywhere 1\n    shard full (added): executions 0 → 1 (+1 −0)\n");
    expect(diffNotices(groups)).toEqual(["clpr nightly: shards 1 → 2, executions 2 → 3 (+1 −0), can't run anywhere 1"]);
  });

  it("shows a few bindings per case, and counts the rest", () => {
    const many = plan("pr", [{ ...PRIMARY, executions: [...PRIMARY.executions, ...["s1", "s2", "s3", "s4", "s5"].map((n) => execution("PP3", { a: n, b: "besu1" }))] }]);
    expect(renderPlanDiffText(groupDiffs([diffPlans(BASE, many)]), { base: "b" })).toContain("+ PP3 ×5: {a=s1 b=besu1}; {a=s2 b=besu1}; {a=s3 b=besu1}, and 2 more");
  });
});
