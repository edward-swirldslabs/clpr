import { describe, expect, it } from "vitest";
import { NETWORKS } from "#catalog/networks.js";
import { nodeFacts, type FactSet } from "./facts.js";
import { matchCase, type Binding, type ScenarioCapabilities } from "./match.js";
import { loadCatalog, type CasePattern } from "./parse.js";

// Fixture scenarios over the catalog's networks: each test states the scenario it matches against.

/** A catalog network's node facts. */
const node = (id: string): FactSet => nodeFacts(NETWORKS[id]);

/** The middle endpoint every spoke connects to: Hiero, the native CLPR service. */
const MIDDLE: FactSet = node("hiero1");

/** `middle` at the centre, connected to every spoke. */
function star(
  spokes: Record<string, FactSet>,
  facts: FactSet = { topology: ["direct/two-relays"], harness: [] },
  middle = MIDDLE,
): ScenarioCapabilities {
  return {
    networks: { hiero1: middle, ...spokes },
    connections: Object.keys(spokes).map((spoke) => [spoke, "hiero1"] as const),
    facts,
  };
}

const SPOKES = { besu1: node("besu1"), besu2: node("besu2"), eth1: node("eth1") };
const STAR = star(SPOKES);

/** A spoke someone else runs: it declares only what is deployed there. */
const EXTERNAL: FactSet = {
  env: ["external/testnet"],
  vm: ["evm/besu"],
  proof: ["qbft"],
  "clpr-service": ["solidity"],
  role: ["clpr/endpoint"],
};

const SPOKE = { requires: ["role:clpr/endpoint", "clpr-service:solidity"] };
/** source → middle → destination, on two different spokes. */
const VIA_MIDDLE: CasePattern = {
  roles: { source: SPOKE, destination: SPOKE, middle: { requires: ["role:clpr/endpoint", "clpr-service:native/hcn"] } },
  routes: [
    { name: "in", from: "source", to: "middle" },
    { name: "out", from: "middle", to: "destination" },
  ],
  distinct: [["source", "destination"]],
  requires: ["topology:direct/two-relays"],
};

const pairs = (bindings: Binding[]) => bindings.map((b) => `${b.roles.source}>${b.roles.destination}`);
const verdicts = (bindings: Binding[]) => [...new Set(bindings.map((b) => b.verdict))];

