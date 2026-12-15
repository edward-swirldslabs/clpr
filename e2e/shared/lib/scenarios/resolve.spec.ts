import { describe, it, expect } from "vitest";
import { CATALOG, SUITE_FILES } from "../../../clpr/scenarios.js";
import {
  selectPresets,
  requiredNetworks,
  requiredComponents,
  planSuites,
  provisionedRecord,
  resolveSuitePaths,
  runInstances,
} from "./resolve.js";
import { NETWORKS, getNetworkDef, jsonRpcOf, resolveNetworks } from "./networks.js";
import type { PresetDef, ProductWiring } from "./types.js";

describe("network catalog", () => {
  it("lists the networks in catalog order", () => {
    expect(Object.keys(NETWORKS)).toEqual(["besu1", "besu2", "hiero1", "besu3", "eth1", "besu4"]);
  });

  it("resolveNetworks returns the union in catalog order", () => {
    expect(resolveNetworks([["eth1", "besu1"], ["hiero1"]])).toEqual(["besu1", "hiero1", "eth1"]);
  });

  it("gives a network with JSON-RPC its endpoint and signer key", () => {
    expect(jsonRpcOf(getNetworkDef("besu1"))).toEqual({
      rpc: { urlEnv: "BESU_RPC_URL", default: "http://localhost:8545" },
      signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
    });
  });

  it("throws, naming the network, when asked for the JSON-RPC of one that has none", () => {
    const bare = { ...getNetworkDef("besu1"), id: "bare", rpc: undefined, signerKeyEnv: undefined };
    expect(() => jsonRpcOf(bare)).toThrow("bare exposes no JSON-RPC");
  });
});

// A controlled preset fixture so these tests exercise the resolve *logic*
// without coupling to the live PRESETS list — adding a real preset to the
// catalog must never break them. It covers: a plain default preset, an
// explicitly-disabled one, a non-gating one, and a provisioning-only one.
const FIXTURE: PresetDef[] = [
  {
    id: "fx-default",
    product: "clpr",
    networks: ["besu1", "hiero1"],
    components: ["widget", "gadget"],
    suites: ["alpha", "beta"],
  },
  {
    id: "fx-disabled",
    product: "clpr",
    networks: ["besu3", "besu4"],
    suites: ["gamma"],
    enabledByDefault: false,
  },
  {
    id: "fx-non-gating",
    product: "clpr",
    networks: ["besu2"],
    components: ["widget"],
    suites: ["delta"],
    gating: false,
  },
  {
    id: "fx-provisioning-only",
    product: "clpr",
    networks: ["besu1", "eth1"],
  },
];

describe("preset selection", () => {
  it("defaults to the presets not explicitly disabled, in catalog order", () => {
    const def = selectPresets(FIXTURE);
    expect(def.map((s) => s.id)).toEqual(["fx-default", "fx-non-gating", "fx-provisioning-only"]);
  });

  it("requiredNetworks returns the deduped union of the selected presets' networks", () => {
    const def = selectPresets(FIXTURE);
    expect(requiredNetworks(def)).toEqual(["besu1", "besu2", "hiero1", "eth1"]);
  });

  it("requiredComponents unions the selected presets' components without duplicates", () => {
    const def = selectPresets(FIXTURE);
    // fx-default declares widget + gadget, fx-non-gating repeats widget, and
    // fx-provisioning-only declares none.
    expect(requiredComponents(def)).toEqual(["widget", "gadget"]);
  });

  it("requiredComponents is empty when no selected preset declares any", () => {
    expect(requiredComponents(selectPresets(FIXTURE, ["fx-provisioning-only"]))).toEqual([]);
  });

  it("can select an explicitly-disabled preset by id", () => {
    expect(selectPresets(FIXTURE, ["fx-disabled"]).map((s) => s.id)).toEqual(["fx-disabled"]);
  });

  it("throws on an unknown id, listing the presets", () => {
    expect(() => selectPresets(FIXTURE, ["nope"])).toThrow(/Unknown scenario id\(s\): nope[\s\S]*Available presets:\n  fx-default/);
  });

  it("splits gating vs non-gating suites in order, ignoring provisioning-only presets", () => {
    const { gating, nonGating } = planSuites(selectPresets(FIXTURE));
    expect(gating).toEqual(["alpha", "beta"]);
    expect(nonGating).toEqual(["delta"]);
  });
});

