/**
 * The generated runtime state store — the single home for everything the setup
 * pipeline PRODUCES (deployed contract addresses, connection/connector ids,
 * relay signing keys, …). It replaces the old write-back `.env` bus: the user's
 * `.env` is now read-only config, and generated values live here, in a separate
 * gitignored JSON file resolved by shared/lib/paths.ts.
 *
 * Sections:
 *   - `networks`    — per-network deployment facts. Persists across scenario runs
 *                     so a topology set up once can host many scenarios.
 *   - `scenarios`   — per-scenario wiring, keyed by scenario id, each holding its
 *                     named connections. A connection's identity is
 *                     (scenarioId, connectionName) at RUNTIME — never a hardcoded
 *                     env variable name.
 *   - `provisioned` — the scenario instances setup has provisioned since the store
 *                     was created (catalog/topologies.ts), each with its networks,
 *                     connections and components: what the test runtime binds
 *                     cases to when no plan is given (shared/lib/catalog/runtime.ts).
 *
 * Read from TypeScript via this module; read from shell via `jq` on the same
 * file. All writes are read-modify-merge so concurrent setup steps compose.
 */

import * as fs from "fs";
import * as path from "path";
import type { ConnectionSpec, ExtraComponent, Product } from "./scenarios/types.js";

const STATE_LOCK_TIMEOUT_MS = 30_000;
const STATE_LOCK_RETRY_MS = 50;

export interface NetworkState {
  /** ClprService address deployed on this network. */
  clprServiceAddress?: string;
  /** CAIP-2 chain id used as the CLPR identity for this network. */
  caipChainId?: string;
  /** Resolved JSON-RPC URL the harness reached this network at. */
  rpcUrl?: string;
  [key: string]: unknown;
}

export interface ConnectionState {
  /** Logical name within the scenario (e.g. "main", "lifecycle", "parallel"). */
  name: string;
  connectionId?: string;
  connectorId?: string;
  relaySigningKey?: string;
  /** Per-endpoint application/contract addresses, keyed by network id. */
  apps?: Record<string, string>;
  [key: string]: unknown;
}

export interface ScenarioState {
  connections: ConnectionState[];
  [key: string]: unknown;
}

/** One scenario instance as setup provisioned it. */
export interface ProvisionedScenario {
  product: Product;
  networks: string[];
  connections: ConnectionSpec[];
  /** The components installed on its networks, each on those that support it. */
  extraComponents: ExtraComponent[];
}

export interface ProvisionedState {
  /** Scenario instance id → what setup provisioned for it. */
  scenarios: Record<string, ProvisionedScenario>;
}

export interface GeneratedState {
  networks: Record<string, NetworkState>;
  scenarios: Record<string, ScenarioState>;
  /** Absent until a setup run records what it provisions. */
  provisioned?: ProvisionedState;
  /**
   * Flat generated key/value bucket. The bridge that keeps the user's `.env`
   * read-only: setup scripts persist generated values here (via recordGenerated →
   * mergeValues) instead of writing `.env`, and the readers see them through
   * the process.env bridge (loadGeneratedIntoEnv / source-generated in shell).
   * The structured `networks`/`scenarios` sections above are the target model
   * for scenario-driven reads; flat keys migrate into them incrementally.
   */
  values: Record<string, string>;
}

function empty(): GeneratedState {
  return { networks: {}, scenarios: {}, values: {} };
}

function sleepMs(ms: number): void {
  const timer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(timer, 0, 0, ms);
}

function acquireStateLock(file: string): string {
  // Use a lock-directory token (`mkdir file.lock`) because mkdir is an atomic,
  // portable primitive in both shell and Node; this keeps one shared lock
  // protocol across all state writers.
  const lockDir = `${file}.lock`;
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      return lockDir;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      if (Date.now() >= deadline) {
        throw new Error(`timed out acquiring state lock for ${file}`);
      }
      sleepMs(STATE_LOCK_RETRY_MS);
    }
  }
}

