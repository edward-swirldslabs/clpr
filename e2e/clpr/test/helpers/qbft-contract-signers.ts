/**
 * The `rotatable/qbft-contract` mechanism behind the chain-agnostic rotation handle (signer-rotation.ts):
 * a QBFT network whose validators come from a validator contract's `address[]`
 * (shared/lib/qbft-validator-contract.ts), and what a destination verifying it in contract mode stores for it.
 *
 * - `qbftContractSigners` builds the handle: one change is one setValidators from the contract's admin,
 *   stepping the set through the same cycle as `rotatable/qbft-vote` (qbft-signers.ts). Beside the rotation
 *   handle, it reads the set and the contract's storage root at a block and makes the writes only a validator
 *   contract allows, for the `clpr/qbft-contract-mode` cases.
 * - `followingContractAnchor` is the anchor a Solidity destination stores for a set at a block, and
 *   `followingNativeContractAnchor` the one Hiero's verifier stores; `decodeContractBundle` reads a
 *   bundle's validator source, and `changesIn` the set changes it proves.
 *
 * Besu seals block N with the set in block N−1's state, so a change lands at the block whose state first
 * holds the new set: the setValidators block, which the old set seals. That is the block a hop carries and
 * the position a rotation reports. Encodings: QbftContractModeVerifier.sol:34-49, 277-296 in
 * clpr-smart-contracts; BesuQbftVerifier.TrustAnchor in hiero-consensus-node;
 * bundles from clpr-evm-endpoint's QbftContractModeBundleConstructor.
 */

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { ethers } from "ethers";
import { getNetworkDef } from "#catalog/networks.js";
import { PROJECT_DIR } from "#shared/paths.js";
import { VALIDATOR_CONTRACT_ABI, VALIDATOR_CONTRACT_ADDRESS, VALIDATORS_SLOT } from "#shared/qbft-validator-contract.js";
import { validatorArraySlots } from "#clpr/qbft-config-proof.js";
import { pollUntil, rotationWaitMs } from "./app-harness.js";
import { applyVote, divergeVotes, podValidators, rotationStep, sameSet, setCommitment, sortedSet, type Vote } from "./qbft-signers.js";
import type { RotatableSigners, Rotation } from "./signer-rotation.js";

const abi = ethers.AbiCoder.defaultAbiCoder();
/** QbftValidatorMode.Contract, the first word of a contract-mode anchor, which is eight words long. */
const CONTRACT_MODE = 1;
const CONTRACT_ANCHOR_BYTES = 256;
const CONTRACT_ANCHOR_TYPES = ["uint8", "bytes32", "bytes32", "address", "bytes32", "uint64", "bytes32", "bytes32"];
const NATIVE_CONTRACT_ANCHOR_ITEMS = 9;
/** The relay's hop cap in contract mode, its default (clpr-evm-endpoint QbftContractModeBundleConstructor.java:104). */
const DEFAULT_MAX_HOPS_PER_BUNDLE = 5;
/** A block header's number is item 8 of its RLP list (QbftVerifierBase.BLOCK_HEADER_NUMBER_INDEX). */
const HEADER_NUMBER_INDEX = 8;

// ─── Pure ─────────────────────────────────────────────────────────────────────

/** A contract-mode trust anchor, decoded. */
export interface ContractAnchor {
  setCommitment: string;
  codeHash: string;
  validatorContract: string;
  arraySlot: string;
  block: bigint;
  validatorCodeHash: string;
  validatorStorageRoot: string;
}

export function encodeContractAnchor(a: ContractAnchor): string {
  return abi.encode(CONTRACT_ANCHOR_TYPES, [
    CONTRACT_MODE, a.setCommitment, a.codeHash, a.validatorContract, a.arraySlot, a.block, a.validatorCodeHash, a.validatorStorageRoot,
  ]);
}

