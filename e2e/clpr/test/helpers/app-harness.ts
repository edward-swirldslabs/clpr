/**
 * What the CLPR suites share for the application contracts they deploy (clpr/test/fixtures/contracts):
 * the fixture artifacts, the time budgets, reading what a contract emitted or returns, and the
 * encoders CLPR's application calls take. Deploying and sending go through an endpoint's `evm` facet
 * (clpr-evm.ts).
 */

import { ethers } from "ethers";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { NETWORKS } from "#catalog/networks.js";
import { sleep } from "#shared/retry.js";
import { waitForEvent } from "#shared/wait-for-response.js";
import { deliveryLatencyOf } from "#shared/delivery-latency.js";

/** ClprTypes.ReplyStatus */
export const ReplyStatus = {
  SUCCESS: 0n,
  APPLICATION_ERROR: 1n,
} as const;

// Same ceiling the neighbouring suites use for one event; a healthy round trip takes seconds.
export const EVENT_WAIT_TIMEOUT_MS = 60_000;
/**
 * The wait for a delivery whose messages leave from `networks`: the slowest network's deliveryLatencyMs
 * (catalog/networks.ts), or the usual wait for a network that declares none, as an id the catalog doesn't
 * know (a placeholder binding). A round trip names both of its networks. Two slow ends (no pair today)
 * would need the sum.
 */
export function deliveryWaitMs(...networks: string[]): number {
  return Math.max(...networks.map((id) => deliveryLatencyOf(id) ?? EVENT_WAIT_TIMEOUT_MS));
}
/**
 * How long one change of `network`'s signing set may take to land (its rotationLatencyMs), so a rotation
 * case can size its vitest timeout at registration, before the handle exists. Absent, or an id the catalog
 * doesn't know: EVENT_WAIT_TIMEOUT_MS.
 */
export function rotationWaitMs(network: string): number {
  return NETWORKS[network]?.rotationLatencyMs ?? EVENT_WAIT_TIMEOUT_MS;
}
// One on-chain tx confirmation.
export const TX_CONFIRM_OVERHEAD_MS = 10_000;
// Deploying a direction's contracts (a handful of txs, each slower on Hiero).
export const SETUP_TIMEOUT_MS = 300_000;
// A send, the delivery on the peer, and the reply back (plus a state read that may lag on Hiero).
export const ROUND_TRIP_TIMEOUT_MS = 2 * TX_CONFIRM_OVERHEAD_MS + 3 * EVENT_WAIT_TIMEOUT_MS;
/** ROUND_TRIP_TIMEOUT_MS between `networks`, its event waits each as long as `deliveryWaitMs` gives the slowest of them. */
export function roundTripTimeoutMs(...networks: string[]): number {
  return 2 * TX_CONFIRM_OVERHEAD_MS + 3 * deliveryWaitMs(...networks);
}

// ─── Contracts ────────────────────────────────────────────────────────────────

/** A fixture contract's ABI and bytecode, from clpr/test/fixtures/contracts/out. */
export function loadFixtureArtifact(file: string, contract: string = file): { abi: ethers.InterfaceAbi; bytecode: string } {
  const artifactPath = fileURLToPath(
    new URL(`../fixtures/contracts/out/${file}.sol/${contract}.json`, import.meta.url),
  );
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`Fixture artifact not found: ${artifactPath} (run forge build in clpr/test/fixtures/contracts)`);
  }
  const raw = JSON.parse(fs.readFileSync(artifactPath, "utf8")) as {
    abi: ethers.InterfaceAbi;
    bytecode: { object: string };
  };
  return { abi: raw.abi, bytecode: raw.bytecode.object };
}

/** ABI of a fixture contract, e.g. to attach to an address deployed elsewhere. */
export function fixtureAbi(file: string, contract: string = file): ethers.InterfaceAbi {
  return loadFixtureArtifact(file, contract).abi;
}

/**
 * The events named `eventName` in `receipt`, decoded with `contract`'s ABI. Matched by event
 * signature only (not emitter address): Hiero reports log addresses in its own form.
 */
export function logsOf(
  receipt: ethers.TransactionReceipt,
  contract: ethers.Contract,
  eventName: string,
): ethers.LogDescription[] {
  const found: ethers.LogDescription[] = [];
  for (const log of receipt.logs) {
    let parsed: ethers.LogDescription | null = null;
    try {
      parsed = contract.interface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      parsed = null;
    }
    if (parsed?.name === eventName) found.push(parsed);
  }
  return found;
}

// ─── Waiting ──────────────────────────────────────────────────────────────────

export function waitForContractEvent(
  contract: ethers.Contract,
  eventName: string,
  fromBlock: number,
  filter?: (log: ethers.EventLog) => boolean,
  timeoutMs: number = EVENT_WAIT_TIMEOUT_MS,
): Promise<ethers.EventLog> {
  return waitForEvent(contract, eventName, filter, { timeoutMs, fromBlock });
}

/**
 * Poll a read until `done` accepts its value. A throwing read counts as "not yet" (e.g. ownerOf on
 * an NFT that is not minted yet, or Hiero's mirror node lagging a block); the last value or error
 * is in the timeout message.
 */
export async function pollUntil<T>(
  label: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs: number = EVENT_WAIT_TIMEOUT_MS,
  intervalMs = 1_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await read();
      last = value;
      if (done(value)) return value;
    } catch (err) {
      last = err;
    }
    if (Date.now() >= deadline) {
      const shown = last instanceof Error ? last.message.split("\n")[0] : String(last);
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last: ${shown})`);
    }
    await sleep(intervalMs);
  }
}

// ─── Reverts ──────────────────────────────────────────────────────────────────

/**
 * Await a call that must revert and return the decoded custom error. Anything that is not a
 * contract-level revert (transport failure, ...) is rethrown, so a broken environment cannot pass.
 */
export async function revertOf(call: Promise<unknown>): Promise<{ name: string | null; args: ethers.Result | null }> {
  try {
    await call;
  } catch (err) {
    const e = err as { code?: string; revert?: { name: string; args: ethers.Result } | null };
    if (e.code !== "CALL_EXCEPTION") throw err;
    return { name: e.revert?.name ?? null, args: e.revert?.args ?? null };
  }
  throw new Error("expected the call to revert, but it succeeded");
}

// ─── Small encoders ───────────────────────────────────────────────────────────

/** The 20 raw address bytes CLPR expects for targetApplication (not ABI-padded to 32). */
export function addressBytes(address: string): Uint8Array {
  return ethers.getBytes(ethers.getAddress(address));
}

export function randomAddress(): string {
  return ethers.Wallet.createRandom().address;
}

export function utf8Hex(text: string): string {
  return ethers.hexlify(ethers.toUtf8Bytes(text));
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
