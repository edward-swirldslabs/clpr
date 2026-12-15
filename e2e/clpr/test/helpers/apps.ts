/**
 * What the application suites (clpr/test/apps) share beyond app-harness.ts: the types of the contracts
 * they deploy, the payloads their applications send, and the calls a case makes as an account other
 * than its track's: the CLPR service delivering a message, or an account that owns nothing. Each reaches
 * its network through an endpoint's `evm` facet, which the test file takes with `b.facet`.
 */

import { ethers } from "ethers";
import { fixtureAbi } from "./app-harness.js";
import type { ClprEvmFacet } from "./clpr-evm.js";

/** A contract a facet deployed or attached, connected to the track's signer. */
export type Contract = ethers.Contract;
/** An event a contract emitted, decoded. */
export type EventLog = ethers.EventLog;

/** An allowance its holder never exhausts. */
export const UNLIMITED: bigint = ethers.MaxUint256;

/** The zero address: what a cleared address record reads as. */
export const ZERO_ADDRESS: string = ethers.ZeroAddress;

/** `amount` whole tokens of an 18-decimal token, in base units. */
export function tokens(amount: number): bigint {
  return ethers.parseUnits(String(amount), 18);
}

/** The payload the token and NFT bridges send: `abi.encode(token, amount or token id, recipient)`. */
export function transferPayload(token: string, amount: bigint, recipient: string): string {
  return ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256", "address"], [token, amount, recipient]);
}

/** The payload OracleRelay sends: `abi.encode(price, source timestamp)`. */
export function pricePayload(price: bigint, timestamp: bigint): string {
  return ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint64"], [price, timestamp]);
}

/** A 32-byte id no channel or connector has: for an application that names one but never sends, or a receiver that doesn't check it. */
export function unusedChannelId(): string {
  return ethers.hexlify(ethers.randomBytes(32));
}

/** The call data of `method(...args)` on a fixture contract (clpr/test/fixtures/contracts). */
export function fixtureCallData(file: string, contract: string, method: string, args: readonly unknown[] = []): string {
  return new ethers.Interface(fixtureAbi(file, contract)).encodeFunctionData(method, args);
}

/** eth_call `contract.method(...args)` from `from`, which needs no key and no balance. Nothing changes. */
export function callFrom(facet: ClprEvmFacet, from: string, contract: Contract, method: string, args: readonly unknown[]): Promise<unknown> {
  const reader = contract.connect(facet.client.provider) as Contract;
  return reader.getFunction(method).staticCall(...args, { from });
}

/**
 * eth_call `contract.method(...args)` as the endpoint's ClprService: exactly the call the service makes
 * when it delivers a message, with nothing changed. The Solidity ClprService only: Hiero's CLPR service
 * is a system contract, and an eth_call there doesn't reliably return the revert data a case decodes.
 */
export function callAsService(facet: ClprEvmFacet, contract: Contract, method: string, args: readonly unknown[]): Promise<unknown> {
  if (facet.service !== "solidity") {
    throw new Error(`[clpr] ${facet.network}: a call made as the CLPR service needs the Solidity ClprService`);
  }
  return callFrom(facet, facet.serviceAddress, contract, method, args);
}

/** `setup`, run the first time the result is asked for; every later call gets the same result, or the same failure. */
export function once<T>(setup: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => (result ??= setup());
}
