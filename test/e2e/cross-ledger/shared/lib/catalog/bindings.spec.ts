import { describe, expect, it } from "vitest";
import { scanBindingSource } from "./bindings.js";

const FILE = "clpr/test/fixture.test.ts";
const IMPORT = `import { bindCases } from "#shared/catalog/runtime.js";\n`;

const scan = (source: string, file = FILE) => scanBindingSource(file, source);
const problems = (source: string) => scan(source).problems.map((p) => `${p.line} ${p.message}`);

describe("migrated files", () => {
  it("are the files that import bindCases from the runtime, by its alias or a relative path", () => {
    expect(scan(`import { describe } from "vitest";\nit("R1 — x", () => h.source.evm);`)).toMatchObject({ migrated: false, problems: [] });
    expect(scan(IMPORT).migrated).toBe(true);
    expect(scan(`import { bindCases as bind } from "../../shared/lib/catalog/runtime.js";\nbind("clpr/a", (b) => {});`)).toMatchObject({
      migrated: true,
      areas: ["clpr/a"],
    });
  });

  it("register their tests only through b.case", () => {
    expect(problems(`${IMPORT}bindCases("clpr/a", (b) => {\n  b.case("R1", () => {});\n  it.skip("R2 — y", () => {});\n});`)).toEqual([
      "4 registers a test with it.skip: a migrated file registers its tests only through b.case",
    ]);
  });

  it("reach a facet only through b.facet", () => {
    const source = `${IMPORT}bindCases("clpr/a", (b) => {
  b.case("R1", async () => {
    h.source.evm.client;
    h.source["hapi"];
    const { evm } = h.destination;
    b.facet("source", "evm").client;
  });
});`;
    expect(problems(source)).toEqual([
      `4 reaches a handle's evm facet directly: a migrated test reaches it only through b.facet(role, "evm")`,
      `5 reaches a handle's hapi facet directly: a migrated test reaches it only through b.facet(role, "hapi")`,
      `6 reaches a handle's evm facet directly: a migrated test reaches it only through b.facet(role, "evm")`,
    ]);
  });
});

describe("b.facet calls", () => {
  it("belong to the enclosing b.case, or in a hook to every case of the body (those with its role)", () => {
    const source = `${IMPORT}bindCases("clpr/a", (b) => {
  beforeAll(() => b.facet("middle", "hapi"));
  b.case("R1+R2", () => b.facet("source", "evm"), 1000);
  b.case("R3", () => undefined);
});`;
    expect(scan(source).facets).toEqual([
      { line: 3, ids: ["R1", "R2", "R3"], inCase: false, role: "middle", iface: "hapi" },
      { line: 4, ids: ["R1", "R2"], inCase: true, role: "source", iface: "evm" },
    ]);
  });

  it("name their role and interface literally, inside a case whose IDs are literal", () => {
    const source = `${IMPORT}const ROLE = "source";
bindCases("clpr/a", (b) => {
  b.case("R1", () => b.facet(ROLE, "evm"));
  b.case(ID, () => b.facet("source", "evm"));
});`;
    expect(problems(source)).toEqual([
      "4 b.facet takes its role and interface as string literals, so catalog:check can check them",
      "5 b.case takes its IDs as a string literal when its body calls b.facet, so catalog:check can read them",
    ]);
  });
});