/** A trust anchor's fields when it is a contract-mode anchor (256 bytes, mode 1); undefined otherwise. */
export function decodeContractAnchor(anchor: string): ContractAnchor | undefined {
  if (ethers.dataLength(anchor) !== CONTRACT_ANCHOR_BYTES) return undefined;
  const [mode, setCommitment, codeHash, validatorContract, arraySlot, block, validatorCodeHash, validatorStorageRoot] =
    abi.decode(CONTRACT_ANCHOR_TYPES, anchor);
  if (Number(mode) !== CONTRACT_MODE) return undefined;
  return { setCommitment, codeHash, validatorContract, arraySlot, block, validatorCodeHash, validatorStorageRoot };
}

/**
 * The anchor a contract-mode destination holding `prior` stores once it proves the source at `block`, where
 * the source's state holds `signers` and the validator contract's storage root `storageRoot`: everything
 * else carries over. Undefined when `prior` is not a contract-mode anchor.
 */
export function followingContractAnchor(prior: string, signers: readonly string[], block: bigint, storageRoot: string): string | undefined {
  const held = decodeContractAnchor(prior);
  return held && encodeContractAnchor({ ...held, setCommitment: setCommitment(signers), block, validatorStorageRoot: storageRoot });
}

/** What a contract-mode anchor of either form holds of the source: its set's commitment, its block and the validator contract's storage root there. */
export interface ContractAnchorState {
  setCommitment: string;
  block: bigint;
  validatorStorageRoot: string;
}

/**
 * The state a contract-mode anchor holds: the Solidity verifier's 256-byte ABI form, or the 9-item RLP form Hiero's
 * verifier stores, [0x01, RLP(set), service, codeHash, id, validatorContract, arraySlot,
 * validatorCodeHash, validatorStorageRoot]. Undefined for any other anchor.
 */
export function contractAnchorState(anchor: string): ContractAnchorState | undefined {
  const solidity = decodeContractAnchor(anchor);
  if (solidity) return { setCommitment: solidity.setCommitment, block: solidity.block, validatorStorageRoot: solidity.validatorStorageRoot };
  let items: unknown;
  try {
    items = ethers.decodeRlp(anchor);
  } catch {
    return undefined;
  }
  if (!Array.isArray(items) || items.length !== NATIVE_CONTRACT_ANCHOR_ITEMS || items[0] !== "0x01" || items.some((i) => typeof i !== "string")) return undefined;
  const [, set, , , id, , , , storageRoot] = items as string[];
  return { setCommitment: setCommitment(ethers.decodeRlp(set) as string[]), block: BigInt(id), validatorStorageRoot: storageRoot };
}

/**
 * The anchor Hiero's verifier holding `prior` stores once it proves the source at `block`: a native
 * contract-mode anchor is RLP([mode = 1, set, service, codeHash, id, validatorContract, arraySlot,
 * validatorCodeHash, storageRoot]), the set an RLP list of its sorted addresses held as one byte string and the id
 * the block as 8 big-endian bytes. A new set, id and storage root; the rest carries over. Undefined when `prior`
 * is not one.
 */
export function followingNativeContractAnchor(prior: string, signers: readonly string[], block: bigint, storageRoot: string): string | undefined {
  let items: unknown;
  try {
    items = ethers.decodeRlp(prior);
  } catch {
    return undefined;
  }
  if (!Array.isArray(items) || items.length !== NATIVE_CONTRACT_ANCHOR_ITEMS || items[0] !== "0x01" || items.some((i) => typeof i !== "string")) return undefined;
  const next = [...(items as string[])];
  next[1] = ethers.encodeRlp(sortedSet(signers));
  next[4] = ethers.toBeHex(block, 8);
  next[8] = storageRoot;
  return ethers.encodeRlp(next);
}

/** A storage value as a proof's leaf holds it: the last node is RLP([path, RLP(value)]). */
function leafValue(nodes: readonly string[]): bigint {
  const leaf = ethers.decodeRlp(nodes[nodes.length - 1]) as string[];
  const value = ethers.decodeRlp(leaf[1]) as string;
  return value === "0x" ? 0n : BigInt(value);
}