describe("suite path resolution", () => {
  // Every FIXTURE suite id mapped to a file that "exists"; each case below breaks one.
  const FILES: Record<string, string> = {
    alpha: "t/alpha.test.ts",
    beta: "t/beta.test.ts",
    gamma: "t/gamma.test.ts",
    delta: "t/delta.test.ts",
  };
  const allExist = () => true;

  it("maps ids to paths, split gating vs non-gating", () => {
    expect(resolveSuitePaths(selectPresets(FIXTURE), FILES, allExist)).toEqual({
      gating: ["t/alpha.test.ts", "t/beta.test.ts"],
      nonGating: ["t/delta.test.ts"],
    });
  });

  it("throws on a suite id missing from SUITE_FILES, naming the scenario and id", () => {
    const { beta: _dropped, ...files } = FILES;
    expect(() => resolveSuitePaths(selectPresets(FIXTURE), files, allExist)).toThrow(
      /scenario "fx-default" suite "beta": not in SUITE_FILES/,
    );
  });

  it("throws on a suite id mapped to an empty path", () => {
    expect(() => resolveSuitePaths(selectPresets(FIXTURE), { ...FILES, alpha: "" }, allExist)).toThrow(
      /suite "alpha": maps to an empty path/,
    );
  });

  it("throws on a suite id mapped to a file that doesn't exist", () => {
    const exists = (file: string) => file !== "t/delta.test.ts";
    expect(() => resolveSuitePaths(selectPresets(FIXTURE), FILES, exists)).toThrow(
      /suite "delta": maps to "t\/delta.test.ts", which does not exist/,
    );
  });

  it("reports every problem in one error", () => {
    const { beta: _dropped, ...files } = FILES;
    let message = "";
    try {
      resolveSuitePaths(selectPresets(FIXTURE), { ...files, alpha: "" }, allExist);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/suite "alpha"/);
    expect(message).toMatch(/suite "beta"/);
  });

  it("lists each path once, and drops a non-gating repeat of a gating path", () => {
    const shared: PresetDef[] = [
      { ...FIXTURE[0], id: "a", suites: ["alpha", "beta", "alpha"] },
      { ...FIXTURE[0], id: "b", suites: ["beta"] },
      { ...FIXTURE[2], id: "c", suites: ["alpha", "delta"] },
    ];
    expect(resolveSuitePaths(shared, FILES, allExist)).toEqual({
      gating: ["t/alpha.test.ts", "t/beta.test.ts"],
      nonGating: ["t/delta.test.ts"],
    });
  });

  it("returns empty lists for provisioning-only presets", () => {
    expect(resolveSuitePaths(selectPresets(FIXTURE, ["fx-provisioning-only"]), {}, allExist)).toEqual({
      gating: [],
      nonGating: [],
    });
  });
});

const PRESETS = CATALOG.presets;

describe("CLPR adversarial transport preset", () => {
  it("is gating, wires its two dedicated Besu channels, and runs relay outage last", () => {
    const preset = PRESETS.find((item) => item.id === "clpr-adversarial-transport");
    expect(preset).toMatchObject({
      networks: ["besu1", "besu2"],
      curated: ["adversarial-transport"],
      suites: ["bundle-adversarial", "relay-outage"],
      enabledByDefault: true,
      gating: true,
    });
    const { pairs } = runInstances([preset!], { wiring: CATALOG.wiring });
    expect(pairs).toEqual([{ a: "besu1", b: "besu2", channels: ["main", "adversarial", "adversarial-2"] }]);
    expect(SUITE_FILES["bundle-adversarial"]).toBe("clpr/test/adversarial/bundle-adversarial.test.ts");
    expect(SUITE_FILES["relay-outage"]).toBe("clpr/test/adversarial/relay-outage.test.ts");
    const presetIndex = PRESETS.indexOf(preset!);
    // The other presets that run suites on besu1↔besu2: relay-outage's relay must be up for them.
    const otherBesuPairIndexes = PRESETS.flatMap((item, index) =>
      item.id !== preset?.id && (item.suites ?? []).length > 0 && ["besu1", "besu2"].every((id) => item.networks.includes(id)) ? [index] : [],
    );
    expect(presetIndex).toBeGreaterThan(Math.max(...otherBesuPairIndexes));
  });
});

