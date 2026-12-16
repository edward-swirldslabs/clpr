/**
 * The direct pairs the wiring primitives connect, and what each side of a pair needs beyond its
 * core and its verifier: the relay that serves it, the contracts its connections use, and the
 * connections (channels) themselves. Every name here is a state-store key the tests read.
 *
 * Two pairs are written out (PAIR_OVERRIDES), with the names the tests read. Any other pair of
 * endpoints the primitives handle is generated from the two network ids, with names that carry both,
 * so no key of one pair is another's.
 *
 * A side's contracts, connector and relay serve all its channels, unless a channel has its own.
 * A channel is named after the connection it opens (catalog/topologies.ts): a run opens only the
 * channels its scenario instances name, which setup passes in CLPR_WIRING.
 */

import { ethers } from "ethers";
import type { Product } from "#shared/paths.js";
import { CONNECTOR_STAKE } from "#clpr/besu-hiero-config.js";
import { getNetworkDef, NETWORKS } from "#catalog/networks.js";
import { catalogOrder, derives } from "#catalog/topologies.js";
import { evmInitConfig, familyOf } from "./networks.js";

/** A relay that submits the peer's bundles to a side and serves that side's sync endpoint. */
export interface RelaySide {
  /** Its Helm release, installed in stage 2. */
  release: string;
  /** Its in-cluster gRPC sync endpoint, which the peer dials. */
  grpcHost: string;
  grpcPort: number;
  /** The state key holding its signing key; init funds that key and registers it as an endpoint. */
  signingKeyKey: string;
}

/** A contract a side's connections use, recorded under `key`. */
export interface EndpointContract {
  key: string;
  contract: string;
  /**
   * Where it comes from: a clpr-smart-contracts artifact, this repo's CLPR fixtures
   * (clpr/test/fixtures/contracts), or an init-code file from the Hiero repo's test clients,
   * created through yahcli.
   */
  source: "clpr-smart-contracts" | "fixtures" | "hiero-test-clients";
  /** Constructed with the side's CLPR service: its ClprService, or Hiero's CLPR precompile. */
  takesClprService?: boolean;
  /** On Hiero, its contract id is recorded under this key too. */
  contractIdKey?: string;
  /** Deployed only for these products. */
  products?: readonly Product[];
}

export interface PairSide {
  relay?: RelaySide;
  contracts: readonly EndpointContract[];
  /** The key of its channels' connector: an address on an EVM, a contract id on Hiero. */
  connectorKey?: string;
  /** The keys its verifier's contracts are recorded under, by the names the verifier deploy returns. */
  verifierKeys?: Readonly<Record<string, string>>;
}

/** What one side has for one channel alone. */
export interface ChannelSide {
  connectorKey: string;
  contracts: readonly EndpointContract[];
  /** The relay serving this side on this channel. */
  relay: RelaySide;
}

export interface Channel {
  /** The connection it opens (catalog/topologies.ts), which also names its logs. The first is the pair's `main`. */
  name: string;
  idKey: string;
  connectorIdKey: string;
  /** An `overrideEnv` value replaces the random salt; `key`, when set, records the salt. */
  salt?: { key?: string; overrideEnv: string };
  /** Keyed by network id. */
  sides?: Readonly<Record<string, ChannelSide>>;
}

export interface Pair {
  /** Keyed by network id; exactly two. */
  sides: Readonly<Record<string, PairSide>>;
  channels: readonly Channel[];
  /** What each side's createConnector locks: at least the minimum locked stake of both. */
  connectorStake: bigint;
  /** Records the operator's uncompressed public key under this key. */
  operatorKey?: string;
  /** Records the peer service address the EVM side stores for its channels under this key. */
  peerServiceKey?: string;
  /** Prefixes its yahcli log names, so that two pairs on one Hiero network keep separate logs. */
  logPrefix?: string;
}

const RELAY_GRPC_PORT = Number(process.env.RELAY_GRPC_PORT ?? 9545);

