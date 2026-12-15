import * as fs from "node:fs";
import * as path from "node:path";
import { ethers } from "ethers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getNetworkDef, NETWORKS } from "#catalog/networks.js";
import { CURATED, expandTopologies, type CuratedId } from "#catalog/topologies.js";
import { runInstances, selectPresets } from "#shared/scenarios/resolve.js";
import type { PresetDef } from "#shared/scenarios/types.js";
import { PROJECT_DIR } from "#shared/paths.js";
import { CATALOG } from "../../scenarios.js";
import { connectKeys } from "./connect.js";
import { deployCoreKeys, initCoreKeys, relaysServing } from "./core.js";
import { familyOf, relayPeer } from "./networks.js";
import { definedPair, networksOf, PAIR_OVERRIDES, pairOf, selectedPairs, WIRING_ENV } from "./pairs.js";
import { CLPR_WIRING } from "./run.js";
import { peerVerifierKeys } from "./peer-verifier.js";
import { HIERO_VERIFIERS, SOLIDITY_VERIFIERS, verifierOn } from "./verifiers.js";

const sorted = (keys: string[]): string[] => [...new Set(keys)].sort();

/** A preset that wires every pair of besu1, besu2 and hiero1, which no preset of the catalog does. */
const DIRECT_PAIRS: PresetDef = { id: "fx-direct-pairs", product: "clpr", networks: ["besu1", "besu2", "hiero1"], suites: ["pingpong"] };

/** CLPR_WIRING as setup sets it for the selected presets (the default set without `selection`). */
function wiringOf(selection?: string[] | PresetDef[]): string {
  const presets = selection?.some((p) => typeof p !== "string")
    ? (selection as PresetDef[])
    : selectPresets(CATALOG.presets, selection as string[] | undefined);
  const run = runInstances(presets, { wiring: CATALOG.wiring });
  return CATALOG.wiring!.describe(run.pairs, []).join("\n");
}

afterEach(() => vi.unstubAllEnvs());

describe("relay lines", () => {
  it("end with the relay hop cap of a network that sets one (besu3), and only there", () => {
    const relays = (selection: string[] | PresetDef[]) => wiringOf(selection).split("\n").filter((l) => l.startsWith("relay "));
    expect(relays(["clpr-qbft-rotation"]).map((l) => l.split(" ").at(-1))).toEqual(["BESU1_BESU3_CONNECTION_ID", "1"]);
    expect(relays([DIRECT_PAIRS]).every((l) => l.split(" ").length === 12)).toBe(true);
  });
});

describe("the verifier each side runs", () => {
  it.each([
    ["besu1", "hiero1", "hiero@solidity"],
    ["hiero1", "besu1", "qbft@hcn"],
    ["besu2", "besu1", "qbft@solidity"],
  ])("%s checks %s's proofs with %s", (on, peer, verifier) => {
    expect(verifierOn(on, peer)).toBe(verifier);
  });

  it("knows each endpoint's family from its CLPR service", () => {
    expect([familyOf("besu1"), familyOf("eth1"), familyOf("hiero1")]).toEqual(["evm", "evm", "hiero"]);
  });
});

