import { describe, expect, it } from "vitest";
import { NETWORKS } from "#catalog/networks.js";
import type { ConnectionSpec } from "../scenarios/types.js";
import { nodeFacts } from "./facts.js";
import { toCatalogScenario, type CatalogScenario, type InstanceShape } from "./instances.js";
import { parseAreaFile, type AreaFile } from "./parse.js";
import { gapReport, noE2ePathOf, renderGapReport, type GapReport } from "./report.js";
import type { TestTitle } from "./collect.js";

// Fixture presets over the catalog's networks, and fixture cases: each test states what it reads.

interface Fixture extends InstanceShape {
  id: string;
  product: string;
  connections: ConnectionSpec[];
  suites?: string[];
}

/** A preset whose one instance is `def`. */
function scenario(def: Fixture, scheduled: boolean, files: Record<string, readonly string[]>): CatalogScenario {
  return toCatalogScenario(def, [def], scheduled, files);
}

const PAIR_FILE = "clpr/test/pair.test.ts";
const ETH_FILE = "clpr/test/eth.test.ts";
const SUITE_FILES = { pair: [PAIR_FILE], eth: [ETH_FILE] };

function pair(id: string, a: string, b: string, scheduled: boolean, suites: string[]): CatalogScenario {
  return scenario({ id, product: "clpr", networks: [a, b], connections: [{ name: "main", endpoints: [a, b], topology: "two-relays" }], suites }, scheduled, SUITE_FILES);
}

/** Besu↔Hiero, scheduled; Ethereum↔Besu, opt-in. */
const SCENARIOS = [pair("pair-bh", "besu1", "hiero1", true, ["pair"]), pair("pair-eth", "eth1", "besu1", false, ["pair", "eth"])];

const PINGPONG = `---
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
`;

function section(id: string, fields: Record<string, string> = {}): string {
  const body = Object.entries({ title: `"a case"`, tags: "[class:happy]", status: "{ lifecycle: implemented }", ...fields })
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `\n### ${id} — a case\n\n\`\`\`yaml case\nid: ${id}\n${body}\n\`\`\`\n`;
}

const CASES: AreaFile = parseAreaFile(
  PINGPONG +
    [
      section("P1"),
      section("P2"),
      section("P3", { status: "{ lifecycle: proposed, blockedBy: [B-FAULT] }" }),
      section("P4", { requires: "[fee:token]", status: "{ lifecycle: ready }" }),
      section("P5", { status: "{ lifecycle: ready }", coveredBy: `[{ case: P1, kind: partial, note: "n" }]` }),
      section("P6"),
      section("P7"),
      section("P8", { roles: "{ a: { requires: [role:clpr/endpoint, vm:evm/geth] }, b: { requires: [role:clpr/endpoint] } }" }),
      section("P9", { status: `{ lifecycle: proposed, deferred: "later" }` }),
    ].join(""),
  "docs/test-catalog/clpr/pingpong.md",
  "clpr",
);

function title(file: string, ids: string[]): TestTitle {
  return { file, line: 1, ids, kind: "e2e" };
}

const TITLES = [title(PAIR_FILE, ["P1"]), title(ETH_FILE, ["P2"]), title(PAIR_FILE, ["P8"])];

const report = gapReport({ areas: [CASES], problems: [], scenarios: SCENARIOS, titles: TITLES });
const why = (r: GapReport, ref: string) => r.values.find((v) => v.ref === ref);

