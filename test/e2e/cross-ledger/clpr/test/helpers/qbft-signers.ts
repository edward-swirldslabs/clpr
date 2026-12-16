/**
 * The `rotatable/qbft-vote` mechanism behind the chain-agnostic rotation handle (signer-rotation.ts):
 * a QBFT network whose validators list the set in every header, and what a destination verifying it in
 * header mode stores for it.
 *
 * - `qbftVoteSigners` builds the handle: it votes the set one step through `rotationStep`'s cycle, or away
 *   from where it stands with `divergeVotes`.
 * - `followingAnchor` is the anchor a Solidity header-mode destination stores for a set at a block,
 *   `followingNativeHeaderAnchor` the one Hiero's verifier stores, and `rotationsInBundle` counts
 *   the set changes one bundle proves (its hops, plus the current header's change).
 *
 * Encodings: QbftHeaderModeVerifier.sol:196-213 and QbftValidators.sol:22-24 in clpr-smart-contracts;
 * BesuQbftVerifier.TrustAnchor in hiero-consensus-node.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { ethers } from "ethers";
import { getNetworkDef } from "#catalog/networks.js";
import { PROJECT_DIR } from "#shared/paths.js";
import { pollUntil, rotationWaitMs } from "./app-harness.js";
import type { RotatableSigners, Rotation } from "./signer-rotation.js";

const abi = ethers.AbiCoder.defaultAbiCoder();
const NAMESPACE = process.env.NAMESPACE ?? "default";
/** The Besu chart's JSON-RPC port on each pod (shared/charts/besu/values.yaml). */
const POD_RPC_PORT = 8545;
/** A header's extraData is its 13th field; QBFT's extraData is RLP([vanity, validators, vote, round, seals]). */
const HEADER_EXTRA_DATA_INDEX = 12;
const EXTRA_VALIDATORS_INDEX = 1;
/** QbftValidatorMode.Header, the first word of a header-mode anchor, which is four words long. */
const HEADER_MODE = 0;
const HEADER_ANCHOR_BYTES = 128;
const NATIVE_HEADER_ANCHOR_ITEMS = 5;
/** The relay's hop cap in header mode, the production default (clpr-evm-endpoint QbftBundleConstructor.java:79@5d2d2a8). */
const DEFAULT_MAX_HOPS_PER_BUNDLE = 25;

// ─── Pure ─────────────────────────────────────────────────────────────────────

/** A validator set as the verifiers hold it: lowercase addresses, ascending by value, no duplicates. */
export function sortedSet(addresses: readonly string[]): string[] {
  const unique = [...new Set(addresses.map((a) => ethers.getAddress(a).toLowerCase()))];
  return unique.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
}

/** The validator set a QBFT header's extraData lists. */
export function signersOfExtraData(extraData: string): string[] {
  const extra = ethers.decodeRlp(extraData);
  if (!Array.isArray(extra) || !Array.isArray(extra[EXTRA_VALIDATORS_INDEX])) {
    throw new Error(`not a QBFT extraData: ${extraData.slice(0, 66)}…`);
  }
  return sortedSet(extra[EXTRA_VALIDATORS_INDEX] as string[]);
}

/** keccak256(abi.encode(address[] sorted)): QbftValidators.commit. */
export function setCommitment(signers: readonly string[]): string {
  return ethers.keccak256(abi.encode(["address[]"], [sortedSet(signers)]));
}

/** A header-mode trust anchor, decoded. */
export interface HeaderAnchor {
  setCommitment: string;
  codeHash: string;
  block: bigint;
}

/** The anchor a header-mode verifier stores for `signers` at `block`: abi.encode(uint8 0, commitment, codeHash, uint64 block). */
export function impliedAnchor(signers: readonly string[], codeHash: string, block: bigint): string {
  return abi.encode(["uint8", "bytes32", "bytes32", "uint64"], [HEADER_MODE, setCommitment(signers), codeHash, block]);
}

/** A trust anchor's fields when it is a header-mode anchor (128 bytes, mode 0); undefined otherwise. */
export function decodeHeaderAnchor(anchor: string): HeaderAnchor | undefined {
  if (ethers.dataLength(anchor) !== HEADER_ANCHOR_BYTES) return undefined;
  const [mode, commitment, codeHash, block] = abi.decode(["uint8", "bytes32", "bytes32", "uint64"], anchor);
  if (Number(mode) !== HEADER_MODE) return undefined;
  return { setCommitment: commitment as string, codeHash: codeHash as string, block: block as bigint };
}

/** A trust anchor id: the anchor block as 8 big-endian bytes (abi.encodePacked(uint64)). */
export function anchorId(block: bigint): string {
  return ethers.zeroPadValue(ethers.toBeHex(block), 8);
}

/**
 * The set changes a header-mode bundle proves: one per hop header, plus one when the current header's
 * set differs from the last hop's (or, with no hops, from the trusted set the bundle opens; an empty
 * trusted list means the current set). Proof: RLP([header, [trustedSet, hops], …]).
 */