describe("the wired pairs", () => {
  const presetPairs = CATALOG.presets.flatMap((p) => runInstances([p], { wiring: CATALOG.wiring }).pairs.map((x) => [x.a, x.b].sort().join("↔")));
  const curated = Object.keys(CURATED) as CuratedId[];

  for (const pair of PAIR_OVERRIDES) {
    const [a, b] = networksOf(pair);
    describe(`${a}↔${b}`, () => {
      it("joins two CLPR endpoints that a preset wires", () => {
        for (const id of [a, b]) expect(getNetworkDef(id).facts.role).toContain("clpr/endpoint");
        expect(presetPairs).toContain([a, b].sort().join("↔"));
      });

      it("defines a channel for each connection the topologies open on it, and no other", () => {
        const opened = expandTopologies("clpr", [a, b], { curated })
          .flatMap((i) => i.connections)
          .filter((c) => [...c.endpoints].sort().join("↔") === [a, b].sort().join("↔"))
          .map((c) => c.name);
        expect(sorted(pair.channels.map((c) => c.name))).toEqual(sorted(opened));
        expect(pair.channels[0].name).toBe("main");
      });

      it("wires the verifier on each side", () => {
        for (const [on, peer] of [[a, b], [b, a]]) {
          const verifier = verifierOn(on, peer);
          const table = familyOf(on) === "evm" ? SOLIDITY_VERIFIERS : HIERO_VERIFIERS;
          expect(table[verifier], `${on} for ${peer}: ${verifier}`).toBeDefined();
        }
      });

      it("gives every channel a connector on each side, among the contracts that side deploys", () => {
        for (const channel of pair.channels) {
          for (const [id, side] of Object.entries(pair.sides)) {
            const own = channel.sides?.[id];
            const contracts = [...side.contracts, ...(own?.contracts ?? [])];
            const connectorKey = own?.connectorKey ?? side.connectorKey;
            expect(connectorKey, `${channel.name} on ${id}`).toBeDefined();
            expect(contracts.flatMap((c) => [c.key, c.contractIdKey])).toContain(connectorKey);
          }
        }
      });

      it("gives an EVM side facing Hiero a relay", () => {
        if (familyOf(a) === familyOf(b)) return;
        const evm = familyOf(a) === "evm" ? a : b;
        expect(pair.sides[evm].relay).toBeDefined();
      });
    });
  }

  it("records no key from two places", () => {
    const keys = PAIR_OVERRIDES.flatMap((pair) => {
      const [a, b] = networksOf(pair);
      return [...peerVerifierKeys(a, b, "clpr"), ...peerVerifierKeys(b, a, "clpr"), ...connectKeys(a, b)];
    });
    expect(keys.length).toBe(new Set(keys).size);
  });

  it("finds a pair in either order, and only among the selected networks", () => {
    expect(pairOf("hiero1", "besu1")).toBe(pairOf("besu1", "hiero1"));
    expect(selectedPairs(["besu1"])).toEqual([]);
    expect(selectedPairs(["besu1", "besu2", "hiero1"])).toEqual([pairOf("besu1", "hiero1"), pairOf("besu1", "besu2")]);
  });
});

describe("the keys the besu1↔hiero1 wiring records", () => {
  // The names the tests and later stages read.
  const DEPLOYED_FOR_BOTH_PRODUCTS = [
    "ADMIN_LOGIC_ADDRESS",
    "BESU_CAIP_CHAIN_ID",
    "BUNDLE_ENCODER_ADDRESS",
    "CLPR_SERVICE_ADDRESS",
    "E2E_APPLICATION_ADDRESS",
    "E2E_VERIFIER_ADDRESS",
    "MOCK_CONNECTOR_ADDRESS",
    "PING_PONG_BESU_ADDRESS",
    "PING_PONG_HIERO_ADDRESS",
    "PING_PONG_HIERO_CONTRACT_ID",
    "REVERTING_APP_BESU_ADDRESS",
    "TSS_VERIFIER_ADDRESS",
  ];
  const CLPR_ONLY = [
    "BESU_HIERO_CLOSE_FROM_BESU_CHANNEL_ID",
    "BESU_HIERO_CLOSE_FROM_BESU_CONNECTOR_ID",
    "BESU_HIERO_CLOSE_FROM_HIERO_CHANNEL_ID",
    "BESU_HIERO_CLOSE_FROM_HIERO_CONNECTOR_ID",
    "BESU_HIERO_PEER_SERVICE_ADDRESS",
    "CONNECTION_ID",
    "CONNECTION_SALT",
    "CONNECTOR_ID",
    "HIERO_CAIP_CHAIN_ID",
    "HIERO_HAPI_IP",
    "HIERO_SEND_MESSAGE_WRAPPER",
    "OPERATOR_PUBKEY",
    "RELAY_SIGNING_KEY_HEX",
  ];

  const deployKeys = (product: "clpr"): string[] => [
    ...deployCoreKeys("besu1"),
    ...deployCoreKeys("hiero1"),
    ...peerVerifierKeys("besu1", "hiero1", product),
    ...peerVerifierKeys("hiero1", "besu1", product),
  ];

  it("CLPR: deploy, init and connections", () => {
    const networks = ["besu1", "hiero1"];
    const keys = [
      ...deployKeys("clpr"),
      ...initCoreKeys("besu1", networks),
      ...initCoreKeys("hiero1", networks),
      ...connectKeys("besu1", "hiero1"),
    ];
    expect(sorted(keys)).toEqual(sorted([...DEPLOYED_FOR_BOTH_PRODUCTS, ...CLPR_ONLY]));
  });

  it("without hiero1, besu1 gets only its core: the pair's contracts and relay come with the pair", () => {
    const networks = ["besu1"];
    expect(relaysServing("besu1", networks)).toEqual([]);
    expect(sorted([...deployCoreKeys("besu1"), ...initCoreKeys("besu1", networks)])).toEqual([
      "ADMIN_LOGIC_ADDRESS",
      "BESU_CAIP_CHAIN_ID",
      "CLPR_SERVICE_ADDRESS",
    ]);
  });
});

