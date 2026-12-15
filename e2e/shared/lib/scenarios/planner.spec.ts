import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProvisioned, mergeValues, readGenerated } from "../state.js";
import { PROFILES } from "#catalog/profiles.js";
import { runPlanner } from "./planner.js";
import type { PresetDef, ProductWiring, SuiteCatalog } from "./types.js";

const PRESETS: PresetDef[] = [
  { id: "fx-pair", product: "clpr", networks: ["besu1", "besu2"] },
  { id: "fx-other", product: "clpr", networks: ["besu1", "hiero1", "eth1"], components: ["widget"], enabledByDefault: false },
];
const CATALOG: SuiteCatalog = { product: "clpr", presets: PRESETS, suiteFiles: {}, testPhases: [], suitePlacement: {} };

/** Wires besu1↔besu2 on the primitives and refuses every other pair. */
const WIRING: ProductWiring = {
  pair: (a, b) => (a === "besu1" && b === "besu2" ? "primitives" : { unwired: "not in the fixture" }),
  describe: (pairs) => pairs.map((p) => `pair ${p.a} ${p.b} ${p.channels.join(",")}`),
};

let out: string;
beforeEach(() => {
  out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
});
afterEach(() => vi.restoreAllMocks());

describe("record-provisioned", () => {
  let file: string;
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "planner-")), "generated.json");
  });

  it("records the selected presets' scenario instances, keeping the store's other sections", () => {
    mergeValues(file, { SOME_KEY: "kept" });
    runPlanner(CATALOG, ["record-provisioned", "--state-file", file]);
    expect(Object.keys(getProvisioned(file)?.scenarios ?? {})).toEqual(["direct-pair(besu1,besu2)"]);
    expect(readGenerated(file).values).toEqual({ SOME_KEY: "kept" });
  });

  it("adds to an earlier record, and a later write of the store keeps it", () => {
    runPlanner(CATALOG, ["record-provisioned", "--state-file", file]);
    runPlanner(CATALOG, ["record-provisioned", "--state-file", file, "--scenarios", "fx-other", "--networks", "hiero1,eth1"]);
    mergeValues(file, { LATER: "1" });
    const scenarios = getProvisioned(file)?.scenarios ?? {};
    expect(Object.keys(scenarios)).toEqual(["direct-pair(besu1,besu2)", "direct-pair(hiero1,eth1)"]);
    expect(scenarios["direct-pair(hiero1,eth1)"]).toEqual({
      product: "clpr",
      networks: ["hiero1", "eth1"],
      connections: [{ name: "main", endpoints: ["hiero1", "eth1"], topology: "two-relays" }],
      extraComponents: [],
    });
  });

  it("leaves out what the product's wiring can't wire", () => {
    const catalog: SuiteCatalog = {
      ...CATALOG,
      presets: [{ id: "fx-three", product: "clpr", networks: ["besu1", "besu2", "hiero1"] }],
      wiring: WIRING,
    };
    runPlanner(catalog, ["record-provisioned", "--state-file", file]);
    expect(Object.keys(getProvisioned(file)?.scenarios ?? {})).toEqual(["direct-pair(besu1,besu2)"]);
  });

  it("needs the state file", () => {
    expect(() => runPlanner(CATALOG, ["record-provisioned"])).toThrow(/--state-file/);
  });
});

describe("wiring", () => {
  const catalog: SuiteCatalog = {
    ...CATALOG,
    presets: [{ id: "fx-three", product: "clpr", networks: ["besu1", "besu2", "hiero1"], curated: ["connection-lifecycle"] }],
    wiring: WIRING,
  };

  it("prints the product's lines for the pairs on the primitives, with the channels the instances name", () => {
    runPlanner(catalog, ["wiring"]);
    expect(out).toBe("pair besu1 besu2 main,lifecycle\n");
  });

  it("prints nothing for a product without wiring", () => {
    runPlanner(CATALOG, ["wiring"]);
    expect(out).toBe("");
  });

  it("follows them with the product's lines per network, for the run's networks and components", () => {
    const perNetwork: SuiteCatalog = {
      ...catalog,
      presets: [...catalog.presets, PRESETS[1]],
      networkWiring: (networks, components) => [`net ${networks.join(",")} ${components.join(",")}`],
    };
    runPlanner(perNetwork, ["wiring", "--scenarios", "fx-three,fx-other"]);
    expect(out).toBe("pair besu1 besu2 main,lifecycle\nnet besu1,besu2,hiero1,eth1 widget\n");
  });

  it("lists the instances in the plan, and each it leaves out with the reason", () => {
    runPlanner(catalog, ["print-plan"]);
    expect(out).toContain("Wiring            : direct-pair(besu1,besu2), connection-lifecycle(besu1,besu2)\n");
    expect(out).toContain("Not wired         : direct-pair(besu1,hiero1): besu1↔hiero1: not in the fixture\n");
    expect(out).toContain("Not wired         : direct-pair(besu2,hiero1): besu2↔hiero1: not in the fixture\n");
  });
});

