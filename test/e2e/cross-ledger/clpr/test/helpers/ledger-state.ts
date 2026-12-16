/**
 * What a CLPR ledger exposes through its read APIs, and what setup configured it with, for the cases of
 * clpr/read-apis and clpr/endpoint-manifest.
 *
 *   - Reads. An endpoint with the Solidity ClprService is read through its views, with eth_calls. Hiero
 *     exposes CLPR state only through its getLedgerConfiguration and getEndpointManifest queries, read
 *     through yahcli on the network's own HAPI connection. `ledgerConfiguration` reads either kind, in
 *     one shape, for a case bound to both.
 *   - Expected values. What init gives each network comes from the wiring tables (clpr/lib/wiring/), by
 *     network id. The values setup registers on a pair (its channel's connector, the relay's endpoint)
 *     are read from a pair the run wired the ledger into, one with a Hiero network first.
 */

import { ethers } from "ethers";
import { requireEnv } from "#shared/chains.js";
import { fetchFramedHieroProofs } from "#shared/hiero-proofs.js";
import type { HieroHapiClient } from "#shared/chains/hiero-hapi.js";
import { relayEndpointOf } from "#clpr/wiring/core.js";
import { HIERO_CAIP_CHAIN_ID, HIERO_SERVICE_ADDRESS, HIERO_THROTTLES } from "#clpr/besu-hiero-config.js";
import { seedEndpoint } from "#clpr/qbft-config-proof.js";
import { coreKeys, deployerKey, evmInitConfig, familyOf } from "#clpr/wiring/networks.js";
import { definedPair, networksOf, wiredPairsOf, type Pair } from "#clpr/wiring/pairs.js";
import { channelOf, type Channel } from "./channels.js";
import type { ClprEvmFacet } from "./clpr-evm.js";
import { getHieroEndpointManifest, getHieroLedgerConfiguration } from "./hiero-clpr.js";
import type { ClprEndpoint } from "./role-handles.js";

export const ZERO_ADDRESS = ethers.ZeroAddress;
export const ZERO_HASH = ethers.ZeroHash;

/** ClprTypes.ConnectionStatus.ACTIVE, as a view returns it. */
export const CHANNEL_ACTIVE = 1n;
/** ClprTypes.EndpointStatus, as a view returns it. */
export const ENDPOINT_NONE = 0n;
export const ENDPOINT_PENDING = 1n;
export const ENDPOINT_LIVE = 2n;

const THROTTLES_TYPE = "tuple(uint32,uint64,uint64,uint32,uint64,uint32,uint32)";
const abi = ethers.AbiCoder.defaultAbiCoder();

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A ClprTypes.Endpoint, as setup registers it and a view returns it. */
export interface Endpoint {
  ipAddress: string;
  port: number;
  tlsCertificate: string;
  accountId: string;
}

/** A struct a view returns, as a plain object. */
export function plain(result: ethers.Result): Record<string, unknown> {
  return result.toObject();
}

/** A random 32-byte value, e.g. an id nothing registered. */
export function randomBytes32(): string {
  return ethers.hexlify(ethers.randomBytes(32));
}

const b64ToHex = (b64: string) => ethers.hexlify(ethers.decodeBase64(b64));

/** Throttles keyed and valued alike whatever their source: snake_case keys, decimal string values. */
export function normalizeThrottles(throttles: Record<string, unknown> | ethers.Result): Record<string, string> {
  const entries = Object.entries(throttles instanceof ethers.Result ? throttles.toObject() : throttles);
  return Object.fromEntries(entries.map(([k, v]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), String(v)]));
}

/** A ledger's own configuration, as its getLedgerConfiguration returns it. */
export interface LedgerConfiguration {
  protocolVersion: number;
  chainId: string;
  /** Lowercase hex. */
  serviceAddress: string;
  throttles: Record<string, string>;
  /** Where the API returns them: the Solidity ClprService does. */
  timestampNanos?: bigint;
  trustAnchor?: string;
  trustAnchorId?: string;
}

/** Hiero's queries, once per network: the configuration and manifest setup leaves don't change while a file runs. */
const hieroQueries = new Map<string, Promise<unknown>>();

