import { describe, expect, it } from "vitest";
import { toCapabilities, toCatalogScenario, type InstanceShape } from "./instances.js";

// Fixture instances over the catalog's networks: each test states the instance it adapts.

const TWO_PAIRS: InstanceShape = {
  networks: ["besu1", "hiero1", "besu2"],
  connections: [
    { name: "main", endpoints: ["besu1", "hiero1"], topology: "two-relays" },
    { name: "main", endpoints: ["besu1", "besu2"], topology: "single-relay" },
  ],
};

const DIRECT_PAIR: InstanceShape = {
  networks: ["besu1", "besu2"],
  connections: [{ name: "main", endpoints: ["besu1", "besu2"], topology: "two-relays" }],
};

describe("scenario capabilities", () => {
  it("keeps each network's own facts", () => {
    const { networks } = toCapabilities(TWO_PAIRS);
    expect(Object.keys(networks)).toEqual(["besu1", "hiero1", "besu2"]);
    expect(networks.besu1.vm).toEqual(["evm/besu"]);
    expect(networks.hiero1.role).toEqual(["clpr/endpoint"]);
    expect(networks.hiero1.env).toEqual(["local"]);
  });

  it("wires each connection, and provides its topology", () => {
    expect(toCapabilities(TWO_PAIRS).connections).toEqual([
      ["besu1", "hiero1"],
      ["besu1", "besu2"],
    ]);
    expect(toCapabilities(TWO_PAIRS).facts.topology).toEqual(["direct/two-relays", "direct/single-relay"]);
    expect(toCapabilities(DIRECT_PAIR).facts.topology).toEqual(["direct/two-relays"]);
    const single: InstanceShape = { ...DIRECT_PAIR, connections: [{ name: "s", endpoints: ["besu1", "besu2"], topology: "single-relay" }] };
    expect(toCapabilities(single).facts.topology).toEqual(["direct/single-relay"]);
  });

  it("provides the dedicated channels it wires, and declares none where it wires only main", () => {
    const curated: InstanceShape = {
      ...DIRECT_PAIR,
      connections: [
        { name: "adversarial", endpoints: ["besu1", "besu2"], topology: "two-relays" },
        { name: "adversarial-2", endpoints: ["besu1", "besu2"], topology: "two-relays" },
      ],
    };
    expect(toCapabilities(curated).facts.channel).toEqual(["adversarial", "adversarial-2"]);
    expect(toCapabilities(DIRECT_PAIR).facts.channel).toEqual([]);
    expect(toCapabilities(TWO_PAIRS).facts.channel).toEqual([]);
  });

  it("derives what the harness can do from the scenario's shape", () => {
    expect(toCapabilities(DIRECT_PAIR).facts.harness).toEqual(["relay-outage"]);
    expect(toCapabilities(TWO_PAIRS).facts.harness).toEqual(["relay-outage"]);
  });

  it("provides no topology and no harness value to a scenario without connections", () => {
    const alone: InstanceShape = { networks: ["hiero1"], connections: [] };
    expect(toCapabilities(alone).facts).toEqual({ topology: [], channel: [], harness: [] });
  });
});

describe("catalog scenarios", () => {
  it("runs the files of each of its suites, once each, and provides what each of its instances does", () => {
    const preset = { id: "fx-pair", product: "clpr", suites: ["unit", "pair"] };
    const files = { unit: ["shared/lib/a.spec.ts", "clpr/test/b.spec.ts"], pair: ["clpr/test/pair.test.ts", "clpr/test/b.spec.ts"] };
    const scenario = toCatalogScenario(preset, [DIRECT_PAIR, TWO_PAIRS], true, files);
    expect(scenario).toMatchObject({ id: "fx-pair", product: "clpr", scheduled: true });
    expect(scenario.files).toEqual(["shared/lib/a.spec.ts", "clpr/test/b.spec.ts", "clpr/test/pair.test.ts"]);
    expect(scenario.instances).toEqual([toCapabilities(DIRECT_PAIR), toCapabilities(TWO_PAIRS)]);
  });
});
