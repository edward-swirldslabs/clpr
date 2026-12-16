import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NETWORK_TOUCHES_FILE, recordNetworkTouch } from "../network-touches.js";
import { toCapabilities } from "./instances.js";
import { parseAreaFile } from "./parse.js";
import { enumeratePlan, localPlan, type ActivePlan } from "./plan.js";
import { bindCasesWith, enumerating, loadHandles, type Binding, type HandleBuilders, type Registrar, type RuntimeDeps } from "./runtime.js";

// A fixture area: a Solidity endpoint sending to a host on the native CLPR service, plus a one-role
// case and a pinned case.
const AREA = parseAreaFile(
  `---
area: clpr/fixture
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
title: "lists on {assets}, trades on {host}"
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### X2 — pinned

\`\`\`yaml case
id: X2
title: "pinned"
tags: [class:happy]
status: { lifecycle: implemented, pin: { issue: "https://example.com/issues/1" } }
\`\`\`

### X4 — needs the EVM

\`\`\`yaml case
id: X4
title: "reaches the EVM"
roles:
  host:   { requires: [role:clpr/endpoint, clpr-service:native/hcn] }
  assets: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### X5 — a spoke on its own

\`\`\`yaml case
id: X5
title: "on {spoke}"
roles:
  spoke: { requires: [role:clpr/endpoint] }
routes: []
requires: []
tags: [class:reject-sync]
status: { lifecycle: implemented }
\`\`\`
`,
  "docs/test-catalog/clpr/fixture.md",
  "clpr",
);

const BESU = toCapabilities({
  networks: ["besu1", "hiero1"],
  connections: [{ name: "main", endpoints: ["besu1", "hiero1"], topology: "two-relays" }],
});

interface Registered {
  kind: "it" | "fails" | "skip";
  name: string;
  run: () => unknown;
}

/** vitest's registration as the runtime relies on it: describe factories run after the file's top level, and a suite needs a test. */
function fakeVitest() {
  const tests: Registered[] = [];
  const afterAll: (() => unknown)[] = [];
  const suites: { name: string; factory: () => void }[] = [];
  let suite = "";
  const named = (name: string) => (suite ? `${suite} > ${name}` : name);
  const registrar: Registrar = {
    describe: (name, factory) => suites.push({ name: named(name), factory }),
    it: (name, run) => tests.push({ kind: "it", name: named(name), run }),
    fails: (name, run) => tests.push({ kind: "fails", name: named(name), run }),
    skip: (name, run) => tests.push({ kind: "skip", name: named(name), run }),
    afterAll: (fn) => afterAll.push(fn),
  };
  const collect = () => {
    for (let next = suites.shift(); next; next = suites.shift()) {
      const before = tests.length;
      suite = next.name;
      next.factory();
      suite = "";
      if (tests.length === before) throw new Error(`No test found in suite ${next.name}`);
    }
  };
  const names = () => tests.map((t) => `${t.kind} ${t.name}`);
  return { registrar, tests, afterAll, collect, names };
}

function deps(registrar: Registrar, plan: ActivePlan, extra: Partial<RuntimeDeps> = {}): RuntimeDeps {
  return { registrar, areas: [AREA], problems: [], plan: () => plan, ci: false, nonce: "run-1", ...extra };
}

/** Bind the fixture area with `body`, collect it, and return what it registered. */
function bind(plan: ActivePlan, body: (b: Binding) => void, extra: Partial<RuntimeDeps> = {}) {
  const v = fakeVitest();
  bindCasesWith(deps(v.registrar, plan, extra), "clpr/fixture", body);
  v.collect();
  return v;
}

const everyCase = (b: Binding) => {
  for (const id of ["X1", "X2", "X4", "X5"]) b.case(id, () => undefined);
};

