import { describe, expect, it, vi } from "vitest";
import { CLPR_WIRING } from "#clpr/wiring/run.js";
import { definedPair } from "#clpr/wiring/pairs.js";
import { relayInto, relaysInto } from "./channel-relays.js";

const net = (network: string) => ({ network });

/** The env setup leaves after opening every channel of each pair. */
const wired = (...pairs: [string, string][]) =>
  Object.fromEntries(pairs.flatMap(([a, b]) => definedPair(a, b).channels.map((c) => [c.idKey, "0x01"])));
const releasesInto = (network: string, env: NodeJS.ProcessEnv) => relaysInto(net(network), env).map((r) => r.release).sort();

describe("relaysInto", () => {
  it("names every relay of the network on the pairs the run wired, not just the one a channel names", () => {
    const env = wired(["besu1", "besu3"], ["besu1", "besu2"]);
    expect(releasesInto("besu1", env)).toEqual(["clpr-relay-besu", "clpr-relay-besu1-besu3"]);
    expect(relayInto(net("besu1"), net("besu3"), "main").release).toBe("clpr-relay-besu1-besu3");
  });

  it("names a relay that serves the network only on a channel of its own, once", () => {
    const env = wired(["besu1", "besu2"]);
    expect(releasesInto("besu2", env)).toEqual(["clpr-relay-besu", "clpr-relay-besu2"]);
  });

  it("names the base relay and the besu relay into besu1 when besu1 pairs with hiero1 and besu2", () => {
    const env = wired(["besu1", "hiero1"], ["besu1", "besu2"]);
    expect(releasesInto("besu1", env)).toEqual(["clpr-relay", "clpr-relay-besu"]);
  });

  it("names none for a network with no wired pair", () => {
    expect(releasesInto("besu1", {})).toEqual([]);
  });
});

describe("relayInto", () => {
  it("names the relay that submits the peer's bundles to a side of a dedicated channel", () => {
    expect(relayInto(net("besu2"), net("besu1"), "adversarial-2").release).toBe("clpr-relay-besu2");
    expect(relayInto(net("besu2"), net("besu1"), "backlog").release).toBe("clpr-relay-besu2");
    expect(relayInto(net("besu1"), net("besu2"), "adversarial-2").release).toBe("clpr-relay-besu");
  });

  it("names the one relay that serves both sides of a single-relay channel", () => {
    expect(relayInto(net("besu2"), net("besu1"), "single-relay").release).toBe("clpr-relay-besu");
  });

  it("falls back to the side's relay for a channel without relays of its own", () => {
    expect(relayInto(net("besu1"), net("hiero1"), "main").release).toBe("clpr-relay");
  });

  it("names a generated pair's relay after both networks", () => {
    expect(relayInto(net("besu2"), net("hiero1"), "main").release).toBe("clpr-relay-besu2-hiero1");
  });

  it("refuses a side no relay submits to, a channel the pair doesn't define, and a pair its own scripts wire", () => {
    expect(() => relayInto(net("hiero1"), net("besu1"), "main")).toThrow(/no relay submits besu1's bundles to hiero1/);
    expect(() => relayInto(net("besu2"), net("besu1"), "close-from-hiero")).toThrow(/defines no "close-from-hiero" channel/);
    const scripted = vi.spyOn(CLPR_WIRING, "pair").mockReturnValue("scripts");
    try {
      expect(() => relayInto(net("besu4"), net("besu3"), "main")).toThrow(/wired by its own setup scripts/);
    } finally {
      scripted.mockRestore();
    }
  });
});