export function rotationsInBundle(proofBytes: string): number {
  const [header, source] = ethers.decodeRlp(proofBytes) as [string[], [string[], string[][]]];
  const [trusted, hops] = source;
  const current = signersOfExtraData(header[HEADER_EXTRA_DATA_INDEX]);
  const last = hops.length > 0 ? signersOfExtraData(hops[hops.length - 1][HEADER_EXTRA_DATA_INDEX]) : trusted.length > 0 ? sortedSet(trusted) : current;
  return hops.length + (sameSet(current, last) ? 0 : 1);
}

export function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const [x, y] = [sortedSet(a), sortedSet(b)];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** One vote: add or remove `validator`. */
export interface Vote {
  validator: string;
  add: boolean;
}

/**
 * The next step of the rotation cycle over `validators` (in pod order), from the `current` set:
 * all → −v[n−1] → −v[n−1],v[n−2] → −v[n−2] → all. Each step changes one member, and the set never
 * drops below n−2, so a quorum stays live on every step.
 */
export function rotationStep(validators: readonly string[], current: readonly string[]): Vote {
  const n = validators.length;
  if (n < 3) throw new Error(`a rotation cycle needs at least 3 validators, got ${n}`);
  const [a, b] = [validators[n - 1], validators[n - 2]];
  const without = (...out: string[]) => validators.filter((v) => !out.includes(v));
  if (sameSet(current, validators)) return { validator: a, add: false };
  if (sameSet(current, without(a))) return { validator: b, add: false };
  if (sameSet(current, without(a, b))) return { validator: a, add: true };
  if (sameSet(current, without(b))) return { validator: b, add: true };
  // Off the cycle (after divergeVotes): add a validator back, which leads onto the cycle.
  const missing = validators.find((v) => !current.includes(v));
  if (missing) return { validator: missing, add: true };
  throw new Error(`the set ${current.join(",")} is not on the rotation cycle of ${validators.join(",")}`);
}

/**
 * `n` votes from `current` that each change a different member, so none undoes another and the set ends `n`
 * members away. A header-mode bundle skips a change the head undoes (QbftBundleConstructor.findHops, clpr-evm-endpoint),
 * so only changes like these all need proving. Missing validators join first, then members leave from the
 * end of pod order: the set stays as large as it can, and the first validator never leaves.
 */
export function divergeVotes(validators: readonly string[], current: readonly string[], n: number): Vote[] {
  const joins = validators.filter((v) => !current.includes(v)).map((validator) => ({ validator, add: true }));
  const leaves = validators.slice(1).reverse().filter((v) => current.includes(v)).map((validator) => ({ validator, add: false }));
  const votes = [...joins, ...leaves].slice(0, n);
  if (votes.length < n) throw new Error(`${validators.length} validators allow no ${n} distinct changes from ${current.join(",")}`);
  return votes;
}

/** The set after `vote`. */
export function applyVote(current: readonly string[], vote: Vote): string[] {
  const v = vote.validator.toLowerCase();
  return sortedSet(vote.add ? [...current, v] : current.filter((m) => m.toLowerCase() !== v));
}


/**
 * The anchor a Solidity header-mode destination holding `prior` stores once it proves the source at
 * `block`, where the source lists `signers`: the code hash carries over. Undefined when `prior` is not
 * a header-mode anchor (the destination verifies the source some other way).
 */
export function followingAnchor(prior: string, signers: readonly string[], block: bigint): string | undefined {
  const held = decodeHeaderAnchor(prior);
  return held && impliedAnchor(signers, held.codeHash, block);
}

/**
 * The anchor Hiero's verifier holding `prior` stores once it proves the source at `block`, where the
 * source lists `signers`: a native header-mode anchor is RLP([mode = 0, set, service, codeHash, id]), the set an RLP
 * list of its sorted addresses held as one byte string and the id the block as 8 big-endian bytes. A new set and id;
 * the rest carries over. Undefined when `prior` is not one.
 */
export function followingNativeHeaderAnchor(prior: string, signers: readonly string[], block: bigint): string | undefined {
  let items: unknown;
  try {
    items = ethers.decodeRlp(prior);
  } catch {
    return undefined;
  }
  if (!Array.isArray(items) || items.length !== NATIVE_HEADER_ANCHOR_ITEMS || items[0] !== "0x00" || items.some((i) => typeof i !== "string")) return undefined;
  const [mode, , service, codeHash] = items as string[];
  return ethers.encodeRlp([mode, ethers.encodeRlp(sortedSet(signers)), service, codeHash, ethers.toBeHex(block, 8)]);
}

// ─── Live: the `rotatable/qbft-vote` mechanism ────────────────────────────────

/** The validator addresses of a network's pods, from the keys stage 1 generated (shared/fixtures/genesis/<release>/keys). */
export function podValidators(release: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const key = readFileSync(path.join(PROJECT_DIR, "shared", "fixtures", "genesis", release, "keys", `validator${i}.key`), "utf8").trim();
    return ethers.computeAddress(key).toLowerCase();
  });
}

