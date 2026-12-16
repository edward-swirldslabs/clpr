import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { NETWORKS } from "#catalog/networks.js";
import { nodeFacts } from "./facts.js";
import { toCapabilities } from "./instances.js";
import type { ScenarioCapabilities } from "./match.js";
import { parseAreaFile } from "./parse.js";
import {
  bindingKey,
  enumeratePlan,
  filePlan,
  groupExecutions,
  localExecutions,
  PLACEHOLDER,
  provisionedScenarios,
  readPlanShard,
  type Execution,
  type PlanFile,
} from "./plan.js";

// A fixture area: a Solidity endpoint sending to a host on the native CLPR service.
const AREA = parseAreaFile(
  `---
area: clpr/hosted
owner: t
defaults:
  roles:
    host:   { requires: [role:clpr/endpoint, clpr-service:native/hcn] }
    assets: { requires: [role:clpr/endpoint, clpr-service:solidity] }
  routes:
    - { name: assets-in, from: assets, to: host }
  requires: [topology:direct/two-relays]
---
# Fixture

## Cases

### X1 — one

\`\`\`yaml case
id: X1
title: "one"
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### X2 — two

\`\`\`yaml case
id: X2
title: "two"
tags: [class:happy]
status: { lifecycle: ready }
\`\`\`

### X4 — a spoke on its own

\`\`\`yaml case
id: X4
title: "four on {spoke}"
roles:
  spoke: { requires: [role:clpr/endpoint] }
routes: []
requires: []
tags: [class:reject-sync]
status: { lifecycle: implemented }
\`\`\`
`,
  "docs/test-catalog/clpr/hosted.md",
  "clpr",
);

/** besu1 connected to hiero1. */
const BESU = toCapabilities({
  networks: ["besu1", "hiero1"],
  connections: [{ name: "main", endpoints: ["besu1", "hiero1"], topology: "two-relays" }],
});

const bindings = (executions: Execution[]) => executions.map((e) => `${e.case} ${bindingKey(e.roles)}`);

