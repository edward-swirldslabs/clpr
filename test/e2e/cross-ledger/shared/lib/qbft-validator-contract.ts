/**
 * The validator contract of a contract-mode QBFT network (shared/fixtures/qbft-validator-contract): where
 * genesis puts it, and its storage. Besu reads the set through getValidators(); the CLPR verifiers prove it
 * from the array's storage, so the layout here is what the anchor's array slot names.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { ethers } from "ethers";
import { PROJECT_DIR } from "#shared/paths.js";

/** Where genesis allocates the contract (qbft.validatorcontractaddress). */
export const VALIDATOR_CONTRACT_ADDRESS = "0x0000000000000000000000000000000000007777";
/** The `address[] validators` slot: its length here, its members from keccak256(slot). */
export const VALIDATORS_SLOT = 0n;
/** The admin's slot, the one account setValidators and bumpRevision accept. */
export const ADMIN_SLOT = 1n;
/** The array a verifier proves the set from: the contract and the slot of its `address[]`. */
export const VALIDATOR_ARRAY = { contract: VALIDATOR_CONTRACT_ADDRESS, slot: VALIDATORS_SLOT } as const;

export const VALIDATOR_CONTRACT_ABI = [
  "function getValidators() view returns (address[])",
  "function setValidators(address[] next)",
  // A counter beside the set, at slot 2: moves the contract's storage root and leaves the set as it is.
  "function bumpRevision()",
];

const word = (v: bigint): string => ethers.toBeHex(v, 32).slice(2);

/** The genesis `storage` of the contract holding `validators` and `admin`: slot → value, 32-byte hex without 0x. */
export function validatorContractStorage(validators: readonly string[], admin: string): Record<string, string> {
  const base = BigInt(ethers.keccak256(ethers.toBeHex(VALIDATORS_SLOT, 32)));
  const storage: Record<string, string> = {
    [word(VALIDATORS_SLOT)]: word(BigInt(validators.length)),
    [word(ADMIN_SLOT)]: word(BigInt(ethers.getAddress(admin))),
  };
  validators.forEach((v, i) => (storage[word(base + BigInt(i))] = word(BigInt(ethers.getAddress(v)))));
  return storage;
}

/** The contract's runtime code, built with forge from shared/fixtures/qbft-validator-contract. */
export function validatorContractCode(): string {
  const root = path.join(PROJECT_DIR, "shared", "fixtures", "qbft-validator-contract");
  const build = spawnSync("forge", ["build", "--root", root], { encoding: "utf8" });
  if (build.status !== 0) throw new Error(`forge build of ${root} failed: ${build.stderr || build.stdout}`);
  const artifact = JSON.parse(readFileSync(path.join(root, "out", "QbftValidatorSet.sol", "QbftValidatorSet.json"), "utf8"));
  return artifact.deployedBytecode.object as string;
}
