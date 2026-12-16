/**
 * build-config-proof.ts
 *
 * Two builders for the two different config-proof formats used in CLPR setup:
 *
 * 1. buildLedgerConfigHex — wraps hiero-consensus-node's build-besu-qbft-trust-anchor.py.
 *    Produces a raw ClprLedgerConfiguration protobuf (Besu-side HieroVerifier
 *    proof). Callers typically wrap the result with wrapLedgerConfigAsControlMessage
 *    before passing it to Besu's completeConnection.
 *
 * 2. buildBesuQbftConfigProofHex — wraps hiero-consensus-node's build-besu-qbft-config-payload.py.
 *    Queries Besu's JSON-RPC (genesis header, current header, eth_getProof) and
 *    produces a ClprQbftLedgerConfigurationPayload that the Hiero built-in Besu QBFT
 *    verifier (system contract 0.0.367) can cryptographically verify.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ethers } from "ethers";
import { hieroDir } from "#shared/paths.js";
import { retryUntilSuccess } from "#shared/retry.js";
import { QBFT_RPC_RETRY_ATTEMPTS, QBFT_RPC_RETRY_DELAY_MS } from "#shared/timeouts.js";

const TOOLS_DIR = path.resolve(hieroDir(), "hedera-node/tools");

const TRUST_ANCHOR_PY = path.join(TOOLS_DIR, "build-besu-qbft-trust-anchor.py");
const CONFIG_PAYLOAD_PY = path.join(TOOLS_DIR, "build-besu-qbft-config-payload.py");

function isRetryableBesuConfigPayloadFailure(message: string): boolean {
  return [
    "eth_getBlockByNumber returned JSON-RPC error",
    "eth_getBlockByNumber(latest) returned null",
    "Connection refused",
    "Remote end closed connection without response",
    "Failed to establish a new connection",
    "Max retries exceeded with url",
  ].some((needle) => message.includes(needle));
}

// ── Shared types ─────────────────────────────────────────────────────────────

export interface ClprThrottlesJson {
  // NB: max_syncs_per_sec / max_bundles_per_sec were removed from the proto
  // (clpr-smart-contracts) and from the Besu ClprService
  // Throttles struct. Do not re-add them — emitting them makes the QBFT
  // config hash mismatch (CLPR_VERIFIER_CONFIG_FAILED).
  max_messages_per_bundle: number;
  max_message_payload_bytes: number;
  max_gas_per_message: number;
  max_queue_depth: number;
  max_sync_bytes: number;
}

export type ClprThrottleFieldLayout = "preserved" | "compact";

/**
 * CLPR implementations currently use one of two protobuf layouts after removing
 * max_syncs_per_sec: preserved keeps fields 3-6, while compact renumbers them
 * to 2-5. Detect the layout instead of tying E2E setup to a sibling-repo commit.
 */
export function detectClprThrottleFieldLayout(source: string): ClprThrottleFieldLayout {
  const payloadField = source.match(/(?:max_message_payload_bytes|THR_MAX_MESSAGE_PAYLOAD_BYTES)\s*=\s*(\d+)/);
  const syncField = source.match(/(?:max_sync_bytes|THR_MAX_SYNC_BYTES)\s*=\s*(\d+)/);
  const fields = `${payloadField?.[1] ?? "?"}/${syncField?.[1] ?? "?"}`;

  if (fields === "3/6") return "preserved";
  if (fields === "2/5") return "compact";
  throw new Error(`unsupported ClprThrottles protobuf field layout (${fields})`);
}