describe("a plan file's shard", () => {
  // Suite targets the existence check finds: any repo file does.
  const catalog: SuiteCatalog = { ...CATALOG, suiteFiles: { a: "clpr/scenarios.ts", b: "tsconfig.json", c: "package.json" }, wiring: WIRING };
  const pairInstance = {
    id: "direct-pair(besu1,besu2)",
    template: "direct-pair",
    networks: ["besu1", "besu2"],
    connections: [
      { name: "main", endpoints: ["besu1", "besu2"], topology: "direct" },
      { name: "lifecycle", endpoints: ["besu1", "besu2"], topology: "direct" },
    ],
    components: {},
  };
  const PLAN = {
    version: 1,
    profile: "nightly",
    product: "clpr",
    shards: [
      {
        id: "primary",
        networks: ["besu1", "besu2"],
        instances: [pairInstance],
        presets: ["fx-pair"],
        suites: { gating: ["a", "b"], nonGating: ["c"] },
        executions: [],
      },
      {
        id: "full",
        networks: ["besu1", "besu2", "hiero1"],
        components: { widget: ["besu1"] },
        instances: [pairInstance, { id: "direct-pair(besu1,hiero1)", template: "direct-pair", networks: ["besu1", "hiero1"], connections: [{ name: "main", endpoints: ["besu1", "hiero1"], topology: "direct" }], components: {} }],
        presets: [],
        suites: { gating: ["b"], nonGating: [] },
        executions: [],
      },
    ],
  };
  let dir: string;
  const write = (plan: unknown) => {
    const file = path.join(dir, `plan-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify(plan));
    return file;
  };
  const run = (argv: string[], env: Record<string, string>) => {
    out = "";
    runPlanner(catalog, argv, env);
    return out;
  };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "planner-"));
  });

  it("answers the stages' questions from the shard E2E_SHARD names", () => {
    const env = { E2E_PLAN: write(PLAN), E2E_SHARD: "full" };
    expect(run(["networks"], env)).toBe("besu1\nbesu2\nhiero1\n");
    expect(run(["components"], env)).toBe("widget\n");
    expect(run(["scenario-ids"], env)).toBe("");
    expect(run(["suites"], env)).toBe("tsconfig.json\n");
    expect(run(["suites", "--non-gating"], env)).toBe("");
    // The fixture's wiring refuses besu1↔hiero1, so only the pair on the primitives is a line.
    expect(run(["wiring"], env)).toBe("pair besu1 besu2 main,lifecycle\n");
    expect(run(["print-plan"], env)).toContain("Wiring            : direct-pair(besu1,besu2), direct-pair(besu1,hiero1)\n");

    const primary = { E2E_PLAN: env.E2E_PLAN, E2E_SHARD: "primary" };
    expect(run(["scenario-ids"], primary)).toBe("fx-pair\n");
    expect(run(["suites"], primary)).toBe("clpr/scenarios.ts\ntsconfig.json\n");
    expect(run(["suites", "--non-gating"], primary)).toBe("package.json\n");
    expect(run(["components"], primary)).toBe("");
  });

  it("gives the product's lines per network the shard's networks and components", () => {
    const perNetwork: SuiteCatalog = { ...catalog, networkWiring: (networks, components) => [`net ${networks.join(",")} ${components.join(",")}`] };
    out = "";
    runPlanner(perNetwork, ["wiring"], { E2E_PLAN: write(PLAN), E2E_SHARD: "full" });
    expect(out).toBe("pair besu1 besu2 main,lifecycle\nnet besu1,besu2,hiero1 widget\n");
  });

  it("records the shard's instances as provisioned", () => {
    const file = path.join(dir, "generated.json");
    run(["record-provisioned", "--state-file", file], { E2E_PLAN: write(PLAN), E2E_SHARD: "primary" });
    expect(getProvisioned(file)?.scenarios).toEqual({
      "direct-pair(besu1,besu2)": { product: "clpr", networks: ["besu1", "besu2"], connections: pairInstance.connections, extraComponents: [] },
    });
  });

  it("takes a plan's only shard without E2E_SHARD, and needs it to choose among several", () => {
    expect(run(["networks"], { E2E_PLAN: write({ ...PLAN, shards: [PLAN.shards[0]] }) })).toBe("besu1\nbesu2\n");
    expect(() => run(["networks"], { E2E_PLAN: write(PLAN) })).toThrow("has several shards (primary, full): set E2E_SHARD");
  });

  it("refuses a skipped plan, another product's, and a selection that disagrees with it", () => {
    expect(() => run(["networks"], { E2E_PLAN: write({ ...PLAN, shards: [], skipped: "the diff doesn't affect clpr" }) })).toThrow(
      "runs nothing: the diff doesn't affect clpr",
    );
    expect(() => run(["networks"], { E2E_PLAN: write({ ...PLAN, product: "other" }), E2E_SHARD: "primary" })).toThrow("plans other, not clpr");
    const env = { E2E_PLAN: write(PLAN), E2E_SHARD: "primary" };
    expect(() => run(["networks", "--networks", "besu1"], env)).toThrow("--networks and E2E_PLAN both select the run's networks");
    expect(() => run(["networks", "--scenarios", "fx-other"], env)).toThrow('--scenarios fx-other and E2E_PLAN select different runs: shard "primary"');
    expect(run(["networks", "--scenarios", "fx-pair"], env)).toBe("besu1\nbesu2\n");
  });

  it("refuses a shard an older planner wrote, naming what it lacks", () => {
    const { presets: _presets, suites: _suites, ...old } = PLAN.shards[0];
    expect(() => run(["suites"], { E2E_PLAN: write({ ...PLAN, shards: [old] }) })).toThrow('shard "primary" has no suites. Plan it again');
  });

  it("plans from the presets with E2E_PLAN=enumerate, and asks nothing of a plan for a network's create script", () => {
    expect(run(["networks"], { E2E_PLAN: "enumerate" })).toBe("besu1\nbesu2\n");
    expect(run(["create-script", "besu1"], { E2E_PLAN: path.join(dir, "missing.json") })).toMatch(/\.sh\n$/);
  });
});

describe("a run with no plan file", () => {
  // Two suites of one preset: one in a phase every profile runs, one in a phase the pr profile is made to leave out.
  const catalog: SuiteCatalog = {
    product: "clpr",
    presets: [{ id: "fx-restart", product: "clpr", networks: ["besu1"], suites: ["routine", "restart"] }],
    suiteFiles: { routine: "package.json", restart: "tsconfig.json" },
    testPhases: [
      { id: "main", reason: "fixture" },
      { id: "opt-in", reason: "fixture" },
    ],
    suitePlacement: { routine: { phase: "main" }, restart: { phase: "opt-in" } },
  };
  const excluded = PROFILES.pr.eligible.excludePhases as string[];
  let saved: string[];
  beforeEach(() => {
    saved = [...excluded];
    excluded.splice(0, excluded.length, "opt-in");
  });
  afterEach(() => {
    excluded.splice(0, excluded.length, ...saved);
  });

  it("leaves out the suites of a phase a pull request leaves out, unless --include-phases names it", () => {
    runPlanner(catalog, ["suites"], {});
    expect(out).toBe("package.json\n");
    out = "";
    runPlanner(catalog, ["suites", "--include-phases", "opt-in"], {});
    expect(out).toBe("package.json\ntsconfig.json\n");
  });

  it("refuses a phase the product doesn't have, and the flag beside a plan file", () => {
    expect(() => runPlanner(catalog, ["suites", "--include-phases", "opt-out"], {})).toThrow(/has no phase "opt-out"/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-"));
    const file = path.join(dir, "plan.json");
    const shard = { id: "primary", networks: ["besu1"], instances: [], presets: ["fx-restart"], suites: { gating: ["routine"], nonGating: [] }, executions: [] };
    fs.writeFileSync(file, JSON.stringify({ version: 1, profile: "nightly", product: "clpr", shards: [shard] }));
    expect(() => runPlanner(catalog, ["suites", "--include-phases", "opt-in"], { E2E_PLAN: file })).toThrow(/--include-phases and E2E_PLAN/);
  });
});
