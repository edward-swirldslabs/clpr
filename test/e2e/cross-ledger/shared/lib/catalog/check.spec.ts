import { describe, expect, it } from "vitest";
import { checkCatalog, expiredValues, GUIDES, type CheckId, type CheckInput, type Finding } from "./check.js";
import { parseAreaFile, type AreaFile } from "./parse.js";
import type { BindingScan, FacetCall } from "./bindings.js";
import type { TestTitle } from "./collect.js";

type BindingScanProblem = BindingScan["problems"][number];

// Fixture area files: a source → target pattern in the defaults, then the cases each test states.

const DEFAULTS = `defaults:
  roles:
    source: { requires: [role:clpr/endpoint] }
    target: { requires: [role:clpr/endpoint] }
  routes:
    - { name: in, from: source, to: target }
  requires: [topology:direct/two-relays, env:local]`;

/** One case section. Every case starts from a valid minimal one. */
function section(id: string, fields: Record<string, string> = {}): string {
  const body = Object.entries({ title: `"a case"`, tags: "[class:happy]", status: "{ lifecycle: implemented }", ...fields })
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `\n### ${id} — a case\n\n\`\`\`yaml case\nid: ${id}\n${body}\n\`\`\`\n`;
}

function area(file: string, ...sections: string[]): AreaFile {
  const product = file.split("/")[2];
  const name = file.split("/").at(-1)!.replace(".md", "");
  return parseAreaFile(`---\narea: ${product}/${name}\nowner: t\n${DEFAULTS}\n---\n# X\n\n## Cases\n${sections.join("")}`, file, product);
}

const RELAY = "docs/test-catalog/clpr/relay.md";
const SWAP = "docs/test-catalog/clpr/swap.md";
const PINGPONG = "docs/test-catalog/clpr/pingpong.md";

function title(file: string, line: number, ids: string[], extra: Partial<TestTitle> = {}): TestTitle {
  return { file, line, ids, kind: file.endsWith(".test.ts") ? "e2e" : "unit", ...extra };
}

function run(areas: AreaFile[], extra: Partial<CheckInput> = {}): Finding[] {
  return checkCatalog({ areas, problems: [], scenarios: [], titles: [], productImports: [], today: "2026-11-01", ...extra });
}

/** One check's findings, as `<level> <file>:<line> <message>`. */
const only = (findings: Finding[], check: CheckId) =>
  findings.filter((f) => f.check === check).map((f) => `${f.level} ${f.file ?? ""}:${f.line ?? ""} ${f.message}`);

describe("schema", () => {
  it("reports each parse problem, linking the case-fields guide unless the problem names its own", () => {
    const unregistered = `X2: requires.0: unregistered capability "proof:comet-bft" (catalog/capabilities.ts) → see ${GUIDES.capability}`;
    const findings = run([], {
      problems: [
        { file: RELAY, line: 9, message: "X1: tags: needs exactly one class: tag, has 0" },
        { file: RELAY, line: 20, message: unregistered },
      ],
    });
    expect(findings.filter((f) => f.check === "schema").map((f) => [f.level, f.line, f.guide])).toEqual([
      ["error", 9, GUIDES.caseFields],
      ["error", 20, undefined],
    ]);
  });
});

describe("vocabulary", () => {
  it("expires a provisional value the day after its date", () => {
    const registry = {
      axis: {
        values: {
          old: { description: "d", status: "provisional" as const, expires: "2026-10-31" },
          today: { description: "d", status: "provisional" as const, expires: "2026-11-01" },
          active: { description: "d" },
        },
      },
    };
    expect(expiredValues(registry, "2026-11-01")).toEqual([{ ref: "axis:old", expires: "2026-10-31" }]);
  });
});

describe("orphans", () => {
  it("warns about a value nothing provides and nothing requires", () => {
    const orphans = only(run([]), "orphans");
    expect(orphans).toContain("warning catalog/capabilities/clpr.ts: fee:token: no network, scenario or case refers to it");
    expect(orphans.some((o) => o.includes("vm:evm/besu"))).toBe(false); // besu1 declares it
    expect(orphans.some((o) => o.includes("prover:"))).toBe(false); // every edge value has an implementation
  });

  it("counts a case that requires the value as using it", () => {
    const needsToken = area(RELAY, section("X1", { roles: "{ source: { requires: [role:clpr/endpoint, fee:token] }, target: { requires: [role:clpr/endpoint] } }" }));
    expect(only(run([needsToken]), "orphans").some((o) => o.includes("fee:token"))).toBe(false);
  });
});