/** Adapt semantic throttle values to the JSON keys understood by the helper's wire layout. */
export function adaptClprThrottlesForWireLayout(
  throttles: ClprThrottlesJson,
  targetLayout: ClprThrottleFieldLayout | undefined,
  helperLayout: ClprThrottleFieldLayout,
): Record<string, number> {
  // Existing CLPR callers do not need cross-version translation: their target
  // is the checked-out Hiero helper itself. Callers pass an explicit
  // target when its consensus-node protobuf layout differs from that helper.
  const resolvedTargetLayout = targetLayout ?? helperLayout;
  if (resolvedTargetLayout === helperLayout) return { ...throttles };

  if (resolvedTargetLayout === "compact" && helperLayout === "preserved") {
    // The preserved helper's legacy JSON keys are wire-tag selectors here.
    return {
      max_messages_per_bundle: throttles.max_messages_per_bundle,
      max_syncs_per_sec: throttles.max_message_payload_bytes,
      max_message_payload_bytes: throttles.max_gas_per_message,
      max_gas_per_message: throttles.max_queue_depth,
      max_queue_depth: throttles.max_sync_bytes,
      max_sync_bytes: 0,
    };
  }

  throw new Error(`cannot encode ${resolvedTargetLayout} ClprThrottles with a ${helperLayout} helper`);
}

function throttlesForHelper(
  throttles: ClprThrottlesJson,
  targetLayout?: ClprThrottleFieldLayout,
): Record<string, number> {
  const helperLayout = detectClprThrottleFieldLayout(fs.readFileSync(TRUST_ANCHOR_PY, "utf8"));
  return adaptClprThrottlesForWireLayout(throttles, targetLayout, helperLayout);
}

export interface ClprSeedEndpointJson {
  ip_address: string;
  port: number;
  tls_certificate: string;
  account_id: string;
}

/**
 * Build a ClprSeedEndpointJson with a non-empty account_id derived from host:port.
 * The account_id is UTF-8 hex-encoded so the contract's `accountId.length == 0`
 * guard passes and the endpoint is stored in the peer roster.
 */
export function seedEndpointJson(host: string, port: number): ClprSeedEndpointJson {
  return {
    ip_address: host,
    port,
    tls_certificate: "",
    account_id: ethers.hexlify(ethers.toUtf8Bytes(`${host}:${port}`)),
  };
}

// ── 1. ClprLedgerConfiguration (Besu-side, HieroVerifier) ────────────────────

export interface LedgerConfigArgs {
  validator: string;       // 0x-prefixed 20-byte hex (QBFT validator address)
  service: string;         // 0x-prefixed 20-byte hex (CLPR service on Besu)
  codeHash: string;        // 0x-prefixed 32-byte hex (keccak256 of contract bytecode)
  chainId: string;         // CAIP-2, e.g. "eip155:31337"
  protocolVersion: number;
  throttles: ClprThrottlesJson;
  seedEndpoints: ClprSeedEndpointJson[];
  throttleFieldLayout?: ClprThrottleFieldLayout;
}

