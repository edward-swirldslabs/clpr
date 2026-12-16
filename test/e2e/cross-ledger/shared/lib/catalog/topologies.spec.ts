import { describe, expect, it } from "vitest";
import { NETWORKS } from "#catalog/networks.js";
import { catalogOrder, DIRECT_PAIR, expandTopologies } from "#catalog/topologies.js";

const ids = (instances: { id: string }[]) => instances.map((i) => i.id);

describe("direct-pair", () => {
  it("connects every pair of CLPR endpoints whose edges derive both ways, by one main connection", () => {
    const instances = DIRECT_PAIR.expand(["besu1", "besu2", "hiero1"], []);
    expect(ids(instances)).toEqual(["direct-pair(besu1,besu2)", "direct-pair(besu1,hiero1)", "direct-pair(besu2,hiero1)"]);
    expect(instances[1]).toEqual({
      id: "direct-pair(besu1,hiero1)",
      template: "direct-pair",
      product: "clpr",
      networks: ["besu1", "hiero1"],
      connections: [{ name: "main", endpoints: ["besu1", "hiero1"], topology: "two-relays" }],
      components: {},
    });
  });

  it("pairs every endpoint the facts allow", () => {
    const pairs = ids(DIRECT_PAIR.expand(Object.keys(NETWORKS), []));
    expect(pairs).toContain("direct-pair(besu3,besu4)");
    expect(pairs).toContain("direct-pair(hiero1,eth1)");
  });
});

describe("expandTopologies", () => {
  it("runs the product's templates, in catalog order whatever the input order", () => {
    expect(ids(expandTopologies("clpr", ["hiero1", "besu1"]))).toEqual(["direct-pair(besu1,hiero1)"]);
  });

  it("adds a curated instance only when named, and only when both its networks are there", () => {
    expect(ids(expandTopologies("clpr", ["besu1", "besu2"]))).toEqual(["direct-pair(besu1,besu2)"]);
    const named = expandTopologies("clpr", ["besu1", "besu2"], { curated: ["single-relay", "channel-close"] });
    expect(ids(named)).toEqual(["direct-pair(besu1,besu2)", "single-relay(besu1,besu2)"]);
    expect(named[1]).toMatchObject({
      template: "curated",
      connections: [{ name: "single-relay", endpoints: ["besu1", "besu2"], topology: "single-relay" }],
      note: expect.any(String),
    });
  });

  it("refuses a network the catalog doesn't know", () => {
    expect(() => catalogOrder(["besu9"])).toThrow(/Unknown network id "besu9"/);
  });
});