function once<T>(key: string, query: () => Promise<T>): Promise<T> {
  let result = hieroQueries.get(key) as Promise<T> | undefined;
  if (!result) {
    result = query();
    hieroQueries.set(key, result);
    result.catch(() => hieroQueries.delete(key));
  }
  return result;
}

/** Hiero's getLedgerConfiguration query, on `client`'s network. */
export async function hieroLedgerConfiguration(client: HieroHapiClient): Promise<LedgerConfiguration> {
  const { configuration } = await once(`${client.network} ledger-configuration`, () =>
    getHieroLedgerConfiguration({ network: client.hapi.yahcliNetwork }),
  );
  console.log(`[ledger-state] ${client.network} ledger configuration: ${JSON.stringify(configuration)}`);
  const config = configuration as Json;
  return {
    protocolVersion: Number(config.protocol_version),
    chainId: config.chain_id,
    serviceAddress: b64ToHex(config.service_address),
    throttles: normalizeThrottles(config.throttles),
  };
}

/** Hiero's getEndpointManifest query, on `client`'s network: whether it is finalized, and the service it names. */
export async function hieroEndpointManifest(client: HieroHapiClient): Promise<{ finalized: boolean; serviceAddress: string }> {
  const { finalized, manifest } = await once(`${client.network} endpoint-manifest`, () =>
    getHieroEndpointManifest({ network: client.hapi.yahcliNetwork }),
  );
  console.log(`[ledger-state] ${client.network} endpoint manifest: ${JSON.stringify(manifest)}`);
  return { finalized, serviceAddress: b64ToHex((manifest as Json).service_address) };
}

/** Hiero's endpoint manifest as its getEndpointManifest query returns it, with the query's state proof of it. */
export interface HieroManifest {
  finalized: boolean;
  version: bigint;
  /** Lowercase hex. */
  serviceAddress: string;
  endpoints: Endpoint[];
  /** The StateProof of the manifest, hex. */
  proof: string;
}

/**
 * Hiero's getEndpointManifest query on `client`'s network, read now: unlike `hieroEndpointManifest`, not
 * once per file, for a case that compares the manifest with what a peer holds at that moment.
 */
export async function hieroManifestNow(client: HieroHapiClient): Promise<HieroManifest> {
  const { finalized, manifest, manifestStateProof } = await getHieroEndpointManifest({ network: client.hapi.yahcliNetwork });
  console.log(`[ledger-state] ${client.network} endpoint manifest: ${JSON.stringify(manifest)}`);
  const m = manifest as Json;
  const endpoints = ((m.endpoints ?? []) as Json[]).map((e) => ({
    ipAddress: e.service_endpoint?.ip_address ?? "",
    port: Number(e.service_endpoint?.port ?? 0),
    tlsCertificate: b64ToHex(e.tls_certificate ?? ""),
    accountId: b64ToHex(e.account_id ?? ""),
  }));
  return {
    finalized,
    version: BigInt(m.version ?? 0),
    serviceAddress: b64ToHex(m.service_address),
    endpoints,
    proof: b64ToHex(manifestStateProof),
  };
}

/** `client`'s ledger's latest signed config proof, framed for the v2 HieroVerifier. */
export function framedHieroConfigProof(client: HieroHapiClient): string {
  return fetchFramedHieroProofs({ network: client.hapi.yahcliNetwork }, `${client.network}-config-proof`).configProof;
}

/** The Solidity ClprService's getLedgerConfiguration. */
export async function evmLedgerConfiguration(evm: ClprEvmFacet): Promise<LedgerConfiguration> {
  const cfg = await evm.clprService().getLedgerConfiguration.staticCall();
  return {
    protocolVersion: Number(cfg.protocolVersion),
    chainId: cfg.chainId,
    serviceAddress: cfg.serviceAddress,
    throttles: normalizeThrottles(cfg.throttles),
    timestampNanos: cfg.nanosSinceEpoch,
    trustAnchor: cfg.trustAnchor,
    trustAnchorId: cfg.trustAnchorId,
  };
}