/**
 * The set a wrapped contract proof proves, RLP([validatorContract, accountProof, arraySlot, [[slot, nodes], …]]);
 * undefined for an account-only proof (no storage entries), which proves the set unchanged.
 */
export function setOfContractProof(wrapped: string): string[] | undefined {
  const [, , arraySlot, storage] = ethers.decodeRlp(wrapped) as [string, string[], string, [string, string[]][]];
  if (storage.length === 0) return undefined;
  const values = new Map(storage.map(([slot, nodes]) => [BigInt(slot), leafValue(nodes)]));
  const slot = BigInt(arraySlot);
  const length = Number(values.get(slot) ?? 0n);
  return sortedSet(validatorArraySlots(slot, length).slice(1).map((s) => ethers.toBeHex(values.get(BigInt(s)) ?? 0n, 20)));
}

/** A block header's number, from its RLP list. */
function headerNumber(header: readonly string[]): bigint {
  const number = header[HEADER_NUMBER_INDEX];
  if (number === undefined) throw new Error(`not a block header: ${header.length} fields`);
  return number === "0x" ? 0n : BigInt(number);
}

/** A contract-mode bundle's validator source, decoded: what the relay sent the verifier to walk. */
export interface ContractBundle {
  /** The block the bundle is proven at: its current header's number. */
  block: bigint;
  /** The members the relay sent for the anchor's commitment. */
  trusted: string[];
  /** Each hop: a change block and the set its state proves. */
  hops: { block: bigint; set: string[] }[];
  /** The set the current block's state proves; undefined for an account-only proof (the storage is unchanged). */
  current?: string[];
}

/**
 * A contract-mode bundle proof, RLP([header, [trustedSet, hops, currentContractProof], …]), each hop
 * RLP([changeHeader, contractProof]) (qbft-contract-mode.md §4 in clpr-smart-contracts).
 */
export function decodeContractBundle(proofBytes: string): ContractBundle {
  const [header, source] = ethers.decodeRlp(proofBytes) as [string[], [string[], [string[], string][], string]];
  const [trusted, hops, current] = source;
  return {
    block: headerNumber(header),
    trusted: sortedSet(trusted),
    hops: hops.map(([hopHeader, proof]) => ({ block: headerNumber(hopHeader), set: setOfContractProof(proof)! })),
    current: setOfContractProof(current),
  };
}

/**
 * The set changes a bundle proves, each at the block that carries it: every hop, then the current block when its
 * state holds a set other than the last hop's (or, with no hops, the trusted one).
 */
export function changesIn(bundle: ContractBundle): { block: bigint; set: string[] }[] {
  const last = bundle.hops.at(-1)?.set ?? bundle.trusted;
  const atCurrent = bundle.current && !sameSet(bundle.current, last) ? [{ block: bundle.block, set: bundle.current }] : [];
  return [...bundle.hops, ...atCurrent];
}

/** The set changes a contract-mode bundle's proof bytes prove (changesIn). */
export function contractRotationsInBundle(proofBytes: string): number {
  return changesIn(decodeContractBundle(proofBytes)).length;
}

/** The fewest members of an `n`-member set whose seals make a quorum: ceil(2n/3), as Besu and ClprQbftQuorum count. */
export function quorumOf(n: number): number {
  return Math.ceil((2 * n) / 3);
}

/**
 * A set to write over `current` in one change that keeps fewer than a quorum of it, from `validators` (in pod
 * order): the first validator and every one `current` lacks, or the first two when that is one validator. No
 * block after the change is then sealed by a quorum of the old set, so only the change block itself can prove it.
 */