/** A JSON-RPC call on one pod, through a short-lived `kubectl port-forward`. */
async function podRpc(pod: string, method: string, params: unknown[]): Promise<unknown> {
  const pf = spawn("kubectl", ["port-forward", "-n", NAMESPACE, `pod/${pod}`, `:${POD_RPC_PORT}`], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    const port = await forwardedPort(pf, pod);
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${port}`, undefined, { staticNetwork: true });
    try {
      return await provider.send(method, params);
    } finally {
      provider.destroy();
    }
  } finally {
    pf.kill();
  }
}

/** The local port kubectl reports (`Forwarding from 127.0.0.1:<port> -> 8545`). */
function forwardedPort(pf: ChildProcess, pod: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`[qbft-signers] port-forward to ${pod} printed no port in 15s: ${out}`)), 15_000);
    pf.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const m = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    pf.stderr?.on("data", (chunk: Buffer) => (out += chunk.toString()));
    pf.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`[qbft-signers] port-forward to ${pod} exited (${code}): ${out}`));
    });
  });
}

/**
 * The rotation handle of a `signers: rotatable/qbft-vote` network. One change votes the next step of
 * `rotationStep`'s cycle from every current validator's own pod (`qbft_proposeValidatorVote`), waits for
 * the first block that lists the new set, then discards the votes so no later block changes it again.
 */
export function qbftVoteSigners(network: string, provider: ethers.JsonRpcProvider): RotatableSigners {
  const { releaseName, validators: count } = getNetworkDef(network).create.args as { releaseName: string; validators: number };
  const validators = podValidators(releaseName, count);
  const pods = validators.map((_, i) => `${releaseName}-${i}`);
  const timeoutMs = rotationWaitMs(network);
  const made: bigint[] = [];

  async function signersAt(block?: number | bigint): Promise<string[]> {
    const raw = (await provider.send("eth_getBlockByNumber", [block === undefined ? "latest" : ethers.toQuantity(block), false])) as { extraData: string } | null;
    if (!raw) throw new Error(`[qbft-signers] ${network} has no block ${block}`);
    return signersOfExtraData(raw.extraData);
  }

  async function step(choose: (current: string[]) => Vote = (current) => rotationStep(validators, current)): Promise<Rotation> {
    const from = await provider.getBlockNumber();
    const current = await signersAt(from);
    const vote = choose(current);
    const target = applyVote(current, vote);
    // Every current validator votes, so the vote passes whichever of them proposes next.
    const voters = pods.filter((_, i) => current.includes(validators[i]));
    await Promise.all(voters.map((pod) => podRpc(pod, "qbft_proposeValidatorVote", [vote.validator, vote.add])));
    let next = from + 1;
    const block = await pollUntil(
      `${network} to list ${target.join(",")}`,
      async () => {
        for (const head = await provider.getBlockNumber(); next <= head; next++) {
          if (sameSet(await signersAt(next), target)) return next;
        }
        return undefined;
      },
      (b) => b !== undefined,
      timeoutMs,
    );
    await Promise.all(voters.map((pod) => podRpc(pod, "qbft_discardValidatorVote", [vote.validator])));
    made.push(BigInt(block as number));
    return { position: BigInt(block as number) };
  }

  return {
    timeoutMs,
    // A bundle cut at the cap is proven at the next change block, so it proves one change past its hops
    // (QbftBundleConstructor.planHops, clpr-evm-endpoint).
    rotationsPerBundle: (getNetworkDef(network).relayHopCap ?? DEFAULT_MAX_HOPS_PER_BUNDLE) + 1,
    rotationsPerBundleUnder: (relayConfig) => Number(/maxHopsPerBundle: (\d+)/.exec(relayConfig)?.[1] ?? DEFAULT_MAX_HOPS_PER_BUNDLE) + 1,
    async rotate(n = 1) {
      let last: Rotation | undefined;
      for (let i = 0; i < n; i++) last = await step();
      if (!last) throw new Error(`[qbft-signers] rotate(${n}): nothing to rotate`);
      return last;
    },
    async diverge(n) {
      const votes = divergeVotes(validators, await signersAt(), n);
      const changes: Rotation[] = [];
      for (const vote of votes) changes.push(await step(() => vote));
      return changes;
    },
    // Header and contract mode: an anchor id is the source block it was proven at, as 8 big-endian bytes
    // (QbftHeaderModeVerifier.sol:57,74). The epoch-mode QBFTVerifier's is an epoch, but no anchor it holds
    // is one anchor() follows.
    positionOf: (anchorId) => BigInt(anchorId),
    async anchor(prior, anchorId) {
      const block = BigInt(anchorId);
      const signers = await signersAt(block);
      return followingAnchor(prior, signers, block) ?? followingNativeHeaderAnchor(prior, signers, block);
    },
    rotationsIn: rotationsInBundle,
    changesBetween: (from, to) => made.filter((p) => p > from && p <= to).length,
    async restore() {
      // Each change adds one missing validator back, so the full set is at most validators - 1 changes away.
      while (!sameSet(await signersAt(), validators)) await step((current) => ({ validator: validators.find((v) => !current.includes(v))!, add: true }));
    },
  };
}
