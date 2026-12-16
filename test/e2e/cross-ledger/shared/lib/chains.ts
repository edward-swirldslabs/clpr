import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import type {
  JsonRpcApiProviderOptions,
  JsonRpcError,
  JsonRpcPayload,
  JsonRpcResult,
  Networkish,
} from "ethers";
import { loadDefaultEnv } from "./env-scope.js";
import type { NetworkDef } from "#catalog/networks.js";
import { getNetworkDef, jsonRpcOf, NETWORKS } from "./scenarios/networks.js";
import { longZeroContractId } from "./chains/hiero.js";
import {
  MIRROR_CONTRACT_ID_POLL_ATTEMPTS,
  MIRROR_CONTRACT_ID_POLL_INTERVAL_MS,
  RPC_POLLING_INTERVAL_MS,
} from "./timeouts.js";
import { resolveTxSenderKey } from "./tx-sender.js";
import { NonceSafeWallet } from "./nonce-safe-wallet.js";

// Load the .env for a script run directly. Once per process, so a vitest run's setup file has already
// decided, and an external run (E2E_ENV) never loads an unprefixed variable.
loadDefaultEnv();

interface RetryOptions {
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

const HIERO_RPC_RETRY_OPTIONS: RetryOptions = {
  retries: Number(process.env.HIERO_RPC_RETRIES ?? 4),
  baseDelayMs: Number(process.env.HIERO_RPC_RETRY_BASE_MS ?? 500),
  maxDelayMs: Number(process.env.HIERO_RPC_RETRY_MAX_MS ?? 4_000),
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isJsonRpcError(response: JsonRpcResult | JsonRpcError): response is JsonRpcError {
  return "error" in response;
}

function isTransientMirrorFailure(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "number") return value === 502 || value === 503 || value === 504;
  if (typeof value === "string") {
    return (
      /\b50[234]\b/.test(value) ||
      /timeout/i.test(value) ||
      /upstream failure/i.test(value) ||
      /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/i.test(value)
    );
  }

  if (typeof value === "object") {
    return Object.values(value).some((nested) => isTransientMirrorFailure(nested));
  }

  return false;
}

function hasTransientJsonRpcError(responses: Array<JsonRpcResult | JsonRpcError>): boolean {
  return responses.some((response) => (
    isJsonRpcError(response) &&
    ([-32020, -32005, -32603].includes(response.error.code) || isTransientMirrorFailure(response.error))
  ));
}

function retryDelay(attempt: number, options: RetryOptions): number {
  const exponentialDelay = options.baseDelayMs * (2 ** attempt);
  return Math.min(exponentialDelay, options.maxDelayMs);
}

/** One client-side EVM call, as recorded for the API-surface coverage report. */
export interface ClientCallRecord {
  network: string;
  method: "eth_call" | "eth_estimateGas";
  to?: string;
  selector?: string;
  ok: boolean;
  /** Revert data, when the call reverted with some. */
  revert?: string;
  ms: number;
}

const RECORDED_METHODS = new Set(["eth_call", "eth_estimateGas"]);

/**
 * The coverage record for one request/response pair, or undefined when there is
 * nothing to record: another method, or an error that is not a revert (a
 * transient RPC failure must not read as the contract rejecting the call).
 */
export function clientCallRecord(
  network: string,
  request: JsonRpcPayload,
  response: JsonRpcResult | JsonRpcError | undefined,
  ms: number,
): ClientCallRecord | undefined {
  if (!RECORDED_METHODS.has(request.method) || !response) return undefined;
  const tx = (Array.isArray(request.params) ? request.params[0] : undefined) as { to?: string; data?: string; input?: string } | undefined;
  // A deployment's estimate carries init code, not a call.
  if (!tx?.to) return undefined;
  const data = tx?.data ?? tx?.input;
  const base = {
    network,
    method: request.method as ClientCallRecord["method"],
    to: tx?.to?.toLowerCase(),
    selector: data && data.length >= 10 ? data.slice(0, 10).toLowerCase() : undefined,
    ms,
  };
  if ("result" in response) return { ...base, ok: true };
  const revert = typeof response.error?.data === "string" && /^0x[0-9a-fA-F]*$/.test(response.error.data) ? response.error.data : undefined;
  return revert !== undefined ? { ...base, ok: false, revert } : undefined;
}

/** The catalog network an RPC URL belongs to (by its env override or default), else the URL. */
export function networkForUrl(url: string): string {
  for (const def of Object.values(NETWORKS)) {
    if (def.rpc && (process.env[def.rpc.urlEnv] ?? def.rpc.default) === url) return def.id;
  }
  return url;
}

/**
 * Records eth_call / eth_estimateGas outcomes to $COVERAGE_INPUTS_DIR/client-calls.jsonl
 * for the API-surface coverage report: view functions and pre-flight reverts never
 * reach a block, so this is the only place they show. A no-op when the variable is unset.
 */
class RecordingJsonRpcProvider extends ethers.JsonRpcProvider {
  private readonly coverageNetwork: string;