/** Each clpr-relay release exposes its sync server as the Service <release>-clpr-evm-endpoint-grpc. */
function relay(release: string, hostEnv: string, signingKeyKey: string): RelaySide {
  return {
    release,
    grpcHost: process.env[hostEnv] ?? `${release}-clpr-evm-endpoint-grpc`,
    grpcPort: RELAY_GRPC_PORT,
    signingKeyKey,
  };
}

// besu1↔besu2: one relay per network, or a single relay serving both.
const RELAY_BESU = relay("clpr-relay-besu", "RELAY_BESU_GRPC_HOST", "RELAY_BESU_SIGNING_KEY_HEX");
const RELAY_BESU2 = relay("clpr-relay-besu2", "RELAY_BESU2_GRPC_HOST", "RELAY_BESU2_SIGNING_KEY_HEX");

/** A besu1↔besu2 channel. Its keys carry `tag` after the network names: BESU_BESU2_<tag>_CONNECTION_ID, … */
function besuBesuChannel(name: string, tag: string, relays: { besu1: RelaySide; besu2: RelaySide }): Channel {
  const t = tag ? `_${tag}` : "";
  const side = (net: "BESU" | "BESU2", relaySide: RelaySide): ChannelSide => ({
    connectorKey: `CONNECTOR_${net}${t}_ADDRESS`,
    contracts: [
      { key: `CONNECTOR_${net}${t}_ADDRESS`, contract: "MockClprConnector", source: "clpr-smart-contracts" },
      { key: `E2E_APP_${net}${t}_ADDRESS`, contract: "E2EApplication", source: "clpr-smart-contracts" },
    ],
    relay: relaySide,
  });
  return {
    name,
    idKey: `BESU_BESU2${t}_CONNECTION_ID`,
    connectorIdKey: `BESU_BESU2${t}_CONNECTOR_ID`,
    salt: { overrideEnv: `BESU_BESU2${t}_SALT` },
    sides: { besu1: side("BESU", relays.besu1), besu2: side("BESU2", relays.besu2) },
  };
}

const TWO_RELAYS = { besu1: RELAY_BESU, besu2: RELAY_BESU2 };