/** An endpoint's getLedgerConfiguration, through the API its kind of service has. */
export function ledgerConfiguration(endpoint: ClprEndpoint): Promise<LedgerConfiguration> {
  if (endpoint.service === "solidity") {
    if (!endpoint.evm) throw new Error(`[ledger-state] ${endpoint.network}: its ClprService is read over JSON-RPC, which it lacks`);
    return evmLedgerConfiguration(endpoint.evm);
  }
  if (!endpoint.hapi) throw new Error(`[ledger-state] ${endpoint.network}: Hiero's configuration is read over HAPI, which it lacks`);
  return hieroLedgerConfiguration(endpoint.hapi.client);
}

/**
 * The configuration init gives `network`: on Hiero, the file update-ledger-configuration pushes (whose
 * chain id the network keeps from its genesis); on an EVM, its core's address and chain id, and the
 * throttles init-core initializes it with.
 */
export function initLedgerConfiguration(network: string): Omit<LedgerConfiguration, "timestampNanos" | "trustAnchor" | "trustAnchorId"> {
  if (familyOf(network) === "hiero") {
    return { protocolVersion: 1, chainId: HIERO_CAIP_CHAIN_ID, serviceAddress: HIERO_SERVICE_ADDRESS, throttles: normalizeThrottles(HIERO_THROTTLES) };
  }
  const keys = coreKeys(network);
  return {
    protocolVersion: 1,
    chainId: requireEnv(keys.caipChainId),
    serviceAddress: requireEnv(keys.clprService).toLowerCase(),
    throttles: normalizeThrottles(evmInitConfig(network).throttles),
  };
}

/** The economic configuration init gives an EVM network, as getEconomicConfig returns it. */
export function initEconomicConfig(network: string): Record<string, bigint> {
  return Object.fromEntries(Object.entries(evmInitConfig(network).economics).map(([k, v]) => [k, BigInt(v)]));
}

/** keccak-256 of the ABI encoding of the seven fields getLedgerConfiguration returns, in order. */
export function ledgerConfigurationHash(cfg: ethers.Result): string {
  return ethers.keccak256(
    abi.encode(
      ["uint32", "string", "bytes", "uint96", THROTTLES_TYPE, "bytes", "bytes"],
      [cfg.protocolVersion, cfg.chainId, cfg.serviceAddress, cfg.nanosSinceEpoch, cfg.throttles, cfg.trustAnchor, cfg.trustAnchorId],
    ),
  );
}

/** keccak-256 of the ABI encoding of the peer configuration a channel (getChannel) holds. */
export function channelPeerConfigHash(ch: ethers.Result): string {
  return ethers.keccak256(
    abi.encode(
      ["string", "bytes", "uint96", THROTTLES_TYPE, "bytes", "bytes"],
      [ch.chainId, ch.peerServiceAddress, ch.peerConfigTimestamp, ch.peerThrottles, ch.trustAnchor, ch.trustAnchorId],
    ),
  );
}

/** A ClprTypes.Endpoint a view returns, as a plain object. */
export function endpointOf(e: ethers.Result): Endpoint {
  return { ipAddress: e.ipAddress, port: Number(e.port), tlsCertificate: e.tlsCertificate, accountId: e.accountId };
}

/** The endpoints of a manifest a view returns. */
export function endpointsOf(manifest: ethers.Result): Endpoint[] {
  return (manifest.endpoints as ethers.Result[]).map(endpointOf);
}

/** A ClprTypes.ManifestUpdateEntry that admits a fresh endpoint at `ip:port` for `registrant`. */
export { manifestUpdateEntry } from "#clpr/qbft-config-proof.js";

/**
 * A pair (clpr/lib/wiring/pairs.ts) the run wired `ledger` into, and the network at its other end: the
 * pair whose channel, connector and relay the cases that bind only a ledger read. One with a Hiero
 * network comes first, else the first wiredPairsOf gives.
 */
