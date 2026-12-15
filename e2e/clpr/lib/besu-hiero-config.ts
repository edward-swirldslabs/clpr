/**
 * besu-hiero-config.ts
 *
 * The configuration the besu1↔hiero1 setup writes, shared by the wiring
 * primitives (clpr/lib/wiring/) and the tests that read it back
 * (clpr/test/transport/read-apis.test.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ethers } from "ethers";
import type { ClprThrottlesJson } from "#shared/build-config-proof.js";
import { SHARED_FIXTURES_DIR } from "#shared/paths.js";

// Besu's local throttles (initialize), also advertised to each peer in the
// connections stage's config proofs.
export const BESU_THROTTLES = {
  maxMessagesPerBundle: 100n,
  maxMessagePayloadBytes: 16_384n,
  // The clpr-smart-contracts default. ClprService gives each callback its full budget
  // (see clpr-smart-contracts): a bundle needs about budget * 64/63 + 7,500 gas left at each
  // callback after proof verification, so the budget must leave room for the proof under
  // the relay's gas cap.
  maxGasPerMessage: 1_000_000n,
  maxQueueDepth: 1_024n,
  maxSyncBytes: 1_000_000n,
  // SC-189's ClprTypes.Throttles appends two endpoint-limit fields (slots 5/6); required by the
  // 7-field initialize() ABI struct. 0 = no limit.
  maxLocalEndpoints: 0n,
  maxPeerEndpoints: 0n,
};

type Throttles = typeof BESU_THROTTLES;

// The ledger configuration init pushes to Hiero (update-ledger-configuration).
export const HIERO_LEDGER_CONFIG_FILE = path.join(SHARED_FIXTURES_DIR, "hiero-ledger-config.json");
const hieroLedgerConfig = JSON.parse(fs.readFileSync(HIERO_LEDGER_CONFIG_FILE, "utf8"));

/**
 * Hiero's CAIP-2 chain ID. hiero-consensus-node derives it at genesis (immutable after) from the EVM chain id
 * Solo's node properties set: eip155:<contracts.chainId>.
 */
function hieroChainId(): string {
  const file = path.join(SHARED_FIXTURES_DIR, "solo-application.properties");
  const evmChainId = /^contracts\.chainId=(\d+)\s*$/m.exec(fs.readFileSync(file, "utf8"))?.[1];
  if (!evmChainId) throw new Error(`contracts.chainId is not set in ${file}`);
  return `eip155:${evmChainId}`;
}

// Hiero's configuration, as Hiero's getLedgerConfiguration reports it and the connections stage
// advertises it to Besu. update-ledger-configuration keeps the genesis chain id, whatever the file says.
export const HIERO_CAIP_CHAIN_ID = hieroChainId();
export const HIERO_SERVICE_ADDRESS = ethers.hexlify(ethers.decodeBase64(hieroLedgerConfig.serviceAddress));
export const HIERO_THROTTLES = Object.fromEntries(
  Object.keys(BESU_THROTTLES).map((k) => [k, BigInt(hieroLedgerConfig.throttles[k] ?? 0)]),
) as Throttles;

// Hiero's HAPI gRPC port, where the node serves CLPR sync, and the Service that proxies it in the cluster.
export const HIERO_HAPI_PORT = Number(process.env.HIERO_HAPI_PORT ?? 50211);
export const HIERO_HAPI_SERVICE = "haproxy-node1-svc";

/** Throttles in the proto JSON shape the config-proof builders take. */
export function throttlesJson(t: Throttles): ClprThrottlesJson {
  return {
    max_messages_per_bundle: Number(t.maxMessagesPerBundle),
    max_message_payload_bytes: Number(t.maxMessagePayloadBytes),
    max_gas_per_message: Number(t.maxGasPerMessage),
    max_queue_depth: Number(t.maxQueueDepth),
    max_sync_bytes: Number(t.maxSyncBytes),
  };
}

// besu1's economic configuration (initialize).
export const BESU_ECONOMIC_CONFIG = {
  // Non-zero keeps connectors paying for inbound execution; ClprService treats 0 as free execution.
  messageExecutionCost: ethers.parseEther("0.001"),
  endpointMarginPercent: 10n,
  minLockedStake: 0n, // keep at 0 so the connections stage's small CONNECTOR_STAKE works
  minEndpointBond: 0n,
  basePenalty: ethers.parseEther("0.01"),
  penaltyMultiplier: 2n,
  slashBanThreshold: 5n,
  connectorQueueQuotaPct: 50n,
  connectorInboundGasStipend: 200_000n,
  maxChannels: 0n,
  maxConnectors: 0n,
  connectorPaymentGasLimit: 200_000n,
};

// Stake locked into the Besu connector (msg.value of createConnector).
export const CONNECTOR_STAKE = ethers.parseEther("0.01");
