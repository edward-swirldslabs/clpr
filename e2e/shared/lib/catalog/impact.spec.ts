import { describe, expect, it } from "vitest";
import { IMPACT, IMPACT_MAPS, type ImpactMap } from "#catalog/impact.js";
import { CAPABILITIES } from "#catalog/capabilities.js";
import { parseCapability } from "./facts.js";
import { affects, editedNetworks, focusOf, globToRegExp, impactMapFor, impactOf, provides, ruleFor } from "./impact.js";

const MAP: ImpactMap = {
  repo: "fixture",
  products: ["clpr"],
  rules: [
    { paths: ["docs/cases/clpr/**"], products: ["clpr"], scope: "none", reason: "CLPR's cases" },
    { paths: ["**/*.md", "docs/**"], products: [], scope: "none", reason: "prose" },
    { paths: ["clpr/test/**/*.test.ts", "clpr/{a,b}.ts"], products: ["clpr"], scope: "none", reason: "CLPR's tests" },
    { paths: ["other/**"], products: [], scope: "none", reason: "no run's" },
  ],
};

describe("globs", () => {
  const matches = (glob: string, path: string) => globToRegExp(glob).test(path);

  it("crosses directories with ** only", () => {
    expect(matches("clpr/test/**/*.test.ts", "clpr/test/a.test.ts")).toBe(true);
    expect(matches("clpr/test/**/*.test.ts", "clpr/test/transport/a.test.ts")).toBe(true);
    expect(matches("clpr/test/*.test.ts", "clpr/test/transport/a.test.ts")).toBe(false);
    expect(matches("docs/**", "docs/a/b/c.png")).toBe(true);
    expect(matches("docs/**", "docs")).toBe(false);
  });

  it("matches a leading dot like any other character", () => {
    expect(matches("**/*.md", ".github/x.md")).toBe(true);
    expect(matches("**/*.md", "README.md")).toBe(true);
    expect(matches("shared/test/**", "shared/test/.fixtures/a")).toBe(true);
  });

  it("takes either side of {a,b}, and the rest literally", () => {
    expect(matches("{clpr,other}/{docs,reports}/**", "other/reports/r.json")).toBe(true);
    expect(matches("{clpr,other}/{docs,reports}/**", "shared/docs/r.json")).toBe(false);
    expect(matches(".github/CODEOWNERS", ".github/CODEOWNERS")).toBe(true);
    expect(matches("a.b", "axb")).toBe(false);
  });
});

describe("change impact", () => {
  it("decides each path by the first rule that matches it", () => {
    expect(ruleFor(MAP, "docs/cases/clpr/area.md")?.reason).toBe("CLPR's cases");
    expect(ruleFor(MAP, "docs/cases/other/area.md")?.reason).toBe("prose");
    expect(ruleFor(MAP, "other/README.md")?.reason).toBe("prose");
    expect(ruleFor(MAP, "other/x.ts")?.reason).toBe("no run's");
    expect(ruleFor(MAP, "clpr/b.ts")?.reason).toBe("CLPR's tests");
  });

  it("gives a path no rule matches every product the map serves", () => {
    expect(impactOf(MAP, ["shared/lib/x.ts", "clpr/lib/y.ts"])).toEqual([
      { path: "shared/lib/x.ts", products: ["clpr"], scope: "unmapped" },
      { path: "clpr/lib/y.ts", products: ["clpr"], scope: "unmapped" },
    ]);
  });

  it("affects a product when any path does, and names those paths", () => {
    const clpr = affects(MAP, ["README.md", "clpr/test/a.test.ts", "other/x.ts"], "clpr");
    expect(clpr.affected).toBe(true);
    expect(clpr.by.map((i) => i.path)).toEqual(["clpr/test/a.test.ts"]);
    expect(clpr.impact).toHaveLength(3);
    expect(affects(MAP, ["README.md", "other/x.ts"], "clpr").affected).toBe(false);
  });

  it("affects nothing with paths no run reads, or no paths", () => {
    expect(affects(MAP, ["docs/x.md", "LICENSE.md"], "clpr").affected).toBe(false);
    expect(affects(MAP, [], "clpr").affected).toBe(false);
  });
});