describe("the keys the besu1↔besu2 wiring records", () => {
  // The names the tests and later stages read: seven channels, each with its own connector and
  // application on both sides, over one QBFT verifier per side.
  const VERIFIERS = ["QBFT_VERIFIER_BESU1_ADDRESS", "QBFT_VERIFIER_BESU2_ADDRESS"];
  const CHANNELS = [
    "BESU_BESU2_ADVERSARIAL_2_CONNECTION_ID",
    "BESU_BESU2_ADVERSARIAL_2_CONNECTOR_ID",
    "BESU_BESU2_ADVERSARIAL_CONNECTION_ID",
    "BESU_BESU2_ADVERSARIAL_CONNECTOR_ID",
    "BESU_BESU2_BACKLOG_CONNECTION_ID",
    "BESU_BESU2_BACKLOG_CONNECTOR_ID",
    "BESU_BESU2_CONNECTION_ID",
    "BESU_BESU2_CONNECTOR_ID",
    "BESU_BESU2_LIFECYCLE_CONNECTION_ID",
    "BESU_BESU2_LIFECYCLE_CONNECTOR_ID",
    "BESU_BESU2_PARALLEL_CONNECTION_ID",
    "BESU_BESU2_PARALLEL_CONNECTOR_ID",
    "BESU_BESU2_SINGLE_CONNECTION_ID",
    "BESU_BESU2_SINGLE_CONNECTOR_ID",
    "CONNECTOR_BESU2_ADDRESS",
    "CONNECTOR_BESU2_ADVERSARIAL_2_ADDRESS",
    "CONNECTOR_BESU2_ADVERSARIAL_ADDRESS",
    "CONNECTOR_BESU2_BACKLOG_ADDRESS",
    "CONNECTOR_BESU2_LIFECYCLE_ADDRESS",
    "CONNECTOR_BESU2_PARALLEL_ADDRESS",
    "CONNECTOR_BESU2_SINGLE_ADDRESS",
    "CONNECTOR_BESU_ADDRESS",
    "CONNECTOR_BESU_ADVERSARIAL_2_ADDRESS",
    "CONNECTOR_BESU_ADVERSARIAL_ADDRESS",
    "CONNECTOR_BESU_BACKLOG_ADDRESS",
    "CONNECTOR_BESU_LIFECYCLE_ADDRESS",
    "CONNECTOR_BESU_PARALLEL_ADDRESS",
    "CONNECTOR_BESU_SINGLE_ADDRESS",
    "E2E_APP_BESU2_ADDRESS",
    "E2E_APP_BESU2_ADVERSARIAL_2_ADDRESS",
    "E2E_APP_BESU2_ADVERSARIAL_ADDRESS",
    "E2E_APP_BESU2_BACKLOG_ADDRESS",
    "E2E_APP_BESU2_LIFECYCLE_ADDRESS",
    "E2E_APP_BESU2_PARALLEL_ADDRESS",
    "E2E_APP_BESU2_SINGLE_ADDRESS",
    "E2E_APP_BESU_ADDRESS",
    "E2E_APP_BESU_ADVERSARIAL_2_ADDRESS",
    "E2E_APP_BESU_ADVERSARIAL_ADDRESS",
    "E2E_APP_BESU_BACKLOG_ADDRESS",
    "E2E_APP_BESU_LIFECYCLE_ADDRESS",
    "E2E_APP_BESU_PARALLEL_ADDRESS",
    "E2E_APP_BESU_SINGLE_ADDRESS",
  ];

  it("besu2's core, each side's channel contracts, and the channels", () => {
    const keys = [
      ...deployCoreKeys("besu2"),
      ...peerVerifierKeys("besu1", "besu2", "clpr"),
      ...peerVerifierKeys("besu2", "besu1", "clpr"),
      ...connectKeys("besu1", "besu2"),
    ];
    expect(sorted(keys)).toEqual(sorted(["BESU2_CAIP_CHAIN_ID", "BESU2_RPC_URL", "CLPR_SERVICE_BESU2_ADDRESS", ...VERIFIERS, ...CHANNELS]));
  });

  it("registers the dual-EVM relays where they submit: the multi-chain relay on both, besu2's own on besu2", () => {
    // Stage 2 records these keys when it installs the relays; init records the same values again.
    const networks = ["besu1", "besu2", "hiero1"];
    expect(initCoreKeys("besu1", networks)).toEqual(["RELAY_SIGNING_KEY_HEX", "RELAY_BESU_SIGNING_KEY_HEX"]);
    expect(initCoreKeys("besu2", networks)).toEqual(["RELAY_BESU2_SIGNING_KEY_HEX", "RELAY_BESU_SIGNING_KEY_HEX"]);
  });

  it("opens only the channels the run's presets name, and registers the multi-chain relay on besu2 only for single-relay", () => {
    vi.stubEnv(WIRING_ENV, wiringOf());
    const single = CHANNELS.filter((key) => key.includes("_SINGLE_"));
    const keys = [...peerVerifierKeys("besu1", "besu2", "clpr"), ...peerVerifierKeys("besu2", "besu1", "clpr"), ...connectKeys("besu1", "besu2")];
    expect(sorted(keys)).toEqual(sorted([...VERIFIERS, ...CHANNELS.filter((key) => !single.includes(key))]));
    const networks = ["besu1", "besu2", "hiero1"];
    expect(initCoreKeys("besu1", networks)).toEqual(["RELAY_SIGNING_KEY_HEX", "RELAY_BESU_SIGNING_KEY_HEX"]);
    expect(initCoreKeys("besu2", networks)).toEqual(["RELAY_BESU2_SIGNING_KEY_HEX"]);

    vi.stubEnv(WIRING_ENV, wiringOf(["clpr-dual-evm-single-relay"]));
    expect(connectKeys("besu1", "besu2")).toEqual(
      ["BESU_BESU2_CONNECTION_ID", "BESU_BESU2_CONNECTOR_ID", "BESU_BESU2_SINGLE_CONNECTION_ID", "BESU_BESU2_SINGLE_CONNECTOR_ID"],
    );
    expect(initCoreKeys("besu2", ["besu1", "besu2"])).toEqual(["RELAY_BESU2_SIGNING_KEY_HEX", "RELAY_BESU_SIGNING_KEY_HEX"]);
  });

  it("wires no pair the run's presets don't hold", () => {
    vi.stubEnv(WIRING_ENV, wiringOf(["clpr-dual-evm-two-relays"]));
    expect(selectedPairs(["besu1", "besu2", "hiero1"])).toEqual([pairOf("besu1", "besu2")]);
    expect(relaysServing("besu1", ["besu1", "besu2", "hiero1"]).map((r) => r.release)).toEqual(["clpr-relay-besu"]);
  });
});