function releaseStateLock(lockDir: string): void {
  try {
    fs.rmdirSync(lockDir);
  } catch {
    /* best effort */
  }
}

function withStateLock<T>(file: string, fn: () => T): T {
  const lockDir = acquireStateLock(file);
  try {
    return fn();
  } finally {
    releaseStateLock(lockDir);
  }
}

function writeGeneratedUnlocked(file: string, state: GeneratedState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** Read the whole store (empty skeleton if the file does not exist yet). */
export function readGenerated(file: string): GeneratedState {
  if (!fs.existsSync(file)) return empty();
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<GeneratedState>;
  return {
    networks: parsed.networks ?? {},
    scenarios: parsed.scenarios ?? {},
    ...(parsed.provisioned ? { provisioned: parsed.provisioned } : {}),
    values: parsed.values ?? {},
  };
}

/** Record scenarios as provisioned, replacing an earlier record of the same scenario. */
export function mergeProvisioned(file: string, scenarios: Record<string, ProvisionedScenario>): GeneratedState {
  return withStateLock(file, () => {
    const state = readGenerated(file);
    state.provisioned = { scenarios: { ...(state.provisioned?.scenarios ?? {}), ...scenarios } };
    writeGeneratedUnlocked(file, state);
    return state;
  });
}

/** What setup has recorded as provisioned, or undefined when it has recorded nothing. */
export function getProvisioned(file: string): ProvisionedState | undefined {
  return readGenerated(file).provisioned;
}

/** Merge flat generated key/values into the store. */
export function mergeValues(file: string, records: Record<string, string>): GeneratedState {
  return withStateLock(file, () => {
    const state = readGenerated(file);
    state.values = { ...state.values, ...records };
    writeGeneratedUnlocked(file, state);
    return state;
  });
}

/** All flat generated values (for bridging into process.env). */
export function getValues(file: string): Record<string, string> {
  return readGenerated(file).values;
}

/** Overwrite the whole store (pretty-printed, newline-terminated). */
export function writeGenerated(file: string, state: GeneratedState): void {
  withStateLock(file, () => writeGeneratedUnlocked(file, state));
}

/** Merge a patch into one network's facts. */
export function mergeNetwork(file: string, id: string, patch: NetworkState): GeneratedState {
  return withStateLock(file, () => {
    const state = readGenerated(file);
    state.networks[id] = { ...state.networks[id], ...patch };
    writeGeneratedUnlocked(file, state);
    return state;
  });
}

/** Get one network's facts (or undefined). */
export function getNetwork(file: string, id: string): NetworkState | undefined {
  return readGenerated(file).networks[id];
}

/**
 * Upsert a named connection under a scenario (matched by `name`), merging into
 * any existing entry.
 */
export function upsertConnection(file: string, scenarioId: string, conn: ConnectionState): GeneratedState {
  return withStateLock(file, () => {
    const state = readGenerated(file);
    const scenario = state.scenarios[scenarioId] ?? { connections: [] };
    const idx = scenario.connections.findIndex((c) => c.name === conn.name);
    if (idx >= 0) scenario.connections[idx] = { ...scenario.connections[idx], ...conn };
    else scenario.connections.push(conn);
    state.scenarios[scenarioId] = scenario;
    writeGeneratedUnlocked(file, state);
    return state;
  });
}

/** Get one scenario's wiring (or undefined). */
export function getScenario(file: string, scenarioId: string): ScenarioState | undefined {
  return readGenerated(file).scenarios[scenarioId];
}

/** Get a named connection within a scenario (or undefined). */
export function getConnection(file: string, scenarioId: string, name: string): ConnectionState | undefined {
  return getScenario(file, scenarioId)?.connections.find((c) => c.name === name);
}

/** Remove a scenario's wiring (used when re-provisioning it). */
export function clearScenario(file: string, scenarioId: string): void {
  const state = readGenerated(file);
  delete state.scenarios[scenarioId];
  writeGenerated(file, state);
}