  constructor(url: string, network?: Networkish, options?: JsonRpcApiProviderOptions) {
    super(url, network, options);
    this.coverageNetwork = networkForUrl(url);
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    const response = await super._send(payload);
    const dir = process.env.COVERAGE_INPUTS_DIR;
    if (dir) {
      const byId = new Map((response as Array<JsonRpcResult | JsonRpcError>).map((r) => [r.id, r]));
      const now = Date.now();
      const lines = (Array.isArray(payload) ? payload : [payload])
        .map((p) => clientCallRecord(this.coverageNetwork, p, byId.get(p.id), now))
        .filter((r): r is ClientCallRecord => r !== undefined)
        .map((r) => `${JSON.stringify(r)}\n`);
      if (lines.length) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.appendFileSync(path.join(dir, "client-calls.jsonl"), lines.join(""));
        } catch {
          // Coverage bookkeeping must never fail a test.
        }
      }
    }
    return response;
  }
}

class RetryingJsonRpcProvider extends RecordingJsonRpcProvider {
  constructor(
    url: string,
    network?: Networkish,
    options?: JsonRpcApiProviderOptions,
    private readonly retryOptions: RetryOptions = HIERO_RPC_RETRY_OPTIONS,
  ) {
    super(url, network, options);
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    let lastResponse: Array<JsonRpcResult | JsonRpcError> | undefined;

    for (let attempt = 0; attempt <= this.retryOptions.retries; attempt++) {
      try {
        const response = await super._send(payload) as Array<JsonRpcResult | JsonRpcError>;
        if (!hasTransientJsonRpcError(response) || attempt === this.retryOptions.retries) {
          return response as JsonRpcResult[];
        }
        lastResponse = response;
      } catch (err) {
        if (!isTransientMirrorFailure(err) || attempt === this.retryOptions.retries) {
          throw err;
        }
      }

      await sleep(retryDelay(attempt, this.retryOptions));
    }

    return (lastResponse ?? []) as JsonRpcResult[];
  }
}

export function getBesuProvider(): ethers.JsonRpcProvider {
  return createJsonRpcProvider(process.env.BESU_RPC_URL ?? "http://localhost:8545");
}

// Second Besu/QBFT network used by the dual-EVM (Besu <-> Besu2) suites.
// Brought up by setup.sh as a separate Helm release and port-forwarded to 8546.
export function getBesu2Provider(): ethers.JsonRpcProvider {
  return createJsonRpcProvider(process.env.BESU2_RPC_URL ?? "http://localhost:8546");
}

export function getHieroProvider(): ethers.JsonRpcProvider {
  return networkProvider(getNetworkDef("hiero1"));
}