describe("localExecutions", () => {
  it("binds every live case on the provisioned scenarios", () => {
    expect(bindings(localExecutions(AREA, [BESU]))).toEqual([
      "X1 assets=besu1 host=hiero1",
      "X2 assets=besu1 host=hiero1",
      "X4 spoke=besu1",
      "X4 spoke=hiero1",
    ]);
  });

  it("counts a binding several scenarios provide once, compatible over probe", () => {
    // hiero1 leaves its role undeclared there, so the binding is a probe in that scenario.
    const { role: _undeclared, ...hiero1 } = BESU.networks.hiero1;
    const probing: ScenarioCapabilities = { ...BESU, networks: { ...BESU.networks, hiero1 } };
    expect(localExecutions(AREA, [probing]).find((e) => e.case === "X1")?.verdict).toBe("probe");
    const executions = localExecutions(AREA, [probing, BESU]);
    expect(bindings(executions).filter((b) => b.startsWith("X1"))).toEqual(["X1 assets=besu1 host=hiero1"]);
    expect(executions.find((e) => e.case === "X1")?.verdict).toBe("compatible");
  });

  it("keeps one of each set of equivalent bindings: the first found, the networks in catalog order", () => {
    // besu1 and besu2 agree on every slot the case is sensitive to; hiero1 differs from both.
    const PAIR = parseAreaFile(
      `---
area: clpr/fixture
owner: t
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint] }
    destination: { requires: [role:clpr/endpoint] }
  routes:
    - { name: out,  from: source,      to: destination }
    - { name: back, from: destination, to: source }
  distinct: [[source, destination]]
---
# Fixture

## Cases

### Y1 — a round trip

\`\`\`yaml case
id: Y1
title: "one"
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`
`,
      "docs/test-catalog/clpr/fixture.md",
      "clpr",
    );
    const direct = (a: string, b: string) =>
      toCapabilities({ networks: [a, b], connections: [{ name: "main", endpoints: [a, b], topology: "two-relays" }] });
    expect(bindings(localExecutions(PAIR, [direct("besu1", "hiero1"), direct("besu1", "besu2")]))).toEqual([
      "Y1 destination=hiero1 source=besu1",
      "Y1 destination=besu1 source=hiero1",
      "Y1 destination=besu2 source=besu1",
    ]);
  });

  it("holds the cases' scheduling requirements, as a PR plan does", () => {
    // Z1's destination is held to Hiero only for scheduling; Z2 holds the case itself to it.
    const SCHEDULED = parseAreaFile(
      `---
area: clpr/fixture
owner: t
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint] }
    destination: { requires: [role:clpr/endpoint] }
  routes:
    - { name: out, from: source, to: destination }
  distinct: [[source, destination]]
---
# Fixture

## Cases

### Z1 — a role's scheduling requirement

\`\`\`yaml case
id: Z1
title: "one"
roles:
  source:      { requires: [role:clpr/endpoint] }
  destination: { requires: [role:clpr/endpoint], schedule: [clpr-service:native/hcn] }
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### Z2 — the case's scheduling requirement

\`\`\`yaml case
id: Z2
title: "two"
schedule: [clpr-service:native/hcn]
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`
`,
      "docs/test-catalog/clpr/fixture.md",
      "clpr",
    );
    const direct = (a: string, b: string) =>
      toCapabilities({ networks: [a, b], connections: [{ name: "main", endpoints: [a, b], topology: "two-relays" }] });
    expect(bindings(localExecutions(SCHEDULED, [direct("besu1", "hiero1"), direct("besu1", "besu2")]))).toEqual([
      "Z1 destination=hiero1 source=besu1",
      "Z2 destination=hiero1 source=besu1",
      "Z2 destination=besu1 source=hiero1",
    ]);
  });

  it("runs a case on each of its bindings with the cases it builds on, and not where none of them binds", () => {
    // W1's result depends only on the source's vm, so it has fewer distinct bindings than W2, which builds on it.
    // W4 needs a Geth source, so W5, which builds on it, can't run here.
    const CHAIN = parseAreaFile(
      `---
area: clpr/fixture
owner: t
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint] }
    destination: { requires: [role:clpr/endpoint] }
  routes:
    - { name: out, from: source, to: destination }
  distinct: [[source, destination]]
---
# Fixture

## Cases

### W1 — the earlier case

\`\`\`yaml case
id: W1
title: "one"
varies: [source.vm]
varyReason: "only the source's vm decides it"
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### W2 — the later case

\`\`\`yaml case
id: W2
title: "two"
buildsOn: [W1]
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### W4 — an earlier case that needs a Geth source

\`\`\`yaml case
id: W4
title: "four"
roles:
  source:      { requires: [role:clpr/endpoint, vm:evm/geth] }
  destination: { requires: [role:clpr/endpoint] }
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### W5 — a later case of it

\`\`\`yaml case
id: W5
title: "five"
buildsOn: [W4]
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`
`,
      "docs/test-catalog/clpr/fixture.md",
      "clpr",
    );
    const direct = (a: string, b: string) =>
      toCapabilities({ networks: [a, b], connections: [{ name: "main", endpoints: [a, b], topology: "two-relays" }] });
    const planned = bindings(localExecutions(CHAIN, [direct("besu1", "hiero1"), direct("besu1", "besu2")]));
    const of = (id: string) => planned.filter((e) => e.startsWith(`${id} `)).map((e) => e.slice(id.length + 1)).sort();
    expect(of("W2")).toEqual(["destination=besu1 source=hiero1", "destination=besu2 source=besu1", "destination=hiero1 source=besu1"]);
    expect(of("W1")).toEqual(of("W2"));
    expect([...of("W4"), ...of("W5")]).toEqual([]);
  });

  it("leaves out a binding whose network no handle implementation fits", () => {
    const hapiOnly: ScenarioCapabilities = {
      ...BESU,
      networks: { ...BESU.networks, hiero1: { ...BESU.networks.hiero1, interface: ["hapi"] } },
    };
    expect(bindings(localExecutions(AREA, [hapiOnly]))).toEqual(["X4 spoke=besu1"]);
  });
});

describe("provisionedScenarios", () => {
  it("reads the product's recorded scenarios", () => {
    const scenarios = provisionedScenarios(
      {
        scenarios: {
          "fx-besu": { product: "clpr", networks: ["besu1", "hiero1"], connections: [], extraComponents: [] },
          "fx-pair": { product: "clpr", networks: ["besu1", "besu2"], connections: [], extraComponents: [] },
        },
      },
      "clpr",
    );
    expect(scenarios.map((s) => Object.keys(s.networks))).toEqual([
      ["besu1", "hiero1"],
      ["besu1", "besu2"],
    ]);
    expect(scenarios[0].networks.hiero1).toEqual(nodeFacts(NETWORKS.hiero1));
  });
});

describe("enumeratePlan", () => {
  it("binds each live case once, every role to the placeholder", () => {
    expect(bindings(enumeratePlan().executions(AREA))).toEqual([
      `X1 assets=${PLACEHOLDER} host=${PLACEHOLDER}`,
      `X2 assets=${PLACEHOLDER} host=${PLACEHOLDER}`,
      `X4 spoke=${PLACEHOLDER}`,
    ]);
  });
});

describe("groupExecutions", () => {
  it("groups the executions by binding, with the roles in declaration order", () => {
    const groups = groupExecutions(AREA, localExecutions(AREA, [BESU]));
    expect(groups.map((g) => [Object.entries(g.roles).map(([r, n]) => `${r}=${n}`).join(" "), [...g.cases.keys()]])).toEqual([
      ["host=hiero1 assets=besu1", ["X1", "X2"]],
      ["spoke=besu1", ["X4"]],
      ["spoke=hiero1", ["X4"]],
    ]);
  });
});

describe("plan files", () => {
  const PLAN: PlanFile = {
    version: 1,
    profile: "pr",
    shards: [
      {
        id: "primary",
        networks: ["besu1", "hiero1"],
        components: {},
        executions: [
          { product: "clpr", case: "X1", roles: { host: "hiero1", assets: "besu1" }, verdict: "compatible", reason: "baseline" },
          { product: "clpr", case: "X3", roles: { host: "hiero1", assets: "besu1" }, verdict: "compatible" },
          { product: "clpr", case: "Y9", roles: { host: "hiero1", assets: "besu1" }, verdict: "compatible" },
        ],
      },
      { id: "eth", networks: ["eth1", "hiero1"], executions: [] },
    ],
  };
  const write = (content: unknown) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "plan-")), "plan.json");
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    return file;
  };

  it("takes the shard E2E_SHARD names, or the only one", () => {
    expect(readPlanShard(write(PLAN), "eth").id).toBe("eth");
    expect(readPlanShard(write({ ...PLAN, shards: [PLAN.shards[0]] })).id).toBe("primary");
  });

  it("refuses a missing shard, an ambiguous one, and a file that isn't a plan", () => {
    const file = write(PLAN);
    expect(() => readPlanShard(file)).toThrow(/several shards \(primary, eth\): set E2E_SHARD/);
    expect(() => readPlanShard(file, "nope")).toThrow(/no shard "nope"/);
    expect(() => readPlanShard(write({ ...PLAN, version: 2 }))).toThrow(/is not a plan file:\n {2}version/);
    expect(() => readPlanShard(write("{"))).toThrow(/not a readable JSON plan file/);
  });

  it("holds the shard's executions of the area's cases, and its networks' facts", () => {
    const plan = filePlan(PLAN.shards[0]);
    expect(bindings(plan.executions(AREA))).toEqual(["X1 assets=besu1 host=hiero1"]);
    expect(plan.factsOf("hiero1")).toEqual(nodeFacts(NETWORKS.hiero1));
  });
});