describe("role patterns", () => {
  it("binds every ordered pair of distinct spokes, through the middle", () => {
    const bindings = matchCase(VIA_MIDDLE, STAR);
    expect(pairs(bindings)).toEqual(["besu1>besu2", "besu1>eth1", "besu2>besu1", "besu2>eth1", "eth1>besu1", "eth1>besu2"]);
    expect(new Set(bindings.map((b) => b.roles.middle))).toEqual(new Set(["hiero1"]));
    expect(verdicts(bindings)).toEqual(["compatible"]);
  });

  it("derives the edge each leg traverses", () => {
    const binding = matchCase(VIA_MIDDLE, STAR).find((b) => b.roles.source === "eth1" && b.roles.destination === "besu2");
    expect(binding?.edges).toEqual({
      in: { prover: "ethereum", verifier: "ethereum@hcn" },
      out: { prover: "hiero", verifier: "hiero@solidity" },
    });
  });

  it("lets roles outside a distinct group share a network", () => {
    const bindings = matchCase({ ...VIA_MIDDLE, distinct: [] }, STAR);
    expect(bindings).toHaveLength(9);
    expect(pairs(bindings)).toContain("besu1>besu1");
  });

  it("excludes a network a role requirement is absent on", () => {
    const pattern = { ...VIA_MIDDLE, roles: { ...VIA_MIDDLE.roles, destination: { requires: [...SPOKE.requires, "interface:beacon"] } } };
    expect(pairs(matchCase(pattern, STAR))).toEqual(["besu1>eth1", "besu2>eth1"]);
  });

  it("needs a scenario connection for every leg", () => {
    const scenario = { ...STAR, connections: STAR.connections.filter(([spoke]) => spoke !== "eth1") };
    expect(pairs(matchCase(VIA_MIDDLE, scenario))).toEqual(["besu1>besu2", "besu2>besu1"]);
  });

  it("needs an edge it can derive for every leg", () => {
    // A spoke whose proof has no prover: it can receive, but nothing it sends can be proven.
    const unproven: FactSet = { ...node("besu1"), proof: ["other"] };
    expect(pairs(matchCase(VIA_MIDDLE, star({ besu1: SPOKES.besu1, unproven })))).toEqual(["besu1>unproven"]);
  });

  it("finds no binding until there are enough networks for every role of a distinct group", () => {
    const fourParties: CasePattern = {
      roles: { srcA: SPOKE, srcB: SPOKE, dstA: SPOKE, dstB: SPOKE, middle: VIA_MIDDLE.roles.middle },
      routes: [
        { name: "a-in", from: "srcA", to: "middle" },
        { name: "b-in", from: "srcB", to: "middle" },
        { name: "a-out", from: "middle", to: "dstA" },
        { name: "b-out", from: "middle", to: "dstB" },
      ],
      distinct: [["srcA", "srcB", "dstA", "dstB"]],
      requires: ["topology:direct/two-relays"],
    };
    expect(matchCase(fourParties, STAR)).toEqual([]);
    expect(matchCase(fourParties, star({ ...SPOKES, besu3: node("besu3") }))).toHaveLength(24);
  });

  it("refuses a pattern that names an undeclared role, or a role requirement that isn't a node value", () => {
    expect(() => matchCase({ ...VIA_MIDDLE, distinct: [["source", "sink"]] }, STAR)).toThrow(/"sink" is not a role/);
    expect(() =>
      matchCase({ ...VIA_MIDDLE, roles: { ...VIA_MIDDLE.roles, middle: { requires: ["topology:direct/two-relays"] } } }, STAR),
    ).toThrow(/role middle requires topology:direct\/two-relays, which is not a node value/);
  });

  it("binds a case with no roles once", () => {
    expect(matchCase({ roles: {}, routes: [], distinct: [], requires: [] }, STAR)).toEqual([
      { roles: {}, edges: {}, verdict: "compatible", unknown: [] },
    ]);
  });
});

describe("route requirements", () => {
  // The rotation cases' shape: a source whose set rotates, and the leg into the destination whose anchor follows it.
  const ROTATION: CasePattern = {
    roles: { source: { requires: ["signers:rotatable"] }, destination: { requires: [] } },
    routes: [{ name: "out", from: "source", to: "destination", requires: ["rotation:followed"] }],
    distinct: [["source", "destination"]],
    requires: [],
  };
  // besu3 votes (qbft-vote), besu4 writes a validator contract (qbft-contract); `voting` rotates its set but
  // proves with a proof no verifier follows a rotation of.
  const voting: FactSet = { ...node("eth1"), signers: ["rotatable/qbft-vote"] };
  const scenario: ScenarioCapabilities = {
    networks: { besu1: node("besu1"), besu3: node("besu3"), besu4: node("besu4"), hiero1: MIDDLE, voting },
    connections: [
      ["besu3", "besu1"],
      ["besu4", "hiero1"],
      ["voting", "besu1"],
    ],
    facts: {},
  };

  it("binds a leg only over an edge that provides every value it requires", () => {
    expect(pairs(matchCase(ROTATION, scenario))).toEqual(["besu3>besu1", "besu4>hiero1"]);
    const { routes: [out] } = ROTATION;
    expect(pairs(matchCase({ ...ROTATION, routes: [{ ...out, requires: [] }] }, scenario))).toEqual(["besu3>besu1", "besu4>hiero1", "voting>besu1"]);
  });

  it("carries the rotation value on the edges it binds over", () => {
    const [binding] = matchCase(ROTATION, scenario);
    expect(binding.edges).toEqual({ out: { prover: "qbft", verifier: "qbft@solidity", rotation: "followed" } });
    expect(binding.verdict).toBe("compatible");
  });

  it("refuses a route requirement that isn't an edge value, and an edge value outside a route", () => {
    const { routes: [out] } = ROTATION;
    expect(() => matchCase({ ...ROTATION, routes: [{ ...out, requires: ["signers:rotatable"] }] }, scenario)).toThrow(
      /route out requires signers:rotatable, which is not an edge value/,
    );
    expect(() => matchCase({ ...ROTATION, requires: ["rotation:followed"] }, scenario)).toThrow(/require it on the leg \(routes\[\]\.requires\)/);
  });
});