describe("focus", () => {
  // A sibling's map: no rule names products, so each path affects the map's.
  const SIBLING: ImpactMap = {
    repo: "sibling",
    products: ["clpr"],
    rules: [
      { paths: ["src/qbft/**"], affects: ["prover:qbft", "verifier:qbft@solidity"], scope: "specific", reason: "QBFT" },
      { paths: ["src/other/**"], products: [], affects: ["verifier:qbft@hcn"], scope: "specific", reason: "a verifier no run uses" },
      { paths: ["src/widget/**"], affects: ["component:widget"], scope: "component", reason: "a component" },
      { paths: ["src/core/**"], affects: ["verifier:*@solidity"], scope: "shared", reason: "every verifier" },
      { paths: ["test/**"], scope: "none", reason: "tests" },
    ],
  };

  it("gives a rule without products the map's, and a path no rule matches the scope unmapped", () => {
    expect(impactOf(SIBLING, ["src/qbft/A.java", "build.gradle"]).map(({ path, products, scope }) => ({ path, products, scope }))).toEqual([
      { path: "src/qbft/A.java", products: ["clpr"], scope: "specific" },
      { path: "build.gradle", products: ["clpr"], scope: "unmapped" },
    ]);
  });

  it("collects each specific or component value with its paths, and the shared and unmapped paths as broad", () => {
    const impact = impactOf(SIBLING, ["src/qbft/A.java", "src/qbft/B.java", "src/widget/S.sol", "src/core/C.sol", "build.gradle", "test/T.java"]);
    const focus = focusOf(impact, "clpr", ["prover:qbft"]);
    expect([...focus.values]).toEqual([
      ["prover:qbft", ["--focus", "src/qbft/A.java", "src/qbft/B.java"]],
      ["verifier:qbft@solidity", ["src/qbft/A.java", "src/qbft/B.java"]],
      ["component:widget", ["src/widget/S.sol"]],
    ]);
    expect(focus.broad).toEqual(["src/core/C.sol", "build.gradle"]);
  });

  it("leaves out the paths whose rule doesn't name the product", () => {
    expect([...focusOf(impactOf(SIBLING, ["src/other/V.java"]), "clpr").values]).toEqual([]);
  });

  it("finds a value at or below the one named, and any value a * matches", () => {
    const present = new Set(["vm:evm/besu", "verifier:qbft@solidity", "prover:qbft"]);
    expect(provides(present, "vm:evm")).toBe(true);
    expect(provides(present, "verifier:*@solidity")).toBe(true);
    expect(provides(present, "verifier:*@hcn")).toBe(false);
    expect(provides(present, "prover:hiero")).toBe(false);
  });
});

describe("impact maps", () => {
  it("finds a repo's map, and gives a repo without one an empty map, so each of its paths is unmapped", () => {
    expect(impactMapFor()).toBe(IMPACT);
    expect(impactMapFor("clpr")).toBe(IMPACT);
    const none = impactMapFor("some-sibling");
    expect(none).toEqual({ repo: "some-sibling", products: ["clpr"], rules: [] });
    expect(impactOf(none, ["src/Thing.sol"])[0].scope).toBe("unmapped");
  });

  it("keeps this repo's paths free of focus", () => {
    expect(IMPACT.rules.every((rule) => rule.scope === "none" && rule.affects === undefined)).toBe(true);
  });

  it("registers each map under its repo, and spells every value a rule affects in the registry", () => {
    for (const [repo, map] of Object.entries(IMPACT_MAPS)) {
      expect(map.repo).toBe(repo);
      for (const rule of map.rules) {
        if (rule.scope === "specific" || rule.scope === "component") expect(rule.affects?.length, `${repo}: ${rule.reason}`).toBeGreaterThan(0);
        if (rule.scope === "component") expect(rule.affects!.every((v) => v.startsWith("component:"))).toBe(true);
        for (const value of rule.affects ?? []) {
          if (value.includes("*")) expect(Object.hasOwn(CAPABILITIES, value.split(":")[0]), value).toBe(true);
          else expect(() => parseCapability(value)).not.toThrow();
        }
      }
    }
  });
});

describe("edited networks", () => {
  const BASE = {
    besu1: { id: "besu1", facts: { proof: "qbft" } },
    eth1: { id: "eth1", facts: { proof: "ethereum" } },
    gone: { id: "gone", facts: {} },
  };

  it("names the entries a change adds or edits, in the head's order", () => {
    const head = { besu9: { id: "besu9", facts: {} }, besu1: { id: "besu1", facts: { proof: "qbft" } }, eth1: { id: "eth1", facts: { proof: "ethereum", vm: "evm/geth" } } };
    expect(editedNetworks(BASE, head)).toEqual(["besu9", "eth1"]);
  });

  it("compares entries by value, so an unchanged copy isn't edited, and leaves a removed one out", () => {
    expect(editedNetworks(BASE, structuredClone({ besu1: BASE.besu1, eth1: BASE.eth1 }))).toEqual([]);
    expect(editedNetworks(BASE, {})).toEqual([]);
  });
});