describe("capability values with no scheduled execution", () => {
  it("leaves out what a scheduled execution exercises", () => {
    for (const ref of ["verifier:qbft@hcn", "verifier:hiero@solidity", "prover:qbft", "vm:evm/besu", "topology:direct/two-relays"]) {
      expect(why(report, ref), ref).toBeUndefined();
    }
  });

  it("names an edge no scenario connects", () => {
    expect(why(report, "verifier:ethereum@hcn")).toEqual({
      ref: "verifier:ethereum@hcn",
      providedBy: "eth1→hiero1",
      why: "no scenario connects them",
    });
  });

  it("names the opt-in scenarios that alone provide a value", () => {
    expect(why(report, "verifier:ethereum@solidity")?.why).toBe("only opt-in scenarios provide it: pair-eth");
    expect(why(report, "verifier:ethereum@solidity")?.providedBy).toContain("eth1→besu1 (pair-eth)");
  });

  it("names a value no network declares", () => {
    expect(why(report, "fee:token")?.why).toBe("no network declares it");
  });

  it("names the edges that derive an edge value without an implementation (rotation:followed)", () => {
    // A rotation case on pair-bh: besu1's signers are null, so no edge of it follows a rotation.
    const rotation = parseAreaFile(
      PINGPONG.replace("- { name: there, from: a, to: b }", "- { name: there, from: a, to: b, requires: [rotation:followed] }") + section("R1"),
      "docs/test-catalog/clpr/rotation.md",
      "clpr",
    );
    const gap = why(gapReport({ areas: [rotation], problems: [], scenarios: SCENARIOS, titles: [title(PAIR_FILE, ["R1"])] }), "rotation:followed");
    expect(gap?.why).toBe("no scenario connects them");
    expect(gap?.providedBy).toContain("besu3→besu1");
    expect(gap?.providedBy).toContain("besu4→hiero1");
    expect(gap?.providedBy).not.toContain("besu1→besu3");
    expect(report.unused).toContainEqual({ ref: "rotation:followed", orphan: false });
  });

  it("lists the values no case depends on apart, marking those nothing provides", () => {
    expect(report.unused).toContainEqual({ ref: "channel:backlog", orphan: true });
    expect(report.unused).toContainEqual({ ref: "token:hts", orphan: false });
    expect(report.values.some((v) => v.ref === "channel:backlog")).toBe(false);
  });

  it("names a value only probe bindings exercise, and what made them probes", () => {
    const bh = pair("pair-bh", "besu1", "hiero1", true, ["pair"]);
    // hiero1's tokens left undeclared, so a case that needs one there only probes it.
    const { token: _undeclared, ...hiero1 } = bh.instances[0].networks.hiero1;
    bh.instances[0].networks.hiero1 = hiero1;
    const area = parseAreaFile(
      `---\narea: clpr/tokens\nowner: t\n---\n# Tokens\n\n## Cases\n` +
        section("H1", {
          roles: "{ source: { requires: [role:clpr/endpoint] }, destination: { requires: [role:clpr/endpoint, token:erc20] } }",
          routes: "[{ name: out, from: source, to: destination }]",
          distinct: "[[source, destination]]",
        }),
      "docs/test-catalog/clpr/tokens.md",
      "clpr",
    );
    const probed = gapReport({ areas: [area], problems: [], scenarios: [bh], titles: [title(PAIR_FILE, ["H1"])] });
    expect(why(probed, "verifier:qbft@hcn")?.why).toBe("only probe bindings: undeclared token:erc20 on hiero1");
  });
});

describe("cases with no scheduled execution", () => {
  it("gives each case the first reason that applies", () => {
    expect(report.cases.map((c) => `${c.id} ${c.reason}${c.detail ? `: ${c.detail}` : ""}`)).toEqual([
      "P3 blocker: B-FAULT",
      "P4 missing: fee:token",
      "P9 deferred: later",
      "P5 not-implemented: covered in part by P1",
      "P6 no-test",
      "P7 no-test",
      "P8 no-binding: pair-bh; binds in pair-eth",
      "P2 opt-in: pair-eth",
    ]);
  });

  it("names a role whose network no handle implementation can reach", () => {
    const bh = pair("pair-bh", "besu1", "hiero1", true, ["pair"]);
    // An endpoint reached only over HAPI: no clpr/endpoint implementation fits it.
    bh.instances[0].networks.besu1 = { ...bh.instances[0].networks.besu1, interface: ["hapi"] };
    const area = parseAreaFile(
      `---\narea: clpr/handles\nowner: t\n---\n# Handles\n\n## Cases\n` +
        section("H1", {
          roles: "{ source: { requires: [role:clpr/endpoint, clpr-service:solidity] }, destination: { requires: [role:clpr/endpoint] } }",
          routes: "[{ name: out, from: source, to: destination }]",
          distinct: "[[source, destination]]",
        }),
      "docs/test-catalog/clpr/handles.md",
      "clpr",
    );
    const r = gapReport({ areas: [area], problems: [], scenarios: [bh], titles: [title(PAIR_FILE, ["H1"])] });
    expect(r.cases.map((c) => `${c.id} ${c.reason}: ${c.detail}`)).toEqual([
      "H1 no-handle: source on besu1: no clpr/endpoint handle implementation fits (solidity needs clpr-service:solidity + interface:evm; hiero needs clpr-service:native/hcn + interface:evm)",
    ]);
    expect(r.products[0].scheduledExecutions).toBe(0);
  });

  it("counts each product's scheduled cases and executions", () => {
    expect(report.products).toEqual([
      { product: "clpr", scheduled: ["pair-bh"], cases: 9, scheduledCases: 1, scheduledExecutions: 2 },
    ]);
  });

  it("counts a binding found in several of a preset's instances once, exercising what each provides", () => {
    const main: InstanceShape = { networks: ["besu1", "besu2"], connections: [{ name: "main", endpoints: ["besu1", "besu2"], topology: "two-relays" }] };
    const single: InstanceShape = {
      networks: ["besu1", "besu2"],
      connections: [{ name: "single-relay", endpoints: ["besu1", "besu2"], topology: "single-relay" }],
    };
    const preset = toCatalogScenario({ id: "pair-bb", product: "clpr", suites: ["pair"] }, [main, single], true, SUITE_FILES);
    const r = gapReport({ areas: [CASES], problems: [], scenarios: [preset], titles: TITLES });
    expect(r.products[0]).toMatchObject({ scheduled: ["pair-bb"], scheduledCases: 1, scheduledExecutions: 2 });
    for (const ref of ["topology:direct/two-relays", "topology:direct/single-relay"]) expect(why(r, ref), ref).toBeUndefined();
  });
});