/** A provider for a catalog network's JSON-RPC: the retrying one, one request at a time, where the network asks for it. */
export function networkProvider(network: NetworkDef): ethers.JsonRpcProvider {
  const { rpc } = jsonRpcOf(network);
  const rpcUrl = process.env[rpc.urlEnv] ?? rpc.default;
  return network.retrying
    ? new RetryingJsonRpcProvider(rpcUrl, undefined, { batchMaxCount: 1, pollingInterval: RPC_POLLING_INTERVAL_MS })
    : createJsonRpcProvider(rpcUrl);
}

/** A catalog network's deployer/signer key, before any per-track derivation. */
export function networkSignerKey(network: NetworkDef): string {
  const { signerKeyEnv } = jsonRpcOf(network);
  const fallbackKey = network.signerKeyFallbackEnv
    ? process.env[network.signerKeyFallbackEnv]
    : undefined;
  const key = process.env[signerKeyEnv] ?? fallbackKey;
  if (!key) {
    const keyNames = network.signerKeyFallbackEnv
      ? `${signerKeyEnv} / ${network.signerKeyFallbackEnv}`
      : signerKeyEnv;
    throw new Error(`${keyNames} not set`);
  }
  return key;
}

export function getEvmSpokeSigner(networkId: string): ethers.Wallet {
  const network = getNetworkDef(networkId);
  const { rpc } = jsonRpcOf(network);
  const rpcUrl = process.env[rpc.urlEnv] ?? rpc.default;
  return new NonceSafeWallet(resolveTxSenderKey(networkSignerKey(network)), createJsonRpcProvider(rpcUrl));
}


export function getBesuSigner(): ethers.Wallet {
  return getEvmSpokeSigner("besu1");
}

export function getBesu2Signer(): ethers.Wallet {
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key) throw new Error("DEPLOYER_PRIVATE_KEY not set");
  return new NonceSafeWallet(resolveTxSenderKey(key), getBesu2Provider());
}

export function createJsonRpcProvider(url: string): ethers.JsonRpcProvider {
  return new RecordingJsonRpcProvider(url, undefined, { pollingInterval: RPC_POLLING_INTERVAL_MS });
}

export function getHieroSigner(): ethers.Wallet {
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key) throw new Error("DEPLOYER_PRIVATE_KEY not set");
  return new NonceSafeWallet(resolveTxSenderKey(key), getHieroProvider());
}

/** hiero1's Mirror Node REST API, which stage 2 forwards to 5551: its `/api/v1` base, without a trailing slash. */
export function mirrorRestUrl(): string {
  return (process.env.MIRROR_REST_URL ?? "http://127.0.0.1:5551/api/v1").replace(/\/$/, "");
}

// Resolves a Hiero EVM contract address to its native 0.0.x contract id: a long-zero address (a contract created
// over HAPI) names its id itself; any other goes through the mirror node REST API, which lags the JSON-RPC deploy
// path, so poll.
export async function resolveHieroContractId(address: string): Promise<string> {
  const longZero = longZeroContractId(address);
  if (longZero) return longZero;
  const base = mirrorRestUrl();
  const checksumAddress = ethers.getAddress(address);
  const urls = [
    `${base}/contracts/${checksumAddress}`,
    `${base}/contracts/${checksumAddress.toLowerCase()}`,
  ];

  for (let attempt = 1; attempt <= MIRROR_CONTRACT_ID_POLL_ATTEMPTS; attempt++) {
    for (const url of urls) {
      try {
        const response = await fetch(url);
        if (!response.ok) continue;
        const body = (await response.json()) as { contract_id?: string };
        if (body.contract_id) return body.contract_id;
      } catch {
        // mirror REST lags the JSON-RPC deploy path; poll
      }
    }
    if (attempt < MIRROR_CONTRACT_ID_POLL_ATTEMPTS) await sleep(MIRROR_CONTRACT_ID_POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for Mirror Node contract id for ${checksumAddress}`);
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Required environment variable ${name} not set`);
  return value;
}