/** The pairs written out, with the key names the tests read. */
export const PAIR_OVERRIDES: readonly Pair[] = [
  {
    sides: {
      besu1: {
        relay: relay("clpr-relay", "RELAY_GRPC_HOST", "RELAY_SIGNING_KEY_HEX"),
        contracts: [
          { key: "MOCK_CONNECTOR_ADDRESS", contract: "MockClprConnector", source: "clpr-smart-contracts" },
          { key: "E2E_APPLICATION_ADDRESS", contract: "E2EApplication", source: "clpr-smart-contracts" },
          { key: "BUNDLE_ENCODER_ADDRESS", contract: "BundleEncoderHelper", source: "clpr-smart-contracts" },
          { key: "PING_PONG_BESU_ADDRESS", contract: "PingPong", source: "fixtures", takesClprService: true },
          { key: "REVERTING_APP_BESU_ADDRESS", contract: "RevertingApp", source: "fixtures" },
        ],
        connectorKey: "MOCK_CONNECTOR_ADDRESS",
        verifierKeys: { HIERO_VERIFIER: "E2E_VERIFIER_ADDRESS", TSS_VERIFIER: "TSS_VERIFIER_ADDRESS" },
      },
      hiero1: {
        contracts: [
          {
            key: "PING_PONG_HIERO_ADDRESS",
            contract: "PingPong",
            source: "fixtures",
            takesClprService: true,
            contractIdKey: "PING_PONG_HIERO_CONTRACT_ID",
          },
          { key: "HIERO_SEND_MESSAGE_WRAPPER", contract: "ClprSendMessage", source: "hiero-test-clients", products: ["clpr"] },
        ],
        connectorKey: "PING_PONG_HIERO_CONTRACT_ID",
      },
    },
    channels: [
      {
        name: "main",
        idKey: "CONNECTION_ID",
        connectorIdKey: "CONNECTOR_ID",
        salt: { key: "CONNECTION_SALT", overrideEnv: "CLPR_CONNECTION_SALT" },
      },
      // The channel-close cases close these, one per close direction; closing a channel is permanent.
      {
        name: "close-from-hiero",
        idKey: "BESU_HIERO_CLOSE_FROM_HIERO_CHANNEL_ID",
        connectorIdKey: "BESU_HIERO_CLOSE_FROM_HIERO_CONNECTOR_ID",
      },
      {
        name: "close-from-besu",
        idKey: "BESU_HIERO_CLOSE_FROM_BESU_CHANNEL_ID",
        connectorIdKey: "BESU_HIERO_CLOSE_FROM_BESU_CONNECTOR_ID",
      },
    ],
    connectorStake: CONNECTOR_STAKE,
    operatorKey: "OPERATOR_PUBKEY",
    peerServiceKey: "BESU_HIERO_PEER_SERVICE_ADDRESS",
  },
  {
    // Each side checks the other's proofs through the QBFT verifier of its own, which every channel
    // shares. Every channel has its own connector and application on each side, so the suites that
    // use one never disturb another's.
    sides: {
      besu1: { contracts: [], verifierKeys: { QBFT_VERIFIER: "QBFT_VERIFIER_BESU1_ADDRESS" } },
      besu2: { contracts: [], verifierKeys: { QBFT_VERIFIER: "QBFT_VERIFIER_BESU2_ADDRESS" } },
    },
    channels: [
      besuBesuChannel("main", "", TWO_RELAYS),
      // One multi-chain relay serves both sides.
      besuBesuChannel("single-relay", "SINGLE", { besu1: RELAY_BESU, besu2: RELAY_BESU }),
      // The lifecycle cases close this one.
      besuBesuChannel("lifecycle", "LIFECYCLE", TWO_RELAYS),
      // A second channel on the same ClprService pair as main, for the parallel cases.
      besuBesuChannel("parallel", "PARALLEL", TWO_RELAYS),
      besuBesuChannel("adversarial", "ADVERSARIAL", TWO_RELAYS),
      // A second valid channel for bundle-adversarial's connection-binding checks.
      besuBesuChannel("adversarial-2", "ADVERSARIAL_2", TWO_RELAYS),
      // bundle-prefix-backlog drains a multi-bundle backlog on it.
      besuBesuChannel("backlog", "BACKLOG", TWO_RELAYS),
    ],
    connectorStake: ethers.parseEther("0.1"),
  },
];

export function networksOf(pair: Pair): [string, string] {
  return Object.keys(pair.sides) as [string, string];
}

/** A network id as it appears in a key name: BESU2, HIERO1. */
const keyName = (id: string) => id.toUpperCase().replace(/[^A-Z0-9]/g, "_");

/** The relay a generated pair gives its EVM side `on`, facing `peer`: a release of its own. */
function pairRelay(on: string, peer: string): RelaySide {
  const tag = `${keyName(on)}_${keyName(peer)}`;
  return relay(`clpr-relay-${on}-${peer}`, `RELAY_${tag}_GRPC_HOST`, `RELAY_${tag}_SIGNING_KEY_HEX`);
}

/**
 * The name an EVM side's verifier deploy returns its contract under (clpr/lib/wiring/verifiers.ts), by
 * the proof of the peer it checks.
 */
const VERIFIER_NAMES: Readonly<Record<string, string>> = { qbft: "QBFT_VERIFIER", ethereum: "ETH_VERIFIER" };

/** The key the verifier `on` runs to check `peer` is recorded under, in a generated pair. */
function verifierKeysFacing(on: string, peer: string): Record<string, string> {
  const name = VERIFIER_NAMES[getNetworkDef(peer).facts.proof ?? ""];
  return name ? { [name]: `${name}_${keyName(on)}_${keyName(peer)}_ADDRESS` } : {};
}

/** What each EVM side's createConnector locks: at least every side's minimum locked stake. */
function stakeFor(evmSides: readonly string[]): bigint {
  return evmSides
    .map((id) => BigInt(evmInitConfig(id).economics.minLockedStake))
    .reduce((max, stake) => (stake > max ? stake : max), CONNECTOR_STAKE);
}