describe("resolution", () => {
  it("makes a binding a probe when a requirement is unknown, and says where", () => {
    const { token: _undeclared, ...middle } = MIDDLE;
    const pattern = { ...VIA_MIDDLE, roles: { ...VIA_MIDDLE.roles, middle: { requires: ["role:clpr/endpoint", "token:hts"] } } };
    const bindings = matchCase(pattern, star(SPOKES, undefined, middle));
    expect(bindings).toHaveLength(6);
    expect(verdicts(bindings)).toEqual(["probe"]);
    expect(bindings[0].unknown).toEqual([{ ref: "token:hts", on: "hiero1" }]);
  });

  it("resolves the case's scenario values against the scenario", () => {
    expect(matchCase(VIA_MIDDLE, { ...STAR, facts: { topology: ["direct/single-relay"], harness: [] } })).toEqual([]);

    const outage = { ...VIA_MIDDLE, requires: ["topology:direct/two-relays", "harness:relay-outage"] };
    expect(matchCase(outage, STAR)).toEqual([]);
    expect(verdicts(matchCase(outage, { ...STAR, facts: { topology: ["direct/two-relays"], harness: ["relay-outage"] } }))).toEqual(["compatible"]);
    const undeclared = matchCase(outage, { ...STAR, facts: { topology: ["direct/two-relays"] } });
    expect(verdicts(undeclared)).toEqual(["probe"]);
    expect(undeclared[0].unknown).toEqual([{ ref: "harness:relay-outage", on: "scenario" }]);
  });

  it("requires an env value on every network a binding uses", () => {
    const scenario = star({ besu1: SPOKES.besu1, ext1: EXTERNAL });
    expect(pairs(matchCase(VIA_MIDDLE, scenario))).toEqual(["besu1>ext1", "ext1>besu1"]);
    expect(matchCase({ ...VIA_MIDDLE, requires: ["topology:direct/two-relays", "env:local"] }, scenario)).toEqual([]);
  });

  it("requires any other node value on at least one network a binding uses", () => {
    const declared = matchCase({ ...VIA_MIDDLE, requires: ["topology:direct/two-relays", "token:hts"] }, STAR);
    expect(declared).toHaveLength(6);
    expect(verdicts(declared)).toEqual(["compatible"]);
    expect(matchCase({ ...VIA_MIDDLE, requires: ["topology:direct/two-relays", "signers:rotatable"] }, STAR)).toEqual([]);
  });

  it("never probes a network the harness doesn't provision", () => {
    // EXTERNAL leaves token undeclared, which on an external network is absent, not unknown.
    const scenario = star({ besu1: SPOKES.besu1, eth1: SPOKES.eth1, ext1: EXTERNAL });
    const pattern = { ...VIA_MIDDLE, roles: { ...VIA_MIDDLE.roles, source: { requires: [...SPOKE.requires, "token:erc20"] } } };
    expect(pairs(matchCase(pattern, scenario))).toEqual(["besu1>eth1", "besu1>ext1", "eth1>besu1", "eth1>ext1"]);
    expect(verdicts(matchCase(pattern, scenario))).toEqual(["compatible"]);

    // Nor a scenario that includes one: an undeclared scenario value is absent there too.
    const relayOutage = { ...VIA_MIDDLE, requires: ["topology:direct/two-relays", "harness:relay-outage"] };
    expect(matchCase(relayOutage, { ...scenario, facts: { topology: ["direct/two-relays"] } })).toEqual([]);
  });
});

describe("the test catalog", () => {
  it("binds a case parsed from the catalog", () => {
    const em2 = loadCatalog().find((c) => c.product === "clpr" && c.id === "EM2")!;
    const bindings = matchCase(em2, STAR);
    expect(pairs(bindings)).toEqual(["hiero1>besu1", "hiero1>besu2", "hiero1>eth1"]);
    expect(verdicts(bindings)).toEqual(["compatible"]);
  });
});