describe("runInstances", () => {
  it("wires each preset's template instances and the curated instances it names, in preset order, each once", () => {
    const run = runInstances(selectPresets(PRESETS), { wiring: CATALOG.wiring });
    expect(run.instances.map((i) => i.id)).toEqual([
      "direct-pair(besu1,hiero1)",
      "channel-close(besu1,hiero1)",
      "direct-pair(besu1,besu2)",
      "connection-lifecycle(besu1,besu2)",
      "parallel-connections(besu1,besu2)",
      "bundle-prefix-backlog(besu1,besu2)",
      "adversarial-transport(besu1,besu2)",
    ]);
    expect(run.unwired).toEqual([]);
    expect(run.pairs).toEqual([
      { a: "besu1", b: "hiero1", channels: ["main", "close-from-hiero", "close-from-besu"] },
      { a: "besu1", b: "besu2", channels: ["main", "lifecycle", "parallel", "backlog", "adversarial", "adversarial-2"] },
    ]);
  });

  it("never pairs networks that no selected preset holds together", () => {
    const run = runInstances(selectPresets(PRESETS), { wiring: CATALOG.wiring });
    expect(run.instances.map((i) => i.id)).not.toContain("direct-pair(besu2,hiero1)");
  });

  it("narrows each preset to --networks, dropping what then has no pair", () => {
    const run = runInstances(selectPresets(PRESETS), { networks: ["besu1", "besu2"], wiring: CATALOG.wiring });
    expect(run.instances.map((i) => i.id)).toEqual([
      "direct-pair(besu1,besu2)",
      "connection-lifecycle(besu1,besu2)",
      "parallel-connections(besu1,besu2)",
      "bundle-prefix-backlog(besu1,besu2)",
      "adversarial-transport(besu1,besu2)",
    ]);
  });

  it("leaves out, with the reason, a pair nothing wires, and keeps the pairs a product's own scripts wire", () => {
    const wiring: ProductWiring = {
      pair: (a, b) => (b === "eth1" ? (a === "besu1" ? "scripts" : { unwired: "no verifier" }) : "primitives"),
      describe: () => [],
    };
    const trio: PresetDef = { id: "fx-trio", product: "clpr", networks: ["besu1", "hiero1", "eth1"] };
    const run = runInstances([trio], { wiring });
    expect(run.instances.map((i) => i.id)).toEqual(["direct-pair(besu1,hiero1)", "direct-pair(besu1,eth1)"]);
    expect(run.unwired).toEqual([{ instance: "direct-pair(hiero1,eth1)", pair: ["hiero1", "eth1"], reason: "no verifier" }]);
    expect(run.pairs.map((p) => `${p.a}-${p.b}`)).toEqual(["besu1-hiero1"]);
  });
});

describe("provisionedRecord", () => {
  it("records each instance's networks, connections and installed components (none here: no topology installs one), by instance id", () => {
    const [preset] = selectPresets(FIXTURE, ["fx-default"]);
    expect(provisionedRecord(runInstances([preset]))).toEqual({
      "direct-pair(besu1,hiero1)": {
        product: "clpr",
        networks: ["besu1", "hiero1"],
        connections: [{ name: "main", endpoints: ["besu1", "hiero1"], topology: "two-relays" }],
        extraComponents: [],
      },
    });
  });

  it("records nothing for a preset narrowed below a pair", () => {
    const [preset] = selectPresets(FIXTURE, ["fx-default"]);
    expect(provisionedRecord(runInstances([preset], { networks: ["besu1"] }))).toEqual({});
  });
});