/**
 * The pair of `a` and `b` no override writes out: its `main` channel, and on each EVM side a relay,
 * a connector and, facing Hiero, the Hiero verifier stack and a PingPong application, with key
 * names that carry both network ids.
 */
function generatedPair(a: string, b: string): Pair {
  const ab = `${keyName(a)}_${keyName(b)}`;
  const main: Channel = {
    name: "main",
    idKey: `${ab}_CONNECTION_ID`,
    connectorIdKey: `${ab}_CONNECTOR_ID`,
    salt: { key: `${ab}_CONNECTION_SALT`, overrideEnv: `${ab}_SALT` },
  };
  const families = [familyOf(a), familyOf(b)];
  if (families[0] === "evm" && families[1] === "evm") {
    const side = (on: string, peer: string): ChannelSide => {
      const t = `${keyName(on)}_${keyName(peer)}`;
      return {
        connectorKey: `CONNECTOR_${t}_ADDRESS`,
        contracts: [
          { key: `CONNECTOR_${t}_ADDRESS`, contract: "MockClprConnector", source: "clpr-smart-contracts" },
          { key: `E2E_APP_${t}_ADDRESS`, contract: "E2EApplication", source: "clpr-smart-contracts" },
        ],
        relay: pairRelay(on, peer),
      };
    };
    return {
      // Each side checks the other's proofs through a verifier of its own, for the peer's proof.
      sides: {
        [a]: { contracts: [], verifierKeys: verifierKeysFacing(a, b) },
        [b]: { contracts: [], verifierKeys: verifierKeysFacing(b, a) },
      },
      channels: [{ ...main, sides: { [a]: side(a, b), [b]: side(b, a) } }],
      connectorStake: stakeFor([a, b]),
      logPrefix: `${a}-${b}-`,
    };
  }
  if (families[0] === families[1]) throw new Error(`${a}↔${b}: nothing generates a pair of two ${families[0]} endpoints`);
  const [evm, hiero] = families[0] === "evm" ? [a, b] : [b, a];
  const eh = `${keyName(evm)}_${keyName(hiero)}`;
  const he = `${keyName(hiero)}_${keyName(evm)}`;
  return {
    sides: {
      [evm]: {
        relay: pairRelay(evm, hiero),
        contracts: [
          { key: `CONNECTOR_${eh}_ADDRESS`, contract: "MockClprConnector", source: "clpr-smart-contracts" },
          { key: `PING_PONG_${eh}_ADDRESS`, contract: "PingPong", source: "fixtures", takesClprService: true },
        ],
        connectorKey: `CONNECTOR_${eh}_ADDRESS`,
        verifierKeys: { HIERO_VERIFIER: `HIERO_VERIFIER_${eh}_ADDRESS`, TSS_VERIFIER: `TSS_VERIFIER_${eh}_ADDRESS` },
      },
      [hiero]: {
        contracts: [
          {
            key: `PING_PONG_${he}_ADDRESS`,
            contract: "PingPong",
            source: "fixtures",
            takesClprService: true,
            contractIdKey: `PING_PONG_${he}_CONTRACT_ID`,
          },
        ],
        connectorKey: `PING_PONG_${he}_CONTRACT_ID`,
      },
    },
    channels: [main],
    connectorStake: stakeFor([evm]),
    operatorKey: `${ab}_OPERATOR_PUBKEY`,
    peerServiceKey: `${ab}_PEER_SERVICE_ADDRESS`,
    logPrefix: `${a}-${b}-`,
  };
}

/** CLPR_WIRING: the pairs and channels a run wires, as `plan.ts wiring` prints them. */
export const WIRING_ENV = "CLPR_WIRING";

const pairKey = (a: string, b: string) => [a, b].sort().join(" ");

/**
 * The channels the run wires, by pair (`pair <a> <b> <name>=<idKey>,…` lines), or undefined when
 * CLPR_WIRING is unset: a primitive run by hand, which wires every channel of its pair.
 */
