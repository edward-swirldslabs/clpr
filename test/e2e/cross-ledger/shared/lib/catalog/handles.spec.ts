import { describe, expect, it } from "vitest";
import { CAPABILITIES } from "#catalog/capabilities.js";
import { HANDLES } from "#catalog/handles.js";
import { NETWORKS } from "#catalog/networks.js";
import { levelOf, nodeFacts, resolveCapability, type FactSet } from "./facts.js";
import { formatHandleGap, implementationFor, isHandleKind, missingHandles, roleKind } from "./handles.js";

const ENDPOINT = { requires: ["role:clpr/endpoint", "clpr-service:solidity"] };
// A role that requires no role value names no handle kind.
const KINDLESS = { requires: ["clpr-service:solidity"] };

describe("the handle implementations", () => {
  it("are keyed by registered role values, and require registered node values", () => {
    for (const [kind, implementations] of Object.entries(HANDLES)) {
      expect(Object.keys(CAPABILITIES.role.values), kind).toContain(kind);
      for (const impl of Object.values(implementations)) {
        for (const ref of impl.requires) expect(levelOf(ref), `${kind}: ${ref}`).toBe("node");
      }
    }
  });

  it("fit every catalog network that holds the role, so no binding there is ineligible", () => {
    for (const def of Object.values(NETWORKS)) {
      for (const kind of def.facts.role ?? []) {
        if (!isHandleKind(kind)) continue;
        expect(implementationFor(kind, nodeFacts(def)), `${kind} on ${def.id}`).toBeDefined();
      }
    }
  });
});

describe("roleKind", () => {
  it("is the role value a role requires", () => {
    expect(roleKind(ENDPOINT.requires)).toBe("clpr/endpoint");
    expect(roleKind(["clpr-service:solidity"])).toBeUndefined();
  });
});

describe("implementationFor", () => {
  it("picks a CLPR endpoint's implementation by its CLPR service", () => {
    expect(implementationFor("clpr/endpoint", nodeFacts(NETWORKS.besu1))).toBe("solidity");
    expect(implementationFor("clpr/endpoint", nodeFacts(NETWORKS.eth1))).toBe("solidity");
    expect(implementationFor("clpr/endpoint", nodeFacts(NETWORKS.hiero1))).toBe("hiero");
  });

  it("needs each requirement provided: an undeclared axis is not enough", () => {
    const undeclared: FactSet = { ...nodeFacts(NETWORKS.besu1) };
    delete undeclared.interface;
    expect(resolveCapability(undeclared, "interface:evm")).toBe("unknown");
    expect(implementationFor("clpr/endpoint", undeclared)).toBeUndefined();
  });
});

describe("missingHandles", () => {
  const facts: Record<string, FactSet> = {
    besu1: nodeFacts(NETWORKS.besu1),
    hiero1: nodeFacts(NETWORKS.hiero1),
    // An endpoint reached only over HAPI: no clpr/endpoint implementation fits it.
    hapiOnly: { ...nodeFacts(NETWORKS.besu1), interface: ["hapi"] },
  };
  const factsOf = (network: string) => facts[network];

  it("is empty when every role's network fits an implementation", () => {
    expect(missingHandles({ source: ENDPOINT, destination: { requires: ["role:clpr/endpoint"] } }, { source: "besu1", destination: "hiero1" }, factsOf)).toEqual([]);
  });

  it("names each role whose network fits none, with what the implementations need", () => {
    const gaps = missingHandles({ source: ENDPOINT, destination: { requires: ["role:clpr/endpoint"] } }, { source: "hapiOnly", destination: "hiero1" }, factsOf);
    expect(gaps.map(formatHandleGap)).toEqual([
      "source on hapiOnly: no clpr/endpoint handle implementation fits (solidity needs clpr-service:solidity + interface:evm; hiero needs clpr-service:native/hcn + interface:evm)",
    ]);
  });

  it("doesn't check a role that names no handle kind", () => {
    expect(missingHandles({ source: KINDLESS }, { source: "hapiOnly" }, factsOf)).toEqual([]);
  });
});