export function buildLedgerConfigHex(args: LedgerConfigArgs): string {
  if (!fs.existsSync(TRUST_ANCHOR_PY)) {
    throw new Error(
      `build-besu-qbft-trust-anchor.py missing at ${TRUST_ANCHOR_PY} — ` +
      `is HIERO_DIR a hiero-consensus-node checkout?`,
    );
  }

  const configJsonPath = path.join(os.tmpdir(), `clpr-e2e-config-${process.pid}.json`);
  fs.writeFileSync(
    configJsonPath,
    JSON.stringify({
      throttles: throttlesForHelper(args.throttles, args.throttleFieldLayout),
      endpoints: args.seedEndpoints ?? [],
    }, null, 2),
  );

  const result = spawnSync(
    "python3",
    [
      TRUST_ANCHOR_PY,
      "--validator", args.validator,
      "--service", args.service,
      "--code-hash", args.codeHash,
      "--chain-id", args.chainId,
      "--protocol-version", String(args.protocolVersion),
      "--config-json", configJsonPath,
    ],
    { encoding: "utf8" },
  );

  if (result.error) {
    throw new Error(`failed to spawn python3: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `build-besu-qbft-trust-anchor.py exited ${result.status}\n` +
      `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }

  const lines = result.stdout.split("\n");
  const cfgIdx = lines.findIndex((l) => l.includes("clpr_ledger_configuration"));
  if (cfgIdx < 0) {
    throw new Error(
      `could not find clpr_ledger_configuration in trust-anchor output:\n${result.stdout}`,
    );
  }
  const after = lines.slice(cfgIdx).join("\n");
  const hexMatches = after.match(/0x[0-9a-fA-F]+/g);
  if (!hexMatches || hexMatches.length === 0) {
    throw new Error(`no hex bytes after clpr_ledger_configuration label:\n${result.stdout}`);
  }
  const proofHex = hexMatches[0];
  return proofHex;
}

// ── 2. ClprQbftLedgerConfigurationPayload (Hiero-side, BesuQbftVerifier) ─────

export interface BesuQbftConfigProofArgs {
  besuRpcUrl: string;      // Besu JSON-RPC URL (e.g. "http://localhost:8545")
  service: string;         // 0x-prefixed 20-byte hex (CLPR service on Besu)
  chainId: string;         // CAIP-2, e.g. "eip155:31337"
  protocolVersion: number;
  throttles: ClprThrottlesJson;
  blockTag?: string;       // block tag for proof (default: "finalized"; falls back to "latest")
  throttleFieldLayout?: ClprThrottleFieldLayout;
}

export function buildBesuQbftConfigProofHex(args: BesuQbftConfigProofArgs): string {
  if (!fs.existsSync(CONFIG_PAYLOAD_PY)) {
    throw new Error(
      `build-besu-qbft-config-payload.py missing at ${CONFIG_PAYLOAD_PY} — ` +
      `is HIERO_DIR a hiero-consensus-node checkout?`,
    );
  }

  const configJsonPath = path.join(os.tmpdir(), `clpr-e2e-qbft-config-${process.pid}.json`);
  fs.writeFileSync(
    configJsonPath,
    JSON.stringify({ throttles: throttlesForHelper(args.throttles, args.throttleFieldLayout) }, null, 2),
  );

  const result = retryUntilSuccess(
    () => {
      const spawnResult = spawnSync(
        "python3",
        [
          CONFIG_PAYLOAD_PY,
          "--rpc-url", args.besuRpcUrl,
          "--service", args.service,
          "--chain-id", args.chainId,
          "--protocol-version", String(args.protocolVersion),
          "--config-json", configJsonPath,
          "--block-tag", args.blockTag ?? "finalized",
        ],
        { encoding: "utf8" },
      );

      if (spawnResult.error) {
        throw new Error(`failed to spawn python3: ${spawnResult.error.message}`);
      }
      if (spawnResult.status !== 0) {
        throw new Error(
          `build-besu-qbft-config-payload.py exited ${spawnResult.status}\n` +
          `stdout:\n${spawnResult.stdout}\nstderr:\n${spawnResult.stderr}`,
        );
      }

      return spawnResult;
    },
    {
      label: "build-besu-qbft-config-payload.py",
      timeoutMs: QBFT_RPC_RETRY_ATTEMPTS * QBFT_RPC_RETRY_DELAY_MS,
      intervalMs: QBFT_RPC_RETRY_DELAY_MS,
      shouldRetry: (err) =>
        err instanceof Error && isRetryableBesuConfigPayloadFailure(err.message),
    },
  );

  const lines = result.stdout.split("\n");
  const cfgIdx = lines.findIndex((l) => l.includes("qbft_ledger_configuration_payload"));
  if (cfgIdx < 0) {
    throw new Error(
      `could not find qbft_ledger_configuration_payload in config-payload output:\n${result.stdout}`,
    );
  }
  const after = lines.slice(cfgIdx).join("\n");
  const hexMatches = after.match(/0x[0-9a-fA-F]+/g);
  if (!hexMatches || hexMatches.length === 0) {
    throw new Error(`no hex bytes after qbft_ledger_configuration_payload label:\n${result.stdout}`);
  }
  return hexMatches[0];
}

// Backward-compat alias (Besu-side callers may import this name).
export const buildConfigProofHex = buildLedgerConfigHex;
export type BuildConfigProofArgs = LedgerConfigArgs;
