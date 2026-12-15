import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { hasSchedule, loadCatalog, parseAreaFile, readCatalog, TEST_CATALOG_DIR, withSchedule } from "./parse.js";

// A fixture area file: a source → middle → destination pattern in its defaults, then one section per case.
const FILE = "docs/test-catalog/clpr/relay/fx.md";

const FRONTMATTER = `---
area: clpr/fx
owner: clpr-e2e
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint] }
    destination: { requires: [role:clpr/endpoint] }
    middle:         { requires: [role:clpr/endpoint] }
  routes:
    - { name: in,  from: source, to: middle }
    - { name: out, from: middle,    to: destination }
  distinct: [[source, destination]]
  requires: [topology:direct/two-relays, env:local]
---
# FX — test specification

## Cases
`;

/** A case's block fields, as YAML source. Every case starts from a valid minimal one. */
const MINIMAL: Record<string, string> = {
  title: `"RELAY {source} → {destination}"`,
  tags: "[class:happy]",
  status: "{ lifecycle: implemented }",
};

function section(id: string, fields: Record<string, string> = {}, heading = id): string {
  const body = Object.entries({ ...MINIMAL, ...fields })
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `\n### ${heading} — a case\n\n\`\`\`yaml case\nid: ${id}\n${body}\n\`\`\`\n\n**Asserts.** Something.\n`;
}

const parse = (...sections: string[]) => parseAreaFile(FRONTMATTER + sections.join(""), FILE, "clpr");

describe("area file parsing", () => {
  it("merges the file's defaults into each case, a field the case sets replacing its default", () => {
    const { area, owner, cases } = parse(section("X1"), section("X2", { routes: "[]", requires: "[topology:direct/two-relays]" }));
    expect({ area, owner }).toEqual({ area: "clpr/fx", owner: "clpr-e2e" });
    const [x1, x2] = cases;
    expect(x1).toMatchObject({ id: "X1", product: "clpr", area: "clpr/fx", file: FILE });
    expect(x1.routes.map((r) => r.name)).toEqual(["in", "out"]);
    expect(x1.requires).toEqual(["topology:direct/two-relays", "env:local"]);
    expect(x2.routes).toEqual([]);
    expect(x2.requires).toEqual(["topology:direct/two-relays"]);
    expect(Object.keys(x2.roles)).toEqual(["source", "destination", "middle"]);
    expect(x2.distinct).toEqual([["source", "destination"]]);
  });

  it("keeps the file's defaults, and the pattern fields each case sets itself", () => {
    const { defaults, cases } = parse(section("X1"), section("X2", { routes: "[]", requires: "[topology:direct/two-relays]" }));
    expect(defaults.requires).toEqual(["topology:direct/two-relays", "env:local"]);
    expect(cases.map((c) => c.overrides)).toEqual([[], ["routes", "requires"]]);
  });

  it("reports the line of each case's block", () => {
    const text = FRONTMATTER + section("X1");
    const fence = text.split("\n").indexOf("```yaml case") + 1;
    expect(parseAreaFile(text, FILE, "clpr").cases[0].line).toBe(fence);
  });

  it("accepts the documented optional fields", () => {
    const [x1] = parse(
      section("X1", {
        varies: "[source.vm, in.prover]",
        varyReason: `"only the source's VM and the inbound proof change the path"`,
        varyAt: "{ vm: 1 }",
        tags: "[class:failure-ack, probe, slow, usecase:clpr/example]",
        status: `{ lifecycle: implemented, gaps: [{ summary: "a gap", followUp: X2 }], upstream: { coveredBy: "an upstream suite", scope: "what remains" }, pin: { issue: "https://github.com/o/r/issues/1" } }`,
        priority: "P1",
        star: "true",
        refs: `["#1", "#2:E1-A1", "spec-2026-01-01:X1"]`,
        coveredBy: `[{ case: clpr:X3, kind: partial, note: "a note" }]`,
        buildsOn: "[X0, X-1]",
      }),
    ).cases;
    expect(x1.varies).toEqual(["source.vm", "in.prover"]);
    expect(x1.buildsOn).toEqual(["X0", "X-1"]);
  });

  it("allows ${…} in-test parameters in a title", () => {
    const { cases } = parse(
      section("X1", { title: `"mutating \${field} on {source} changes the digest"` }),
      section("X2"),
    );
    expect(cases.map((c) => c.id)).toEqual(["X1", "X2"]);
  });

  it("keeps scheduling requirements apart from real ones, and applies them on request", () => {
    const [x1, x2] = parse(
      section("X1", {
        roles: "{ source: { requires: [role:clpr/endpoint], schedule: [clpr-service:solidity] }, destination: { requires: [role:clpr/endpoint] }, middle: { requires: [role:clpr/endpoint] } }",
        schedule: "[fee:native]",
      }),
      section("X2"),
    ).cases;
    expect(x1.roles.source).toEqual({ requires: ["role:clpr/endpoint"], schedule: ["clpr-service:solidity"] });
    expect(x1.requires).toEqual(["topology:direct/two-relays", "env:local"]);
    expect([hasSchedule(x1), hasSchedule(x2)]).toEqual([true, false]);
    const applied = withSchedule(x1);
    expect(applied.roles.source).toEqual({ requires: ["role:clpr/endpoint", "clpr-service:solidity"] });
    expect(applied.requires).toEqual(["topology:direct/two-relays", "env:local", "fee:native"]);
    expect(withSchedule(x2)).toMatchObject({ roles: x2.roles, requires: x2.requires });
  });

  it("keeps the edge values a route leg requires", () => {
    const [x1, x2] = parse(section("X1"), section("X2", { routes: "[{ name: in, from: source, to: middle, requires: [rotation:followed] }]" })).cases;
    expect(x1.routes[0]).toEqual({ name: "in", from: "source", to: "middle" });
    expect(x2.routes).toEqual([{ name: "in", from: "source", to: "middle", requires: ["rotation:followed"] }]);
  });

  it("accepts a case with no roles and no legs", () => {
    const text = FRONTMATTER.replace(/defaults:[\s\S]*?\n---/, "defaults: { roles: {}, routes: [] }\n---");
    const [x1] = parseAreaFile(text + section("X1", { title: `"a pure check"`, tags: "[class:conformance]" }), FILE, "clpr").cases;
    expect(x1).toMatchObject({ roles: {}, routes: [], distinct: [], requires: [] });
  });
});