/** The non-spec TypeScript under the products' and the shared code, relative to the repo root. */
function harnessSources(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "runtime") walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts")) {
        files.push(path.relative(PROJECT_DIR, full));
      }
    }
  };
  for (const root of ["clpr", "shared"]) walk(path.join(PROJECT_DIR, root));
  return files;
}

describe("the verifiers the environments wire", () => {
  // A wrapper verifier (QbftE2EVerifier, HieroE2EVerifier) discards the manifest the peer proves and returns
  // seeded endpoints, so a channel opened through one never learns its peer's endpoints from the manifest path.
  // Deploying one loads its artifact by its source file.
  const WRAPPER_DEPLOYERS: Record<string, readonly string[]> = {
    HieroE2EVerifier: [],
    QbftE2EVerifier: [],
  };

  it.each(Object.keys(WRAPPER_DEPLOYERS))("deploy no %s outside the files allowed it", (wrapper) => {
    const deployers = harnessSources().filter((file) =>
      fs.readFileSync(path.join(PROJECT_DIR, file), "utf8").includes(`"${wrapper}.sol"`),
    );
    expect(deployers.sort(), `${wrapper} replaces the endpoints the peer proves`).toEqual([...WRAPPER_DEPLOYERS[wrapper]].sort());
  });

  it("run no wrapper that substitutes the peer's endpoints for the proven manifest", () => {
    const qbft = SOLIDITY_VERIFIERS["qbft@solidity"];
    expect(qbft).toBeDefined();
    for (const wrapperHook of ["deployChannelVerifier", "seedChannelVerifier", "seedsPeerManifest"]) {
      expect(qbft).not.toHaveProperty(wrapperHook);
    }
    for (const pair of PAIR_OVERRIDES) {
      for (const channel of pair.channels) {
        for (const side of Object.values(channel.sides ?? {})) expect(side).not.toHaveProperty("verifierKey");
      }
    }
  });
});