describe("bindCases", () => {
  it("registers each planned case on its binding, its title rendered from the catalog", () => {
    const v = bind(localPlan([BESU]), everyCase);
    expect(v.names()).toEqual([
      "it [clpr/fixture] {host=hiero1 assets=besu1} > X1 — lists on besu1, trades on hiero1",
      "fails [clpr/fixture] {host=hiero1 assets=besu1} > X2 — pinned",
      "it [clpr/fixture] {host=hiero1 assets=besu1} > X4 — reaches the EVM",
      "it [clpr/fixture] {spoke=besu1} > X5 — on besu1",
      "it [clpr/fixture] {spoke=hiero1} > X5 — on hiero1",
    ]);
  });

  it("under the enumeration, registers every case once, its placeholders as written", () => {
    expect(bind(enumeratePlan(), everyCase).names()).toEqual([
      "it [clpr/fixture] {host=? assets=?} > X1 — lists on {assets}, trades on {host}",
      "fails [clpr/fixture] {host=? assets=?} > X2 — pinned",
      "it [clpr/fixture] {host=? assets=?} > X4 — reaches the EVM",
      "it [clpr/fixture] {spoke=?} > X5 — on {spoke}",
    ]);
  });

  it("registers a test for several cases when the plan holds them all", () => {
    const v = bind(enumeratePlan(), (b) => {
      b.case("X1+X4", () => undefined);
      b.case("X1+X5", () => undefined);
    });
    expect(v.names()).toEqual([
      "it [clpr/fixture] {host=? assets=?} > X1+X4 — lists on {assets}, trades on {host}",
      "skip [clpr/fixture] {spoke=?} > nothing this file registers is planned on {spoke=?}",
    ]);
  });

  it("throws at collection for an ID the area doesn't have", () => {
    expect(() => bind(enumeratePlan(), (b) => b.case("X9", () => undefined))).toThrow(
      "[catalog] X9 is not a case of clpr/fixture (docs/test-catalog/clpr/fixture.md)",
    );
  });

  it("throws for an area the catalog doesn't have, or one with problems", () => {
    const v = fakeVitest();
    expect(() => bindCasesWith(deps(v.registrar, enumeratePlan()), "clpr/nope", everyCase)).toThrow(/not an area/);
    const problems = [{ file: AREA.file, line: 3, message: "X6: tags: needs exactly one class: tag, has 0" }];
    expect(() => bindCasesWith(deps(v.registrar, enumeratePlan(), { problems }), "clpr/fixture", everyCase)).toThrow(/has problems/);
  });

  it("skips a file with nothing planned, and fails it on CI", () => {
    const empty = localPlan([]);
    expect(bind(empty, everyCase).names()).toEqual(["skip [clpr/fixture] > the local plan holds none of its cases"]);
    expect(() => bind(empty, everyCase, { ci: true })).toThrow("[catalog] clpr/fixture: the local plan holds none of its cases");
    expect(() => bind(localPlan([BESU]), () => undefined, { ci: true })).toThrow(/holds none of the cases this file registers/);
  });

  describe("a case that builds on an earlier one", () => {
    // Y2 builds on Y1.
    const CHAIN = parseAreaFile(
      `---
area: clpr/chain
owner: t
defaults:
  roles:
    host:   { requires: [role:clpr/endpoint, clpr-service:native/hcn] }
    assets: { requires: [role:clpr/endpoint, clpr-service:solidity] }
  routes:
    - { name: assets-in, from: assets, to: host }
  requires: [topology:direct/two-relays]
---
# Chain

## Cases

### Y1 — the earlier case

\`\`\`yaml case
id: Y1
title: "one"
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`

### Y2 — the later case

\`\`\`yaml case
id: Y2
title: "two"
buildsOn: [Y1]
tags: [class:happy]
status: { lifecycle: implemented }
\`\`\`
`,
      "docs/test-catalog/clpr/chain.md",
      "clpr",
    );
    const bindChain = (plan: ActivePlan, ...ids: string[]) => {
      const v = fakeVitest();
      bindCasesWith(deps(v.registrar, plan, { areas: [CHAIN] }), "clpr/chain", (b) => ids.forEach((id) => b.case(id, () => undefined)));
      v.collect();
      return v.names();
    };

    it("registers its test after the earlier case's, or in one test with it", () => {
      expect(bindChain(enumeratePlan(), "Y1", "Y2")).toEqual(["it [clpr/chain] {host=? assets=?} > Y1 — one", "it [clpr/chain] {host=? assets=?} > Y2 — two"]);
      expect(bindChain(enumeratePlan(), "Y1+Y2")).toEqual(["it [clpr/chain] {host=? assets=?} > Y1+Y2 — one"]);
    });

    it("throws at collection when its test comes before the earlier case's", () => {
      expect(() => bindChain(enumeratePlan(), "Y2", "Y1")).toThrow(
        "[catalog] Y2 builds on Y1: register its test after theirs (docs/test-catalog/clpr/chain.md)",
      );
    });

    it("lets its test come first on a binding the plan doesn't hold the earlier case on", () => {
      const onlyY2: ActivePlan = {
        source: "file",
        executions: () => [{ product: "clpr", case: "Y2", roles: { host: "hiero1", assets: "besu1" }, verdict: "compatible" }],
        factsOf: () => ({}),
      };
      expect(bindChain(onlyY2, "Y2", "Y1")).toEqual(["it [clpr/chain] {host=hiero1 assets=besu1} > Y2 — two"]);
    });
  });

  it("runs a case's body when its test runs", async () => {
    let ran = 0;
    const v = bind(localPlan([BESU]), (b) => b.case("X1", () => (ran += 1)));
    await v.tests[0].run();
    expect(ran).toBe(1);
  });

  it("throws when a binding registers two tests with the same title", () => {
    expect(() => bind(localPlan([BESU]), (b) => {
      b.case("X1", () => undefined);
      b.case("X1", () => undefined);
    })).toThrow(/X1 registers a second test titled/);
  });

  it("records the networks a test reaches against its binding and its title", async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-touches-"));
    process.env.E2E_RUN_DIR = runDir;
    try {
      const v = bind(localPlan([BESU]), (b) => b.case("X1", () => recordNetworkTouch("besu1")));
      await v.tests[0].run();
      const [touch] = fs.readFileSync(path.join(runDir, "tests", NETWORK_TOUCHES_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(touch).toMatchObject({ area: "clpr/fixture", network: "besu1" });
      expect(v.tests[0].name.endsWith(touch.title)).toBe(true);
      expect(touch.title).toMatch(/^X1 — /);
      expect(touch.roles).toHaveProperty("host");
    } finally {
      delete process.env.E2E_RUN_DIR;
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });
});

/** The first binding of the fixture area that `pick` accepts, under `plan`. */
function bindingOf(plan: ActivePlan, pick: (b: Binding) => boolean, nonce = "run-1"): Binding {
  let found: Binding | undefined;
  bind(
    plan,
    (b) => {
      everyCase(b);
      if (!found && pick(b)) found = b;
    },
    { nonce },
  );
  if (!found) throw new Error("no such binding");
  return found;
}
const hostBinding = (nonce?: string) => bindingOf(localPlan([BESU]), (b) => "host" in b.roles, nonce);
const spokeBinding = (network: string) => bindingOf(localPlan([BESU]), (b) => b.roles.spoke === network);

describe("Binding", () => {
  it("names its binding", () => {
    const b = hostBinding();
    expect([b.area, b.product, b.label, b.tag, b.placeholder]).toEqual(["clpr/fixture", "clpr", "{host=hiero1 assets=besu1}", "hiero1-besu1", false]);
  });

  it("provides node values: env on every bound network, others on a role's network or any", () => {
    const b = hostBinding();
    expect(b.provides("env:local")).toBe(true);
    expect(b.provides("clpr-service:solidity", "assets")).toBe(true);
    expect(b.provides("clpr-service:solidity", "host")).toBe(false);
    expect(b.provides("interface:evm")).toBe(true);
    expect(() => b.provides("topology:direct/two-relays")).toThrow(/node values, and topology:direct\/two-relays is scenario-level/);
    expect(bindingOf(enumeratePlan(), () => true).provides("env:local")).toBe(false);
  });

  it("makes 10-character symbols, unique per binding and per run, stable within one", () => {
    const symbol = hostBinding().symbol("VAL");
    expect(symbol).toMatch(/^VAL[A-Z0-9]{7}$/);
    expect(hostBinding().symbol("VAL")).toBe(symbol);
    expect(hostBinding("run-2").symbol("VAL")).not.toBe(symbol);
    expect(spokeBinding("besu1").symbol("VAL")).not.toBe(spokeBinding("hiero1").symbol("VAL"));
    expect(hostBinding().symbol("B3CAP1")).toHaveLength(10);
    for (const stem of ["val", "TOOLONG", "1AB"]) expect(() => hostBinding().symbol(stem)).toThrow(/b\.symbol/);
  });

  describe("recipient", () => {
    const saved = process.env.DEPLOYER_PRIVATE_KEY;
    beforeEach(() => {
      process.env.DEPLOYER_PRIVATE_KEY = `0x${"11".repeat(32)}`;
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.DEPLOYER_PRIVATE_KEY;
      else process.env.DEPLOYER_PRIVATE_KEY = saved;
    });

    it("is a fresh identity on the role's network, the same each time, unique per case and binding", async () => {
      const b = spokeBinding("besu1");
      const r = await b.recipient("X5", "spoke");
      expect(r.network).toBe("besu1");
      expect((await spokeBinding("besu1").recipient("X5", "spoke")).address).toBe(r.address);
      expect((await b.recipient("X1", "spoke")).address).not.toBe(r.address);
      expect((await spokeBinding("hiero1").recipient("X5", "spoke")).address).not.toBe(r.address);
    });

    it("refuses a case the area doesn't have, a role the binding doesn't have, and a placeholder", async () => {
      const b = spokeBinding("besu1");
      await expect(b.recipient("X9", "spoke")).rejects.toThrow(/X9 is not a case/);
      await expect(b.recipient("X5", "host")).rejects.toThrow(/host is not a role of the binding \{spoke=besu1\}/);
      await expect(bindingOf(enumeratePlan(), (x) => "spoke" in x.roles).recipient("X5", "spoke")).rejects.toThrow(/bound to no network/);
    });
  });
});

describe("handles", () => {
  const closed: string[] = [];
  const builders: HandleBuilders = {
    "clpr/endpoint": {
      solidity: ({ network, facts }) => ({ network, evm: { service: facts["clpr-service"] }, close: () => closed.push(network) }),
      hiero: ({ network }) => ({ network, hiero: { kind: "hiero" } }),
    },
  };

  /** The host binding, with its X1 and X4 tests, and its afterAll hooks. */
  function hostGroup() {
    let binding: Binding | undefined;
    const v = bind(localPlan([BESU]), (b) => {
      if (!("host" in b.roles)) return b.case("X5", () => undefined);
      binding = b;
      b.case("X1", () => b.facet("assets", "evm"));
      b.case("X4", () => b.facet("assets", "evm"));
    });
    return { b: binding!, v };
  }

  it("builds each role's handle from the implementation its network fits, and attaches them", async () => {
    const { b } = hostGroup();
    const h = await loadHandles<Record<string, { network: string }>>(b, builders);
    expect([h.host.network, h.assets.network]).toEqual(["hiero1", "besu1"]);
    expect(b.facet("assets", "evm")).toEqual({ service: ["solidity"] });
    expect(() => b.facet("host", "evm")).toThrow("[catalog] host on hiero1 has no evm facet");
  });

  it("reaches a facet in a case only when the case requires that interface on the role", async () => {
    const { b, v } = hostGroup();
    await loadHandles(b, builders);
    const test = (id: string) => v.tests.find((t) => t.name.includes(`> ${id} — `))!;
    await expect(test("X4").run()).resolves.toEqual({ service: ["solidity"] });
    await expect(test("X1").run()).rejects.toThrow("[catalog] X1 reaches assets's evm facet, but doesn't require interface:evm on assets");
  });

  it("needs the handles loaded first, and releases them after the binding's last case", async () => {
    const { b, v } = hostGroup();
    expect(() => b.facet("assets", "evm")).toThrow(/load the binding's handles first/);
    await loadHandles(b, builders);
    closed.length = 0;
    for (const hook of v.afterAll) await hook();
    expect(closed).toEqual(["besu1"]);
  });

  it("names a role no builder covers", async () => {
    const { b } = hostGroup();
    await expect(loadHandles(b, { "clpr/endpoint": { hiero: builders["clpr/endpoint"]!.hiero } } as unknown as Parameters<typeof loadHandles>[1])).rejects.toThrow(
      "[catalog] assets: this product builds no clpr/endpoint handle for the solidity implementation",
    );
  });

  it("names the implementation a network doesn't fit", async () => {
    // The plan holds the binding, but by the time handles load, besu1 is reached only over HAPI.
    let b: Binding | undefined;
    const plan = localPlan([BESU]);
    bind({ ...plan, factsOf: (n) => (n === "besu1" ? { ...plan.factsOf(n), interface: ["hapi"] } : plan.factsOf(n)) }, (x) => {
      b ??= x;
      everyCase(x);
    });
    await expect(loadHandles(b!, builders)).rejects.toThrow(
      "[catalog] assets on besu1: no clpr/endpoint handle implementation fits (solidity needs clpr-service:solidity + interface:evm; hiero needs clpr-service:native/hcn + interface:evm)",
    );
  });
});

describe("enumerating", () => {
  it("holds only under E2E_PLAN=enumerate", () => {
    expect(enumerating({ E2E_PLAN: "enumerate" })).toBe(true);
    expect(enumerating({ E2E_PLAN: "plan.json" })).toBe(false);
    expect(enumerating({})).toBe(false);
  });
});
