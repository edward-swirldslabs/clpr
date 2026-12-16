import { describe, expect, it } from "vitest";
import { parseCapability } from "./facts.js";
import { toCapabilities } from "./instances.js";
import { consumes, exercised, requirementsOf, signature, unprovided } from "./inventory.js";
import { matchCase } from "./match.js";
import type { TestCase } from "./parse.js";

const ROUND_TRIP: Pick<TestCase, "roles" | "routes" | "distinct" | "requires" | "varies" | "varyAt"> = {
  roles: { source: { requires: ["role:clpr/endpoint"] }, destination: { requires: ["role:clpr/endpoint"] } },
  routes: [
    { name: "out", from: "source", to: "destination" },
    { name: "back", from: "destination", to: "source" },
  ],
  distinct: [["source", "destination"]],
  requires: [],
};

const direct = (a: string, b: string) =>
  toCapabilities({ networks: [a, b], connections: [{ name: "main", endpoints: [a, b], topology: "two-relays" }] });

/** The signature of each binding of `c` on `s`, by `<source>><destination>`. */
function signatures(c: typeof ROUND_TRIP, s: ReturnType<typeof direct>): Record<string, string> {
  return Object.fromEntries(matchCase(c, s).map((b) => [`${b.roles.source}>${b.roles.destination}`, signature(c, s, b)]));
}

describe("signature", () => {
  it("is equal for bindings that agree on every sensitive slot and the topology", () => {
    const besu = signatures(ROUND_TRIP, direct("besu1", "besu2"));
    expect(besu["besu1>besu2"]).toBe(besu["besu2>besu1"]);
    expect(besu["besu1>besu2"]).toContain("topology=direct/two-relays");
  });

  it("tells the directions of a pair apart where a sensitive slot differs", () => {
    const mixed = signatures(ROUND_TRIP, direct("besu1", "hiero1"));
    expect(mixed["besu1>hiero1"]).not.toBe(mixed["hiero1>besu1"]);
  });

  it("compares only the slots a case varies, at the depth its varyAt sets", () => {
    const onDestination = { ...ROUND_TRIP, varies: ["destination.vm"] };
    const mixed = signatures(onDestination, direct("besu1", "hiero1"));
    expect(mixed["besu1>hiero1"]).toContain("destination.vm=evm/hiero");
    expect(mixed["besu1>hiero1"]).not.toContain("source.");
    const family = signatures({ ...onDestination, varyAt: { vm: 1 } }, direct("besu1", "hiero1"));
    expect(family["besu1>hiero1"]).toBe(family["hiero1>besu1"]);
  });
});

describe("route requirements", () => {
  // The rotation cases' shape: the leg into the destination requires that its anchor follows the source's set.
  const ROTATION = { ...ROUND_TRIP, routes: [{ name: "out", from: "source", to: "destination", requires: ["rotation:followed"] }] };
  const PLAIN = { ...ROUND_TRIP, routes: [{ name: "out", from: "source", to: "destination" }] };
  const rotating = direct("besu3", "besu1");

  it("counts in what a case requires and consumes", () => {
    expect(requirementsOf(ROTATION)).toContainEqual({ axis: "rotation", value: "followed" });
    expect(consumes(ROTATION, parseCapability("rotation:followed"))).toBe(true);
    expect(consumes(PLAIN, parseCapability("rotation:followed"))).toBe(false);
  });

  it("is exercised where a leg requires it, not wherever a leg traverses an edge that provides it", () => {
    const required = matchCase(ROTATION, rotating);
    expect(required.map((b) => b.roles.source)).toEqual(["besu3"]);
    expect(exercised(ROTATION, rotating, required[0])).toContain("rotation:followed");
    const plain = matchCase(PLAIN, rotating).find((b) => b.roles.source === "besu3")!;
    expect(exercised(PLAIN, rotating, plain)).not.toContain("rotation:followed");
    expect(exercised(PLAIN, rotating, plain)).toContain("verifier:qbft@solidity");
  });

  it("is unprovided where no connection derives an edge that provides it, in either direction", () => {
    expect(unprovided(ROTATION, [direct("besu1", "hiero1")])).toEqual(["rotation:followed"]);
    expect(unprovided(ROTATION, [direct("besu1", "besu3")])).toEqual([]);
  });
});