export function runChannels(env: NodeJS.ProcessEnv = process.env): Map<string, Set<string>> | undefined {
  const raw = env[WIRING_ENV];
  if (raw === undefined) return undefined;
  const channels = new Map<string, Set<string>>();
  for (const line of raw.split("\n")) {
    const [kind, a, b, list = ""] = line.trim().split(/\s+/);
    if (kind !== "pair") continue;
    channels.set(pairKey(a, b), new Set(list.split(",").filter(Boolean).map((entry) => entry.split("=")[0])));
  }
  return channels;
}

/** The override for `a` and `b`, in either order, if one is written out. */
export function overrideOf(a: string, b: string): Pair | undefined {
  return PAIR_OVERRIDES.find((p) => p.sides[a] && p.sides[b] && a !== b);
}

/**
 * The pair of `a` and `b`, in either order, with every channel it defines: its override, or else the
 * pair generated for the two in catalog order, so its key names never depend on the argument order.
 */
export function definedPair(a: string, b: string): Pair {
  if (a === b) throw new Error(`${a}↔${b}: a pair needs two networks`);
  const [first, second] = catalogOrder([a, b]);
  return overrideOf(a, b) ?? generatedPair(first, second);
}

/** The pair as this run wires it: with only the channels CLPR_WIRING names, or every channel when it is unset. */
function asRun(pair: Pair, wiring: Map<string, Set<string>> | undefined): Pair {
  if (!wiring) return pair;
  const named = wiring.get(pairKey(...networksOf(pair))) ?? new Set<string>();
  return { ...pair, channels: pair.channels.filter((c) => named.has(c.name)) };
}

/** The pair of `a` and `b`, in either order, as this run wires it. */
export function pairOf(a: string, b: string): Pair {
  return asRun(definedPair(a, b), runChannels());
}

/**
 * The pairs among `networks` the run wires, as it wires them: CLPR_WIRING's, or, when it is unset,
 * every override whose two networks are both there.
 */
export function selectedPairs(networks: readonly string[]): Pair[] {
  const wiring = runChannels();
  if (!wiring) return PAIR_OVERRIDES.filter((p) => networksOf(p).every((id) => networks.includes(id)));
  return [...wiring.keys()]
    .map((key) => key.split(" ") as [string, string])
    .filter((ids) => ids.every((id) => networks.includes(id)))
    .map(([a, b]) => asRun(definedPair(a, b), wiring));
}

/**
 * The pairs of `id` the run wired, as setup recorded them, each with only the channels setup opened:
 * written-out pairs first, then generated ones in catalog order, kept when their main channel is open.
 * Unlike selectedPairs it needs no CLPR_WIRING, which stage 6 doesn't carry, so the tests read it.
 */
export function wiredPairsOf(id: string, env: NodeJS.ProcessEnv = process.env): Pair[] {
  const pairs = PAIR_OVERRIDES.filter((p) => p.sides[id]);
  for (const peer of catalogOrder(Object.keys(NETWORKS))) {
    if (peer === id || overrideOf(id, peer) || !(NETWORKS[peer].facts.role ?? []).includes("clpr/endpoint")) continue;
    // Nothing generates a pair of two endpoints of one family that isn't EVM (two Hiero networks), nor of two
    // whose edges don't both derive.
    if (familyOf(id) === familyOf(peer) && familyOf(id) !== "evm") continue;
    if (!derives(id, peer) || !derives(peer, id)) continue;
    pairs.push(definedPair(id, peer));
  }
  return pairs
    .filter((pair) => pair.channels.some((c) => c.name === "main" && !!env[c.idKey]))
    .map((pair) => ({ ...pair, channels: pair.channels.filter((c) => !!env[c.idKey]) }));
}

/** The contracts a side deploys for `product`. */
export function contractsFor(side: { contracts: readonly EndpointContract[] }, product: Product): EndpointContract[] {
  return side.contracts.filter((c) => !c.products || c.products.includes(product));
}

/** Every relay that serves `id` on `pair`: the side's, and each channel's own. */
export function relaysOf(pair: Pair, id: string): RelaySide[] {
  return [pair.sides[id]?.relay, ...pair.channels.map((c) => c.sides?.[id]?.relay)].filter((r): r is RelaySide => !!r);
}