export function quorumReplacement(validators: readonly string[], current: readonly string[]): string[] {
  const held = sortedSet(current);
  const missing = validators.filter((v) => !held.includes(v.toLowerCase()));
  let next = sortedSet([validators[0], ...missing]);
  if (next.length < 2) next = sortedSet(validators.slice(0, 2));
  const kept = next.filter((v) => held.includes(v)).length;
  if (kept >= quorumOf(held.length)) {
    throw new Error(`no set from ${validators.join(",")} keeps fewer than a quorum of ${held.join(",")}`);
  }
  return next;
}

/**
 * The member an undone change moves from `current`, and which way: a validator it lacks joins and leaves again;
 * with none missing, its last member in pod order leaves and returns. Either way the set in between keeps a quorum
 * of `current` live.
 */
export function undoneChange(validators: readonly string[], current: readonly string[]): { member: string; joins: boolean } {
  const held = sortedSet(current);
  const missing = validators.find((v) => !held.includes(v.toLowerCase()));
  if (missing) return { member: missing, joins: true };
  const last = [...validators].reverse().find((v) => v !== validators[0] && held.includes(v.toLowerCase()));
  if (!last) throw new Error(`${held.join(",")} has no member that can leave and return`);
  return { member: last, joins: false };
}

// ─── Live: the `rotatable/qbft-contract` mechanism ────────────────────────────

/**
 * The contract-mode handle: the rotation handle every `signers: rotatable/*` network gives, plus what only a
 * validator contract allows, for the `clpr/qbft-contract-mode` cases.
 */
export interface QbftContractSigners extends RotatableSigners {
  /** The set the contract holds in `block`'s state (default: the head's), sorted as the verifiers hold it. */
  signersAt(block?: number | bigint): Promise<string[]>;
  /** The contract's storage root in `block`'s state (default: the head's). */
  storageRootAt(block?: number | bigint): Promise<string>;
  /** One write that keeps fewer than a quorum of the set (quorumReplacement); resolves at its change block. */
  replaceQuorum(): Promise<Rotation>;
  /** A write beside the set (bumpRevision): the storage root moves, the set doesn't. Resolves at its block. */
  writeBesideSet(): Promise<Rotation>;
  leaveAndReturn(): Promise<Rotation[]>;
}

/** `signers` as the contract-mode handle; throws for a network whose handle is another mechanism's, or has none. */
export function asContractSigners(network: string, signers: RotatableSigners | undefined): QbftContractSigners {
  if (!signers || !("replaceQuorum" in signers)) throw new Error(`${network} has no contract-mode rotation handle (signers: rotatable/qbft-contract)`);
  return signers as QbftContractSigners;
}

/**
 * The rotation handle of a `signers: rotatable/qbft-contract` network. One change is one setValidators from the
 * validator contract's admin (validator0, generate-besu-genesis.ts) that applies the next step of `rotationStep`'s
 * cycle; each write resolves once the chain is past its block, so what it wrote is sealing.
 */