describe("CLPR_WIRING for the default presets", () => {
  it("names each core, then each pair's channels with the keys their ids are recorded under, main first", () => {
    expect(wiringOf().split("\n")).toEqual([
      "core besu1 evm",
      "core hiero1 hiero",
      "core besu2 evm",
      "pair besu1 hiero1 main=CONNECTION_ID,close-from-hiero=BESU_HIERO_CLOSE_FROM_HIERO_CHANNEL_ID,close-from-besu=BESU_HIERO_CLOSE_FROM_BESU_CHANNEL_ID",
      "pair besu1 besu2 main=BESU_BESU2_CONNECTION_ID,lifecycle=BESU_BESU2_LIFECYCLE_CONNECTION_ID,parallel=BESU_BESU2_PARALLEL_CONNECTION_ID,adversarial=BESU_BESU2_ADVERSARIAL_CONNECTION_ID,adversarial-2=BESU_BESU2_ADVERSARIAL_2_CONNECTION_ID,backlog=BESU_BESU2_BACKLOG_CONNECTION_ID",
    ]);
  });
});

describe("a pair no override writes out", () => {
  // The keys `deploy-peer-verifier` and `connect` record for besu2↔hiero1, each carrying both network ids.
  const BESU2_HIERO1 = [
    "BESU2_HIERO1_CONNECTION_ID",
    "BESU2_HIERO1_CONNECTION_SALT",
    "BESU2_HIERO1_CONNECTOR_ID",
    "BESU2_HIERO1_OPERATOR_PUBKEY",
    "BESU2_HIERO1_PEER_SERVICE_ADDRESS",
    "CONNECTOR_BESU2_HIERO1_ADDRESS",
    "HIERO_VERIFIER_BESU2_HIERO1_ADDRESS",
    "PING_PONG_BESU2_HIERO1_ADDRESS",
    "PING_PONG_HIERO1_BESU2_ADDRESS",
    "PING_PONG_HIERO1_BESU2_CONTRACT_ID",
    "TSS_VERIFIER_BESU2_HIERO1_ADDRESS",
  ];

  it("is generated with key names that carry both network ids, whichever order it is asked for in", () => {
    const keys = [...peerVerifierKeys("besu2", "hiero1", "clpr"), ...peerVerifierKeys("hiero1", "besu2", "clpr"), ...connectKeys("hiero1", "besu2")];
    expect(sorted(keys)).toEqual(BESU2_HIERO1);
    expect(pairOf("hiero1", "besu2")).toEqual(pairOf("besu2", "hiero1"));
    expect(pairOf("besu2", "hiero1").sides.besu2.relay).toMatchObject({
      release: "clpr-relay-besu2-hiero1",
      signingKeyKey: "RELAY_BESU2_HIERO1_SIGNING_KEY_HEX",
      grpcHost: "clpr-relay-besu2-hiero1-clpr-evm-endpoint-grpc",
    });
  });

  it("locks at least the EVM side's minimum stake on its connector", () => {
    expect(pairOf("besu2", "hiero1").connectorStake).toBe(ethers.parseEther("0.1"));
  });

  it("is wired by the primitives, with a relay of its own for its EVM side", () => {
    expect(CLPR_WIRING.pair("besu2", "hiero1", ["besu1", "besu2", "hiero1"])).toBe("primitives");
    vi.stubEnv(WIRING_ENV, wiringOf([DIRECT_PAIRS]));
    expect(process.env[WIRING_ENV]!.split("\n")).toEqual([
      "core besu1 evm",
      "core besu2 evm",
      "core hiero1 hiero",
      "pair besu1 besu2 main=BESU_BESU2_CONNECTION_ID",
      "pair besu1 hiero1 main=CONNECTION_ID",
      "pair besu2 hiero1 main=BESU2_HIERO1_CONNECTION_ID",
      "relay clpr-relay-besu2-hiero1 besu2 hiero1 RELAY_BESU2_HIERO1_SIGNING_KEY_HEX CLPR_SERVICE_BESU2_ADDRESS " +
        "http://besu2-rpc:8545 31338 QBFT HIERO_CAIP_CHAIN_ID Hiero BESU2_HIERO1_CONNECTION_ID",
    ]);
    const networks = ["besu1", "besu2", "hiero1"];
    expect(initCoreKeys("besu2", networks)).toEqual(["RELAY_BESU2_SIGNING_KEY_HEX", "RELAY_BESU2_HIERO1_SIGNING_KEY_HEX"]);
  });

  describe("on a network the catalog adds", () => {
    // A third Besu network, as an onboarding PR would declare it.
    beforeAll(() => {
      NETWORKS.besux = {
        ...NETWORKS.besu2,
        id: "besux",
        create: { ...NETWORKS.besu2.create, args: { releaseName: "besux", chainId: 31339, hostPort: 8549 } },
        rpc: { urlEnv: "BESUX_RPC_URL", default: "http://localhost:8549" },
      };
    });
    afterAll(() => {
      delete NETWORKS.besux;
    });

    it("pairs it with every endpoint the primitives handle, each EVM side with a relay of its own", () => {
      for (const peer of ["besu1", "besu2", "hiero1"]) expect(CLPR_WIRING.pair(peer, "besux", [])).toBe("primitives");
      const besu1 = definedPair("besu1", "besux").channels[0];
      expect(besu1.sides?.besu1.relay.release).toBe("clpr-relay-besu1-besux");
      expect(besu1.sides?.besux.relay.release).toBe("clpr-relay-besux-besu1");
      expect(definedPair("besux", "hiero1").sides.besux.relay?.release).toBe("clpr-relay-besux-hiero1");
    });

    it("reads each peer's bundles by the peer's own proof, under the chain ID its core records", () => {
      expect(relayPeer("besux")).toEqual({ chainIdKey: "BESUX_CAIP_CHAIN_ID", proofType: "QBFT" });
      expect(relayPeer("besu1")).toEqual({ chainIdKey: "BESU_CAIP_CHAIN_ID", proofType: "QBFT" });
      expect(relayPeer("hiero1")).toEqual({ chainIdKey: "HIERO_CAIP_CHAIN_ID", proofType: "Hiero" });
      // A contract-mode QBFT network's relay proves its set from the validator contract.
      expect(relayPeer("besu4")).toEqual({ chainIdKey: "BESU4_CAIP_CHAIN_ID", proofType: "QBFTContractMode" });
      expect(deployCoreKeys("besux")).toContain("BESUX_CAIP_CHAIN_ID");
      expect(initCoreKeys("hiero1", ["besux", "hiero1"])).toContain("HIERO_CAIP_CHAIN_ID");
    });

    it("records no key from two places, across every pair of the endpoints the primitives handle", () => {
      const endpoints = ["besu1", "besu2", "besux", "hiero1"];
      const keys = endpoints.flatMap((a, i) =>
        endpoints.slice(i + 1).flatMap((b) => [...peerVerifierKeys(a, b, "clpr"), ...peerVerifierKeys(b, a, "clpr"), ...connectKeys(a, b)]),
      );
      expect(keys.length).toBe(new Set(keys).size);
    });
  });
});