describe("IDs", () => {
  it("rejects an ID twice in one product, wherever the second one is", () => {
    const findings = run([area(RELAY, section("X1")), area(SWAP, section("X1"))]);
    expect(only(findings, "ids")).toEqual([`error ${SWAP}:18 X1 is also the ID of the case at ${RELAY}:18`]);
  });

  it("resolves every reference to a case, qualified by product or not", () => {
    const findings = run([
      area(
        RELAY,
        section("X1", { coveredBy: `[{ case: NOPE1, kind: full, note: "n" }]`, status: "{ lifecycle: ready }" }),
        section("X2", { coveredBy: `[{ case: "clpr:P1", kind: partial, note: "n" }]`, status: "{ lifecycle: ready }" }),
        section("X3", { status: `{ lifecycle: implemented, gaps: [{ summary: "s", followUp: NOPE2 }] }` }),
        section("X4", { coveredBy: `[{ case: X3, kind: full, note: "n" }]`, status: "{ lifecycle: ready }" }),
      ),
      area(PINGPONG, section("P2", { roles: "{}", routes: "[]", requires: "[]" })),
    ]);
    expect(only(findings, "ids").map((f) => f.split(" ").slice(2).join(" "))).toEqual([
      "X1: coveredBy names NOPE1, which is not a case",
      "X2: coveredBy names clpr:P1, which is not a case",
      "X3: status.gaps.followUp names NOPE2, which is not a case",
    ]);
  });
});

describe("route inheritance", () => {
  it("rejects a synchronous rejection that inherits its file's legs", () => {
    const findings = run([
      area(RELAY, section("X1", { tags: "[class:reject-sync]" }), section("X2", { tags: "[class:reject-sync]", routes: "[]" }), section("X3")),
    ]);
    expect(only(findings, "route-inheritance")).toEqual([
      `error ${RELAY}:18 X1 is class:reject-sync but inherits the route legs in from its file's defaults: set routes: [] if it never leaves the source chain, or its own legs`,
    ]);
  });

  it("accepts a synchronous rejection that sets its own legs", () => {
    const own = section("X1", { tags: "[class:reject-sync]", routes: "[{ name: back, from: target, to: source }]" });
    expect(only(run([area(RELAY, own)]), "route-inheritance")).toEqual([]);
  });
});

describe("requires override", () => {
  it("warns when a case's own requires leaves out a value of its file's", () => {
    const findings = run([
      area(
        RELAY,
        section("X1", { requires: "[topology:direct/two-relays]" }),
        section("X2", { requires: "[topology:direct/two-relays, env:local, harness:relay-outage]" }),
        section("X3"),
      ),
    ]);
    expect(only(findings, "requires-override")).toEqual([
      `warning ${RELAY}:18 X1's requires leaves out env:local from its file's defaults: a case's requires replaces the defaults, so repeat each one the case still needs`,
    ]);
    expect(findings.find((f) => f.check === "requires-override")?.guide).toBe(GUIDES.addEntry);
  });
});

describe("sensitivity", () => {
  it("needs a reason to narrow varies or varyAt below the default", () => {
    const findings = run([
      area(
        RELAY,
        section("X1", { varies: "[source.vm]" }),
        section("X2", { varies: "[source.vm]", varyReason: `"only the source's EVM runs it"` }),
        section("X3", { varyAt: "{ vm: 1 }" }),
        section("X4", { varies: "[source.vm, source.clpr-service, target.vm, target.clpr-service, in.prover, in.verifier]" }),
      ),
    ]);
    expect(only(findings, "sensitivity").map((f) => f.split(" ")[2])).toEqual(["X1", "X3"]);
  });
});

describe("builds on", () => {
  it("takes only an earlier case of the same area, with the same roles, implemented when the later one is", () => {
    const findings = run([
      area(
        RELAY,
        section("X1"),
        section("X2", { roles: "{ source: { requires: [role:clpr/endpoint] } }", routes: "[]", requires: "[]" }),
        section("X3", { status: "{ lifecycle: ready }" }),
        section("X4", { buildsOn: "[X1]" }),
        section("X5", { buildsOn: "[X6]" }),
        section("X6"),
        section("X7", { buildsOn: "[Y1]" }),
        section("X8", { buildsOn: "[X2]" }),
        section("X9", { buildsOn: "[X3]" }),
        section("X10", { buildsOn: "[X3]", status: "{ lifecycle: ready }" }),
      ),
      area(SWAP, section("Y1")),
    ]);
    expect(only(findings, "builds-on").map((f) => f.slice(f.indexOf(" X") + 1))).toEqual([
      "X5: buildsOn names X6, which comes after it in clpr/relay: a case builds only on an earlier one",
      "X7: buildsOn names Y1, which is not a case of clpr/relay",
      "X8: buildsOn names X2, whose roles (source) differ from its own (source, target): they must share each binding",
      "X9: buildsOn names X3, which is ready: an implemented case builds only on implemented ones",
    ]);
    expect(findings.filter((f) => f.check === "builds-on").every((f) => f.level === "error" && f.guide === GUIDES.caseFields)).toBe(true);
  });
});