export function qbftContractSigners(network: string, provider: ethers.JsonRpcProvider): QbftContractSigners {
  const { releaseName, validators: count } = getNetworkDef(network).create.args as { releaseName: string; validators: number };
  const validators = podValidators(releaseName, count);
  const adminKey = readFileSync(path.join(PROJECT_DIR, "shared", "fixtures", "genesis", releaseName, "keys", "validator0.key"), "utf8").trim();
  const contract = new ethers.Contract(VALIDATOR_CONTRACT_ADDRESS, VALIDATOR_CONTRACT_ABI, new ethers.Wallet(adminKey, provider));
  const timeoutMs = rotationWaitMs(network);
  const cap = getNetworkDef(network).relayHopCap ?? DEFAULT_MAX_HOPS_PER_BUNDLE;
  const tag = (block?: number | bigint) => (block === undefined ? "latest" : ethers.toQuantity(block));
  /** The change blocks of the set changes this handle made, for changesBetween. */
  const made: bigint[] = [];

  /** The array as the contract stores it, in its own order. */
  async function arrayAt(block?: number | bigint): Promise<string[]> {
    return [...(await contract.getValidators({ blockTag: tag(block) }))] as string[];
  }

  async function signersAt(block?: number | bigint): Promise<string[]> {
    return sortedSet(await arrayAt(block));
  }

  async function storageRootAt(block?: number | bigint): Promise<string> {
    const proof = await provider.send("eth_getProof", [VALIDATOR_CONTRACT_ADDRESS, [], tag(block)]);
    return proof.storageHash as string;
  }

  /** Send `tx` from the admin and wait until the chain seals past its block. */
  async function sealed(label: string, tx: Promise<ethers.ContractTransactionResponse>): Promise<Rotation> {
    const receipt = await (await tx).wait();
    if (!receipt || receipt.status !== 1) throw new Error(`[qbft-contract-signers] ${network}: ${label} failed`);
    const block = receipt.blockNumber;
    await pollUntil(`${network} to seal past block ${block}`, () => provider.getBlockNumber(), (head) => head > block, timeoutMs);
    return { position: BigInt(block) };
  }

  async function write(target: readonly string[]): Promise<Rotation> {
    const change = await sealed(`setValidators(${target.join(",")})`, contract.setValidators(target));
    made.push(change.position);
    return change;
  }

  const step = async (choose: (current: string[]) => Vote = (current) => rotationStep(validators, current)) => {
    const current = await signersAt();
    return write(applyVote(current, choose(current)));
  };

  return {
    timeoutMs,
    // A bundle cut at the cap is proven at the next change block, so it proves one change past its hops
    // (QbftContractModeBundleConstructor.planHops, clpr-evm-endpoint).
    rotationsPerBundle: cap + 1,
    rotationsPerBundleUnder: (relayConfig) => Number(/maxHopsPerBundle: (\d+)/.exec(relayConfig)?.[1] ?? DEFAULT_MAX_HOPS_PER_BUNDLE) + 1,
    async rotate(n = 1) {
      let last: Rotation | undefined;
      for (let i = 0; i < n; i++) last = await step();
      if (!last) throw new Error(`[qbft-contract-signers] rotate(${n}): nothing to rotate`);
      return last;
    },
    async diverge(n) {
      const changes: Rotation[] = [];
      for (const vote of divergeVotes(validators, await signersAt(), n)) changes.push(await step(() => vote));
      return changes;
    },
    // An anchor id is the source block it was proven at, as 8 big-endian bytes (QbftContractModeVerifier.sol:248).
    positionOf: (anchorId) => BigInt(anchorId),
    async anchor(prior, anchorId) {
      const block = BigInt(anchorId);
      const [signers, storageRoot] = [await signersAt(block), await storageRootAt(block)];
      return followingContractAnchor(prior, signers, block, storageRoot) ?? followingNativeContractAnchor(prior, signers, block, storageRoot);
    },
    rotationsIn: contractRotationsInBundle,
    changesBetween: (from, to) => made.filter((p) => p > from && p <= to).length,
    async restore() {
      // Contract mode takes any change in one write.
      if (!sameSet(await signersAt(), validators)) await write(validators);
    },
    signersAt,
    storageRootAt,
    async replaceQuorum() {
      return write(quorumReplacement(validators, await signersAt()));
    },
    async writeBesideSet() {
      return sealed("bumpRevision()", contract.bumpRevision());
    },
    // The array goes back exactly as it was stored, so the contract's storage, and its storage root, return to
    // what they were: an undo, not a rewrite of the same set in another order.
    async leaveAndReturn() {
      const [array, root] = [await arrayAt(), await storageRootAt()];
      const { member, joins } = undoneChange(validators, array);
      const away = joins ? [...array, member] : array.filter((v) => v.toLowerCase() !== member.toLowerCase());
      const changes = [await write(away), await write(array)];
      const after = await storageRootAt(changes[1].position);
      if (after !== root) throw new Error(`[qbft-contract-signers] ${network}: writing ${array.join(",")} back left the storage root at ${after}, not ${root}`);
      return changes;
    },
  };
}