describe("besu1↔eth1", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("checks eth1's proofs with the Ethereum verifier on besu1, and besu1's with QBFT on eth1", () => {
    expect(verifierOn("besu1", "eth1")).toBe("ethereum@solidity");
    expect(verifierOn("eth1", "besu1")).toBe("qbft@solidity");
    expect(SOLIDITY_VERIFIERS["ethereum@solidity"]).toBeDefined();
    // Recorded under the name each side's verifier deploy returns.
    expect(definedPair("besu1", "eth1").sides.besu1.verifierKeys).toEqual({ ETH_VERIFIER: "ETH_VERIFIER_BESU1_ETH1_ADDRESS" });
    expect(definedPair("besu1", "eth1").sides.eth1.verifierKeys).toEqual({ QBFT_VERIFIER: "QBFT_VERIFIER_ETH1_BESU1_ADDRESS" });
  });

  it("is wired by the primitives, its eth1 relay building EthereumPOS bundles and besu1's reading them", () => {
    expect(CLPR_WIRING.pair("besu1", "eth1", ["besu1", "eth1"])).toBe("primitives");
    expect(relayPeer("eth1")).toEqual({ chainIdKey: "ETH1_CAIP_CHAIN_ID", proofType: "EthereumPOS" });
    vi.stubEnv(WIRING_ENV, wiringOf(["clpr-eth"]));
    expect(process.env[WIRING_ENV]!.split("\n")).toEqual([
      "core besu1 evm",
      "core eth1 evm",
      "pair besu1 eth1 main=BESU1_ETH1_CONNECTION_ID",
      "relay clpr-relay-besu1-eth1 besu1 eth1 RELAY_BESU1_ETH1_SIGNING_KEY_HEX CLPR_SERVICE_ADDRESS " +
        "http://besu-rpc:8545 31337 QBFT ETH1_CAIP_CHAIN_ID EthereumPOS BESU1_ETH1_CONNECTION_ID",
      "relay clpr-relay-eth1-besu1 eth1 besu1 RELAY_ETH1_BESU1_SIGNING_KEY_HEX CLPR_SERVICE_ETH1_ADDRESS " +
        "http://eth1-rpc:8545 11155111 EthereumPOS BESU_CAIP_CHAIN_ID QBFT BESU1_ETH1_CONNECTION_ID",
    ]);
  });
});

