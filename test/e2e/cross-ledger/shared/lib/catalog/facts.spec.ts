import { describe, expect, it } from "vitest";
import { NETWORKS } from "#catalog/networks.js";
import { useFixtureEnvironments } from "./environments.fixture.js";
import {
  interfacesOf,
  isExternal,
  nodeFacts,
  parseCapability,
  resolveCapability,
  valueSatisfies,
  type FactSet,
} from "./facts.js";

// Registers env:external/staging and env:external/testnet, the values an environment's networks declare.
useFixtureEnvironments();

describe("network facts", () => {
  it("derives interfaces from the network type", () => {
    const interfaces = Object.fromEntries(Object.values(NETWORKS).map((def) => [def.id, interfacesOf(def)]));
    expect(interfaces).toEqual({
      besu1: ["evm"],
      besu2: ["evm"],
      hiero1: ["evm", "hapi"],
      besu3: ["evm"],
      besu4: ["evm"],
      eth1: ["evm", "beacon"],
    });
  });

  it("makes every catalog network env:local", () => {
    for (const def of Object.values(NETWORKS)) {
      expect(nodeFacts(def).env, def.id).toEqual(["local"]);
      expect(isExternal(nodeFacts(def)), def.id).toBe(false);
    }
  });

  it("normalizes a value to one entry, null to none, and leaves an undeclared axis out", () => {
    const { token: _token, ...facts } = NETWORKS.besu1.facts;
    const bare = nodeFacts({ ...NETWORKS.besu1, facts: { ...facts, proof: "qbft", vm: null } });
    expect(bare.proof).toEqual(["qbft"]);
    expect(bare.vm).toEqual([]);
    expect(bare).not.toHaveProperty("token");
  });
});

describe("resolution on a local network", () => {
  const hiero = nodeFacts(NETWORKS.hiero1);
  const besu = nodeFacts(NETWORKS.besu1);

  it("is provided when a held value matches, prefixes included", () => {
    expect(resolveCapability(hiero, "clpr-service:native")).toBe("provided");
    expect(resolveCapability(hiero, "interface:hapi")).toBe("provided");
    expect(resolveCapability(besu, "vm:evm")).toBe("provided");
    expect(resolveCapability(besu, "role:clpr")).toBe("provided");
    expect(resolveCapability(besu, "env:local")).toBe("provided");
  });

  it("is absent when the axis is declared and nothing matches", () => {
    expect(resolveCapability(hiero, "clpr-service:solidity")).toBe("absent");
    expect(resolveCapability(hiero, "vm:evm/besu")).toBe("absent");
    expect(resolveCapability(besu, "interface:hapi")).toBe("absent");
    expect(resolveCapability(besu, "vm:evm/geth")).toBe("absent");
  });

  it("is unknown when the axis isn't declared", () => {
    expect(resolveCapability(besu, "channel:backlog")).toBe("unknown");
  });
});

describe("resolution on an external network (closed world)", () => {
  // An environment's network declares env:external/<name> and what is deployed there.
  const external: FactSet = { env: ["external/testnet"], vm: ["evm/besu"], proof: ["qbft"] };

  it("is absent, not unknown, on an undeclared axis", () => {
    expect(isExternal(external)).toBe(true);
    expect(resolveCapability(external, "token:erc20")).toBe("absent");
    expect(resolveCapability(external, "harness:relay-outage")).toBe("absent");
  });

  it("still provides what it declares, and never env:local", () => {
    expect(resolveCapability(external, "vm:evm")).toBe("provided");
    expect(resolveCapability(external, "env:external")).toBe("provided");
    expect(resolveCapability(external, "env:local")).toBe("absent");
  });
});

describe("capability spelling", () => {
  it("matches prefixes by whole path segments", () => {
    expect(valueSatisfies("evm/besu", "evm")).toBe(true);
    expect(valueSatisfies("evm/besu", "evm/besu")).toBe(true);
    expect(valueSatisfies("evm/besu", "evm/be")).toBe(false);
    expect(valueSatisfies("evm", "evm/besu")).toBe(false);
  });

  it("accepts a registered value or a prefix of one", () => {
    expect(parseCapability("verifier:qbft@hcn")).toEqual({ axis: "verifier", value: "qbft@hcn" });
    expect(parseCapability("env:external")).toEqual({ axis: "env", value: "external" });
  });

  it("rejects what the registry doesn't spell, pointing at the guide", () => {
    expect(() => parseCapability("proof:comet-bft")).toThrow(/unregistered capability "proof:comet-bft".*adding-a-capability-value/);
    expect(() => parseCapability("chain:besu")).toThrow(/unregistered capability axis "chain"/);
    expect(() => parseCapability("vm:evm/be")).toThrow(/unregistered capability/);
    expect(() => parseCapability("vm")).toThrow(/not a capability/);
    expect(() => parseCapability("vm:")).toThrow(/not a capability/);
    expect(() => resolveCapability({}, "nope:missing")).toThrow(/unregistered/);
  });
});
