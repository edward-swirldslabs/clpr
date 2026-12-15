import { describe, expect, it } from "vitest";
import { NETWORKS } from "#catalog/networks.js";
import { deriveEdge, edgeFacts, edgeHolds, edgeValues, hostOf, isUnsupported, type Edge } from "./edges.js";
import { nodeFacts, type FactSet } from "./facts.js";

const facts = Object.fromEntries(Object.values(NETWORKS).map((def) => [def.id, nodeFacts(def)]));

describe("edges between catalog networks", () => {
  // One row per direction: the two directions of a connection are different edges.
  it.each([
    ["besu1", "hiero1", "qbft", "qbft@hcn"],
    ["hiero1", "besu1", "hiero", "hiero@solidity"],
    ["besu1", "besu2", "qbft", "qbft@solidity"],
  ])("%s → %s runs prover:%s and verifier:%s", (a, b, prover, verifier) => {
    expect(deriveEdge(facts[a], facts[b])).toEqual({ prover, verifier });
  });

  // The edges that nothing implements: none among the catalog's networks.
  const UNSUPPORTED: Record<string, string> = {};

  it("derives both directions of every other pair of networks that hold a role", () => {
    const withRole = Object.keys(facts).filter((id) => NETWORKS[id].facts.role?.length);
    for (const a of withRole) {
      for (const b of withRole) {
        if (a === b) continue;
        const edge = deriveEdge(facts[a], facts[b]);
        const expected = UNSUPPORTED[`${a} → ${b}`];
        if (expected) expect(edge, `${a} → ${b}`).toEqual({ unsupported: expected });
        else expect(isUnsupported(edge), `${a} → ${b}`).toBe(false);
      }
    }
  });
});

describe("rotation", () => {
  // On A→B, rotation:followed holds where B's verifier follows A's signers (ROTATION_FOLLOWED_ON).
  it.each([
    ["besu3", "besu1", "qbft@solidity", true],
    ["besu3", "hiero1", "qbft@hcn", true],
    ["besu4", "besu1", "qbft@solidity", true],
    ["besu4", "hiero1", "qbft@hcn", true],
    ["besu1", "besu3", "qbft@solidity", false], // besu1's signers are null: nothing to follow
    ["hiero1", "besu3", "hiero@solidity", false],
  ])("%s → %s (verifier:%s) derives rotation:followed: %s", (a, b, verifier, followed) => {
    const edge = deriveEdge(facts[a], facts[b]);
    expect(edge).toEqual({ prover: verifier.split("@")[0], verifier, ...(followed ? { rotation: "followed" } : {}) });
  });

  it("derives none from a source whose signers are undeclared, or a value no row lists", () => {
    const { signers: _signers, ...undeclared } = facts.besu3;
    expect(deriveEdge(undeclared, facts.besu1)).toEqual({ prover: "qbft", verifier: "qbft@solidity" });
    expect(deriveEdge({ ...facts.besu3, signers: ["rotatable/other"] }, facts.besu1)).toEqual({ prover: "qbft", verifier: "qbft@solidity" });
  });
});

describe("an edge's values", () => {
  const followed: Edge = { prover: "qbft", verifier: "qbft@solidity", rotation: "followed" };
  const plain: Edge = { prover: "qbft", verifier: "qbft@hcn" };

  it("declares every edge axis, so an edge value it lacks is absent, not unknown", () => {
    expect(edgeFacts(plain)).toEqual({ prover: ["qbft"], verifier: ["qbft@hcn"], rotation: [] });
    expect(edgeValues(followed)).toEqual(["prover:qbft", "verifier:qbft@solidity", "rotation:followed"]);
  });

  it("holds a leg's requirements only where the edge provides every one", () => {
    expect(edgeHolds(followed, ["rotation:followed", "prover:qbft"])).toBe(true);
    expect(edgeHolds(plain, ["rotation:followed"])).toBe(false);
    expect(edgeHolds(plain, [])).toBe(true);
  });
});

describe("unsupported edges", () => {
  // A network whose proof has no prover implementation.
  const unproven: FactSet = { proof: ["other"], "clpr-service": ["solidity"] };

  it("has no prover for a proof nothing builds, though edges into that network still derive", () => {
    expect(deriveEdge(unproven, facts.besu1)).toEqual({ unsupported: "no prover for other" });
    expect(deriveEdge(facts.besu1, unproven)).toEqual({ prover: "qbft", verifier: "qbft@solidity" });
  });

  it("has no verifier on a host that implements none for the proof", () => {
    expect(deriveEdge(facts.besu1, { "clpr-service": ["native/other"] })).toEqual({ unsupported: "no verifier qbft@other" });
  });

  it("needs the source's proof and the destination's CLPR service", () => {
    expect(deriveEdge({}, facts.besu1)).toEqual({ unsupported: "the source declares no proof" });
    expect(deriveEdge(facts.besu1, { "clpr-service": [] })).toEqual({ unsupported: "the destination declares no CLPR service" });
  });
});

describe("hostOf", () => {
  it("is the last segment of the CLPR service's value", () => {
    expect(hostOf("solidity")).toBe("solidity");
    expect(hostOf("native/other")).toBe("other");
  });
});