describe("engine boundary", () => {
  it("reports each import chain into product code", () => {
    const findings = run([], { productImports: [["shared/lib/catalog/a.ts", "shared/lib/b.ts", "clpr/lib/c.ts"]] });
    expect(only(findings, "boundary")).toEqual([
      "error shared/lib/catalog/a.ts: the catalog engine reaches product code: shared/lib/catalog/a.ts → shared/lib/b.ts → clpr/lib/c.ts",
    ]);
  });
});

describe("spec → code", () => {
  const cases = area(
    RELAY,
    section("X1"),
    section("X2"),
    section("X3"),
    section("X4", { status: "{ lifecycle: ready }" }),
    section("X5", { coveredBy: `[{ case: X1, kind: partial, note: "n" }]` }),
  );
  const titles = [title("clpr/test/relay.test.ts", 10, ["X1"]), title("clpr/test/spec/relay.spec.ts", 20, ["X2"])];

  it("fails an implemented case no listed test carries, from an e2e test or a unit spec", () => {
    expect(only(run([cases], { titles }), "spec-to-code")).toEqual([`error ${RELAY}:36 X3 is implemented, but no test title carries its ID`]);
  });
});

describe("code → spec", () => {
  const cases = area(RELAY, section("X1"));

  it("fails an e2e title without an ID or with an unknown one", () => {
    const titles = [
      title("clpr/test/relay.test.ts", 1, ["X1"]),
      title("clpr/test/relay.test.ts", 3, []),
      title("clpr/test/relay.test.ts", 5, ["X1", "NOPE"]),
      title("clpr/test/spec/codec.spec.ts", 6, []),
    ];
    expect(only(run([cases], { titles }), "code-to-spec")).toEqual([
      "error clpr/test/relay.test.ts:3 the test title carries no catalog ID",
      "error clpr/test/relay.test.ts:5 the test title carries NOPE, which is not in the clpr catalog",
    ]);
  });

  it("looks a shared spec's IDs up in every product, and reports a test registered for several bindings once", () => {
    const titles = [
      title("shared/lib/hash.spec.ts", 1, ["X1"]),
      title("shared/lib/hash.spec.ts", 2, ["ZZ1"]),
      title("clpr/test/a.test.ts", 3, []),
      title("clpr/test/a.test.ts", 3, []),
    ];
    expect(only(run([cases], { titles }), "code-to-spec")).toEqual([
      "error shared/lib/hash.spec.ts:2 the test title carries ZZ1, which is not in either product's catalog",
      "error clpr/test/a.test.ts:3 the test title carries no catalog ID",
    ]);
  });
});

describe("bound files", () => {
  const FILE = "clpr/test/relay.test.ts";
  const cases = area(
    RELAY,
    section("X1"),
    section("X2", { roles: "{ source: { requires: [role:clpr/endpoint, interface:evm] }, target: { requires: [role:clpr/endpoint] } }" }),
  );
  const scan = (facets: FacetCall[], problems: BindingScanProblem[] = []) => ({
    file: FILE,
    migrated: true,
    areas: ["clpr/relay"],
    problems,
    facets,
  });

  it("reports each binding problem under its check", () => {
    const bindings = [
      scan(
        [],
        [
          { line: 3, rule: "bindings", message: "registers a test with it: …" },
          { line: 5, rule: "facets", message: "reaches a handle's evm facet directly: …" },
        ],
      ),
    ];
    const findings = run([cases], { bindings });
    expect(only(findings, "bindings")).toEqual([`error ${FILE}:3 registers a test with it: …`]);
    expect(only(findings, "facets")).toEqual([`error ${FILE}:5 reaches a handle's evm facet directly: …`]);
  });

  it("fails a b.facet whose case doesn't require the interface on that role", () => {
    const bindings = [
      scan([
        { line: 7, ids: ["X1", "X2"], inCase: true, role: "source", iface: "evm" },
        { line: 9, ids: ["X2"], inCase: true, role: "dest", iface: "evm" },
      ]),
    ];
    expect(only(run([cases], { bindings }), "facets")).toEqual([
      `error ${FILE}:7 X1 calls b.facet("source", "evm"), but doesn't require interface:evm on source: add it to the role's requires`,
      `error ${FILE}:9 X2 calls b.facet("dest", "evm"), but dest is not one of its roles`,
    ]);
  });

  it("holds a hook's b.facet only to the cases that have its role", () => {
    const bindings = [scan([{ line: 7, ids: ["X1", "X2"], inCase: false, role: "dest", iface: "evm" }])];
    expect(only(run([cases], { bindings }), "facets")).toEqual([]);
  });

  it("fails a migrated file vitest couldn't list", () => {
    const collectFailures = [{ file: FILE, message: "vitest list exited 1:\nX9 is not a case of clpr/relay" }];
    expect(only(run([cases], { collectFailures }), "collect")).toEqual([`error ${FILE}: vitest list exited 1:\nX9 is not a case of clpr/relay`]);
  });
});