function wiredPairOf(ledger: string): { pair: Pair; peer: string } {
  const wired = wiredPairsOf(ledger).map((pair) => ({ pair, peer: networksOf(pair).find((id) => id !== ledger)! }));
  const found = wired.find(({ peer }) => familyOf(peer) === "hiero") ?? wired[0];
  if (!found) {
    throw new Error(
      `[ledger-state] the run wired ${ledger} into no pair (clpr/lib/wiring/pairs.ts) whose connector and relay registration these cases read`,
    );
  }
  return found;
}

/** The relay that serves `ledger` on its wired pair's main channel: its signing address, and the endpoint it registered (its gRPC Service's ClusterIP). */
export function relayRegistration(ledger: string): { address: string; endpoint: Endpoint } {
  const { pair, peer } = wiredPairOf(ledger);
  const main = pair.channels.find((c) => c.name === "main");
  const relay = main?.sides?.[ledger]?.relay ?? pair.sides[ledger].relay;
  if (!relay) throw new Error(`[ledger-state] no relay serves ${ledger} on its pair with ${peer} (clpr/lib/wiring/pairs.ts)`);
  const { ip, port } = relayEndpointOf(relay);
  return {
    address: ethers.computeAddress(requireEnv(relay.signingKeyKey)),
    endpoint: seedEndpoint(ip, port),
  };
}

/** The connector setup registered on the main channel of `ledger`'s wired pair, as getConnector returns it. */
export function registeredConnector(ledger: string): { channel: Channel; connector: Record<string, unknown> } {
  const { pair, peer } = wiredPairOf(ledger);
  const channel = channelOf(ledger, peer);
  const main = pair.channels.find((c) => c.name === "main");
  const key = main?.sides?.[ledger]?.connectorKey ?? pair.sides[ledger].connectorKey;
  if (!key) throw new Error(`[ledger-state] ${ledger}↔${peer}: no connector on ${ledger} (clpr/lib/wiring/pairs.ts)`);
  return {
    channel,
    connector: {
      connectorId: channel.connectorId,
      connectorContract: ethers.getAddress(requireEnv(key)),
      // connect registers it from the key that deploys and owns the network's CLPR contracts.
      admin: ethers.computeAddress(deployerKey(ledger)),
      lockedStake: pair.connectorStake,
      slashCount: 0n,
    },
  };
}

/** The events the service has logged up to `blockTag` that change its channel and connector counts. */
export async function countChangingLogs(
  evm: ClprEvmFacet,
  blockTag: number,
): Promise<{ channels: number; registered: number; deregistered: number; banned: number }> {
  const logs = (event: string) =>
    evm.client.provider.getLogs({ address: evm.serviceAddress, topics: [ethers.id(event)], fromBlock: 0, toBlock: blockTag });
  const [channels, registered, deregistered, slashed] = await Promise.all([
    logs("ChannelCompleted(bytes32,string,bytes,address,bytes32)"),
    logs("ConnectorRegistered(bytes32,address,address,uint256)"),
    logs("ConnectorDeregistered(bytes32,address,uint256)"),
    logs("ConnectorSlashed(bytes32,uint256,uint32,bool)"),
  ]);
  // A slash that bans a connector (e.g. on a CONNECTOR_NOT_FOUND / CONNECTOR_UNDERFUNDED reply) deletes
  // it and drops connectorCount without a ConnectorDeregistered event.
  const banned = slashed.filter((log) => abi.decode(["uint256", "uint32", "bool"], log.data)[2] === true).length;
  return { channels: channels.length, registered: registered.length, deregistered: deregistered.length, banned };
}

/** The id of the DATA message a send's receipt queued on `channelId`, from the service's MessageQueued. */
export function queuedDataMessage(evm: ClprEvmFacet, receipt: ethers.TransactionReceipt, channelId: string): bigint | undefined {
  const service = evm.clprService();
  const DATA = 0n;
  for (const log of receipt.logs) {
    let parsed: ethers.LogDescription | null = null;
    try {
      parsed = service.interface.parseLog(log);
    } catch {
      parsed = null;
    }
    if (parsed?.name === "MessageQueued" && parsed.args.channelId === channelId && parsed.args.messageType === DATA) {
      return parsed.args.messageId as bigint;
    }
  }
  return undefined;
}