describe("scheduling requirements", () => {
  it("count a binding only they rule out as scheduled: the nightly lifts them", () => {
    // P1 held to Geth only for scheduling: no scheduled scenario has Geth, and it still runs on besu1↔hiero1.
    const held = { ...CASES, cases: CASES.cases.map((c) => (c.id === "P1" ? { ...c, schedule: ["vm:evm/geth"] } : c)) };
    const r = gapReport({ areas: [held], problems: [], scenarios: SCENARIOS, titles: TITLES });
    expect(r.products).toEqual(report.products);
    expect(r.values).toEqual(report.values);
  });
});

describe("networks", () => {
  it("lists each network's undeclared node axes, never the components a scenario installs", () => {
    for (const { network, axes } of report.undeclared) {
      expect(axes).not.toContain("component");
      for (const axis of axes) expect(Object.hasOwn(nodeFacts(NETWORKS[network]), axis), `${network} ${axis}`).toBe(false);
    }
  });
});

describe("the rendered report", () => {
  it("has its three sections, a row per value and a collapsed list per product", () => {
    const text = renderGapReport(report);
    expect(text).toContain("### Capability values with no scheduled execution");
    expect(text).toContain("| `verifier:ethereum@hcn` | eth1→hiero1 | no scenario connects them |");
    expect(text).toContain("### Cases with no scheduled execution");
    expect(text).toContain("<details><summary><b>clpr</b>: 8 cases");
    expect(text).toContain("| P2 | clpr/pingpong | implemented | only opt-in scenarios run it: pair-eth |");
    expect(text).toContain("### Networks");
  });
});

describe("values no e2e path exercises", () => {
  const unsatisfiable = [
    { value: "verifier:hiero@hcn", from: ["hedera-node/verifier/HieroVerifier.java"], reason: "no network of clpr provides it" },
    { value: "prover:ethereum", from: ["--focus"], reason: "only eth1 provide it, at stage off" },
  ];

  it("reads a plan file's unsatisfiable records, and none from a plan with no focus or a malformed field", () => {
    expect(noE2ePathOf({ version: 1, unsatisfiable })).toEqual(unsatisfiable);
    expect(noE2ePathOf({ version: 1 })).toEqual([]);
    expect(noE2ePathOf({ unsatisfiable: "x" })).toEqual([]);
    expect(noE2ePathOf({ unsatisfiable: [{ value: 1 }, unsatisfiable[1]] })).toEqual([unsatisfiable[1]]);
    expect(noE2ePathOf(null)).toEqual([]);
  });

  it("lists each value with the paths that named it", () => {
    const text = renderGapReport(report, unsatisfiable);
    expect(text).toContain("### Values this run's change names that no e2e path exercises");
    expect(text).toContain("| `verifier:hiero@hcn` | `hedera-node/verifier/HieroVerifier.java` | no network of clpr provides it |");
    expect(text).toContain("| `prover:ethereum` | `--focus` | only eth1 provide it, at stage off |");
  });

  it("adds nothing without them", () => {
    expect(renderGapReport(report, [])).toBe(renderGapReport(report));
    expect(renderGapReport(report)).not.toContain("no e2e path");
  });
});