describe("hiero1↔eth1", () => {
  it("wires hiero1↔eth1 by the primitives: Hiero's Ethereum verifier (0x171) checks eth1, eth1's relay builds EthereumPOS bundles", () => {
    expect(verifierOn("hiero1", "eth1")).toBe("ethereum@hcn");
    expect(HIERO_VERIFIERS["ethereum@hcn"]?.systemContract).toBe("0.0.369");
    expect(CLPR_WIRING.pair("hiero1", "eth1", ["hiero1", "eth1"])).toBe("primitives");
    vi.stubEnv(WIRING_ENV, wiringOf(["clpr-hiero-eth"]));
    expect(process.env[WIRING_ENV]!.split("\n")).toEqual([
      "core hiero1 hiero",
      "core eth1 evm",
      "pair hiero1 eth1 main=HIERO1_ETH1_CONNECTION_ID",
      "relay clpr-relay-eth1-hiero1 eth1 hiero1 RELAY_ETH1_HIERO1_SIGNING_KEY_HEX CLPR_SERVICE_ETH1_ADDRESS " +
        "http://eth1-rpc:8545 11155111 EthereumPOS HIERO_CAIP_CHAIN_ID Hiero HIERO1_ETH1_CONNECTION_ID",
    ]);
  });
});

describe("besu4↔hiero1", () => {
  it("wires besu4↔hiero1 by the primitives: Hiero's BesuQBFT verifier (0x16f) checks besu4, besu4's relay builds contract-mode bundles", () => {
    expect(verifierOn("hiero1", "besu4")).toBe("qbft@hcn");
    expect(CLPR_WIRING.pair("besu4", "hiero1", ["besu4", "hiero1"])).toBe("primitives");
    vi.stubEnv(WIRING_ENV, wiringOf(["clpr-qbft-contract-hiero"]));
    expect(process.env[WIRING_ENV]!.split("\n")).toEqual([
      "core hiero1 hiero",
      "core besu4 evm",
      "pair hiero1 besu4 main=HIERO1_BESU4_CONNECTION_ID",
      // besu4's hop cap (relayHopCap) goes last.
      "relay clpr-relay-besu4-hiero1 besu4 hiero1 RELAY_BESU4_HIERO1_SIGNING_KEY_HEX CLPR_SERVICE_BESU4_ADDRESS " +
        "http://besu4-rpc:8545 31343 QBFTContractMode HIERO_CAIP_CHAIN_ID Hiero HIERO1_BESU4_CONNECTION_ID 1",
    ]);
  });
});