describe("malformed cases", () => {
  it.each<[string, Record<string, string>, RegExp]>([
    ["a misspelled field", { varys: "[source.vm]" }, /\(top level\): Unrecognized key: "varys"/],
    ["a lifecycle outside the list", { status: "{ lifecycle: done }" }, /status\.lifecycle: Invalid option/],
    [
      "an unregistered capability, pointing at the guide",
      { roles: "{ source: { requires: [proof:comet-bft] } }" },
      /roles\.source\.requires\.0: unregistered capability "proof:comet-bft".*adding-a-capability-value/,
    ],
    ["an unregistered axis", { requires: "[chain:besu]" }, /requires\.0: unregistered capability axis "chain"/],
    ["a route to an undeclared role", { routes: "[{ name: in, from: source, to: middlee }]" }, /routes\.0\.to: "middlee" is not a role of this case/],
    ["a route declared twice", { routes: "[{ name: in, from: source, to: middle }, { name: in, from: middle, to: destination }]" }, /routes\.1\.name: route "in" is declared twice/],
    ["a distinct group naming an undeclared role", { distinct: "[[source, dest]]" }, /distinct\.0\.1: "dest" is not a role of this case/],
    ["a varies slot on neither a role nor a leg", { varies: "[sender.vm]", varyReason: `"r"` }, /"sender" in "sender\.vm" is neither a role nor a route/],
    ["an edge axis on a role slot", { varies: "[source.prover]", varyReason: `"r"` }, /a role slot takes a node axis, and prover is edge-level/],
    ["a node axis on a leg slot", { varies: "[in.vm]", varyReason: `"r"` }, /a leg slot takes an edge axis, and vm is node-level/],
    ["a scenario value on a role", { roles: "{ source: { requires: [topology:direct/two-relays] } }" }, /roles\.source\.requires\.0: topology:direct\/two-relays is scenario-level/],
    ["an edge value in the case's requires", { requires: "[verifier:qbft@hcn]" }, /requires\.0: verifier:qbft@hcn is edge-level: .*require it on the leg/],
    ["an edge value on a role", { roles: "{ source: { requires: [rotation:followed] } }" }, /roles\.source\.requires\.0: rotation:followed is edge-level: .*require it on the leg/],
    [
      "a node value on a route leg",
      { routes: "[{ name: in, from: source, to: middle, requires: [signers:rotatable] }]" },
      /routes\.0\.requires\.0: signers:rotatable is node-level: a route leg requires edge values; put node values in a role's requires/,
    ],
    [
      "a scenario value on a route leg",
      { routes: "[{ name: in, from: source, to: middle, requires: [topology:direct/two-relays] }]" },
      /routes\.0\.requires\.0: topology:direct\/two-relays is scenario-level: a route leg requires edge values; put scenario values in the case's requires/,
    ],
    ["an unregistered value on a route leg", { routes: "[{ name: in, from: source, to: middle, requires: [rotation:skipped] }]" }, /routes\.0\.requires\.0: unregistered capability "rotation:skipped"/],
    ["a scenario value in a role's schedule", { roles: "{ source: { requires: [], schedule: [topology:direct/two-relays] } }" }, /roles\.source\.schedule\.0: topology:direct\/two-relays is scenario-level/],
    ["an edge value in the case's schedule", { schedule: "[verifier:qbft@hcn]" }, /schedule\.0: verifier:qbft@hcn is edge-level/],
    ["a title placeholder that isn't a role", { title: `"RELAY {sender}"` }, /title: \{sender\} is not a role of this case/],
    ["no class tag", { tags: "[probe]" }, /tags: needs exactly one class: tag, has 0/],
    ["two class tags", { tags: "[class:happy, class:race]" }, /tags: needs exactly one class: tag, has 2/],
    ["an unknown tag", { tags: "[class:happy, flaky]" }, /tags\.1: "flaky" is not a tag/],
    ["a blocker that isn't B-<NAME>", { status: "{ lifecycle: proposed, blockedBy: [FAULT] }" }, /status\.blockedBy\.0: "FAULT" is not a blocker ID/],
    ["a pin without an issue URL", { status: `{ lifecycle: implemented, pin: { issue: "repo#1" } }` }, /status\.pin\.issue/],
    ["a varies entry that isn't a slot", { varies: "[source]" }, /varies\.0: "source" is not a slot/],
    ["a varyAt on an unregistered axis", { varyAt: "{ chain: 1 }" }, /varyAt: Unrecognized key: "chain"/],
    ["a buildsOn that isn't a list", { buildsOn: "X0" }, /buildsOn: Invalid input: expected array/],
    ["an empty buildsOn", { buildsOn: "[]" }, /buildsOn: Too small/],
    ["a buildsOn naming a product-qualified case", { buildsOn: "[clpr:X0]" }, /buildsOn\.0: "clpr:X0" is not a case ID/],
    ["a buildsOn naming a case twice", { buildsOn: "[X0, X0]" }, /buildsOn: names a case twice/],
  ])("rejects %s", (_label, fields, message) => {
    expect(() => parse(section("X1", fields))).toThrow(message);
  });

  it("names the file, line and case", () => {
    expect(() => parse(section("X1", { status: "{ lifecycle: done }" }))).toThrow(/relay\/fx\.md:\d+ X1: status\.lifecycle/);
  });

  it("rejects a block whose id differs from its heading's", () => {
    expect(() => parse(section("X2", {}, "X1"))).toThrow(/X2: id: the block's id differs from its heading's \(X1\)/);
  });

  it("rejects an area outside the file's product", () => {
    expect(() => parseAreaFile(FRONTMATTER.replace("area: clpr/fx", "area: other/fx") + section("X1"), FILE, "clpr")).toThrow(/area: "other\/fx" is not under the file's product, clpr\//);
  });

  it("rejects malformed YAML, and a frontmatter field it doesn't know", () => {
    expect(() => parse(section("X1", { roles: "{ source: [" }))).toThrow(/fx\.md:\d+ yaml case:/);
    expect(() => parseAreaFile(FRONTMATTER.replace("owner:", "team:"), FILE, "clpr")).toThrow(/frontmatter: .*Unrecognized key: "team"/);
  });

  it("reports every problem in one error", () => {
    let message = "";
    try {
      parse(section("X1", { status: "{ lifecycle: done }" }), section("X2", { tags: "[]" }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^2 problem\(s\) in the test catalog/);
    expect(message).toMatch(/X1: status\.lifecycle/);
    expect(message).toMatch(/X2: tags/);
  });
});

describe("reading a catalog", () => {
  it("returns every problem with its file and line, and the area files and cases that have none", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-read-"));
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    };
    write("clpr/relay/fx.md", FRONTMATTER + section("X1") + section("X2", { status: "{ lifecycle: done }" }));
    write("clpr/relay/broken.md", "no frontmatter\n");

    const { areas, problems } = readCatalog(dir);
    expect(areas.map((a) => [a.area, a.cases.map((c) => c.id)])).toEqual([["clpr/fx", ["X1"]]]);
    expect(problems.map((p) => [path.basename(p.file), p.line > 1, p.message.split(":")[0]])).toEqual([
      ["broken.md", false, "frontmatter"],
      ["fx.md", true, "X2"],
    ]);
    expect(() => loadCatalog(dir)).toThrow(/^2 problem\(s\) in the test catalog:\n {2}\S*broken\.md:1 frontmatter/);
  });
});

describe("the test catalog", () => {
  it("parses every case block in every product's area files", () => {
    // Count each product's fences independently, so a block the parser skipped can't pass unnoticed.
    const fences: Record<string, number> = {};
    for (const product of fs.readdirSync(TEST_CATALOG_DIR, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      fences[product.name] = 0;
      for (const entry of fs.readdirSync(path.join(TEST_CATALOG_DIR, product.name), { recursive: true, withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          const text = fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8");
          fences[product.name] += text.split("\n").filter((l) => l === "```yaml case").length;
        }
      }
    }
    const parsed: Record<string, number> = Object.fromEntries(Object.keys(fences).map((product) => [product, 0]));
    for (const c of loadCatalog()) parsed[c.product] += 1;
    expect(parsed).toEqual(fences);
    expect(Object.values(fences).every((n) => n > 0)).toBe(true);
  });
});
