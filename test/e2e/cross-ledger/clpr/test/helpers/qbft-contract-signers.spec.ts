import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import { validatorArraySlots } from "#clpr/qbft-config-proof.js";
import {
  changesIn,
  contractAnchorState,
  contractRotationsInBundle,
  decodeContractAnchor,
  decodeContractBundle,
  encodeContractAnchor,
  followingContractAnchor,
  followingNativeContractAnchor,
  quorumOf,
  quorumReplacement,
  setOfContractProof,
  undoneChange,
  type ContractAnchor,
} from "./qbft-contract-signers.js";
import { impliedAnchor, setCommitment, sortedSet } from "./qbft-signers.js";

const V = ["0x00000000000000000000000000000000000000d4", "0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000c3", "0x00000000000000000000000000000000000000b2"];
const CONTRACT = "0x0000000000000000000000000000000000007777";
const SLOT = ethers.toBeHex(0n, 32);

const ANCHOR: ContractAnchor = {
  setCommitment: setCommitment(V),
  codeHash: ethers.keccak256("0x01"),
  validatorContract: CONTRACT,
  arraySlot: SLOT,
  block: 100n,
  validatorCodeHash: ethers.keccak256("0x02"),
  validatorStorageRoot: ethers.keccak256("0x03"),
};

/** A storage proof whose only node is the leaf: RLP([path, RLP(value)]). */
const leaf = (value: bigint) => [ethers.encodeRlp(["0x20", ethers.encodeRlp(value === 0n ? "0x" : ethers.toBeHex(value))])];
/** A wrapped contract proof of `members` (none: account-only), RLP([contract, accountProof, slot, [[key, nodes], …]]). */
const contractProof = (members?: string[]) => {
  const slots = members ? validatorArraySlots(0n, members.length) : [];
  const values = members ? [BigInt(members.length), ...members.map((m) => BigInt(m))] : [];
  return ethers.encodeRlp([CONTRACT, ["0xc0"], SLOT, slots.map((s, i) => [s, leaf(values[i])])]);
};
/** A 15-field header with `number` at item 8, the field the decoding reads; the rest empty. */
const header = (number: bigint) => Array.from({ length: 15 }, (_, i) => (i === 8 ? ethers.toBeHex(number) : "0x"));
/** A bundle proven at block `at`, its hops at blocks 101, 102, … in order. */
const bundle = (trusted: string[], hops: string[][], current?: string[], at = 200n) =>
  ethers.encodeRlp([
    header(at),
    [trusted, hops.map((h, i) => [header(101n + BigInt(i)), contractProof(h)]), contractProof(current)],
    "0x",
    "0x",
    "0x",
  ]);

describe("contract-mode anchors", () => {
  it("round-trips the 256-byte mode-1 encoding", () => {
    const encoded = encodeContractAnchor(ANCHOR);
    expect(ethers.dataLength(encoded)).toBe(256);
    expect(decodeContractAnchor(encoded)).toEqual(ANCHOR);
  });

  it("does not take a header-mode anchor for one", () => {
    expect(decodeContractAnchor(impliedAnchor(V, ANCHOR.codeHash, 100n))).toBeUndefined();
  });

  it("follows a rotation: a new set, block and storage root, the rest carried over", () => {
    const following = followingContractAnchor(encodeContractAnchor(ANCHOR), V.slice(0, 3), 120n, ethers.keccak256("0x04"));
    expect(decodeContractAnchor(following!)).toEqual({
      ...ANCHOR,
      setCommitment: setCommitment(V.slice(0, 3)),
      block: 120n,
      validatorStorageRoot: ethers.keccak256("0x04"),
    });
  });

  it("follows nothing from a header-mode anchor", () => {
    expect(followingContractAnchor(impliedAnchor(V, ANCHOR.codeHash, 100n), V, 120n, ethers.ZeroHash)).toBeUndefined();
  });
});

describe("native contract-mode anchors (Hiero)", () => {
  const SERVICE = "0x00000000000000000000000000000000000000e5";
  // BesuQbftVerifier.TrustAnchor.encode: each item an RLP byte string, the set one holding RLP([sorted addresses]).
  const native = (set: string[], block: bigint, storageRoot: string) =>
    ethers.encodeRlp([
      "0x01",
      ethers.encodeRlp(sortedSet(set)),
      SERVICE,
      ANCHOR.codeHash,
      ethers.toBeHex(block, 8),
      CONTRACT,
      SLOT,
      ANCHOR.validatorCodeHash,
      storageRoot,
    ]);

  it("follows a rotation: a new set, id and storage root, the rest carried over", () => {
    const prior = native(V, 100n, ANCHOR.validatorStorageRoot);
    expect(followingNativeContractAnchor(prior, V.slice(0, 3), 120n, ethers.keccak256("0x04"))).toBe(native(V.slice(0, 3), 120n, ethers.keccak256("0x04")));
  });

  it("lists the set in address order, whatever order the source gives it in", () => {
    const prior = native(V, 100n, ANCHOR.validatorStorageRoot);
    expect(followingNativeContractAnchor(prior, [...V].reverse(), 100n, ANCHOR.validatorStorageRoot)).toBe(prior);
  });

  it("takes neither form for the other", () => {
    expect(followingNativeContractAnchor(encodeContractAnchor(ANCHOR), V, 120n, ethers.ZeroHash)).toBeUndefined();
    expect(followingContractAnchor(native(V, 100n, ANCHOR.validatorStorageRoot), V, 120n, ethers.ZeroHash)).toBeUndefined();
  });

  it("follows nothing from a native header-mode anchor (five items, mode 0)", () => {
    const header = ethers.encodeRlp(["0x00", ethers.encodeRlp(sortedSet(V)), SERVICE, ANCHOR.codeHash, ethers.toBeHex(100n, 8)]);
    expect(followingNativeContractAnchor(header, V, 120n, ethers.ZeroHash)).toBeUndefined();
    expect(contractAnchorState(header)).toBeUndefined();
  });

  it("reads the same state from either form: the set's commitment, the block and the storage root", () => {
    const state = { setCommitment: setCommitment(V.slice(0, 3)), block: 120n, validatorStorageRoot: ethers.keccak256("0x04") };
    expect(contractAnchorState(native([...V.slice(0, 3)].reverse(), 120n, ethers.keccak256("0x04")))).toEqual(state);
    expect(contractAnchorState(encodeContractAnchor({ ...ANCHOR, ...state }))).toEqual(state);
  });

  it("reads no state from a header-mode anchor or bytes that aren't an anchor", () => {
    expect(contractAnchorState(impliedAnchor(V, ANCHOR.codeHash, 100n))).toBeUndefined();
    expect(contractAnchorState("0x1234")).toBeUndefined();
  });
});

describe("contract proofs", () => {
  it("reads the set from the array's length and member slots", () => {
    expect(setOfContractProof(contractProof(V.slice(0, 3)))).toEqual(sortedSet(V.slice(0, 3)));
  });

  it("proves no set when account-only", () => {
    expect(setOfContractProof(contractProof())).toBeUndefined();
  });
});

describe("contractRotationsInBundle", () => {
  it("counts nothing when the current proof is account-only", () => {
    expect(contractRotationsInBundle(bundle(V, []))).toBe(0);
  });

  it("counts a change visible only in the current block's state", () => {
    expect(contractRotationsInBundle(bundle(V, [], V.slice(0, 3)))).toBe(1);
  });

  it("counts nothing when the current set is the trusted one, proven in full", () => {
    expect(contractRotationsInBundle(bundle(V, [], V))).toBe(0);
  });

  it("counts one per hop, plus the current block when it moves past the last hop", () => {
    expect(contractRotationsInBundle(bundle(V, [V.slice(0, 3)], V.slice(0, 3)))).toBe(1);
    expect(contractRotationsInBundle(bundle(V, [V.slice(0, 3)], V.slice(0, 2)))).toBe(2);
    expect(contractRotationsInBundle(bundle(V, [V.slice(0, 3), V.slice(0, 2)]))).toBe(2);
  });
});

describe("decodeContractBundle", () => {
  it("reads the current block, the trusted set, each hop's block and set, and the current set", () => {
    expect(decodeContractBundle(bundle(V, [V.slice(0, 3), V.slice(0, 2)], V.slice(0, 2), 250n))).toEqual({
      block: 250n,
      trusted: sortedSet(V),
      hops: [
        { block: 101n, set: sortedSet(V.slice(0, 3)) },
        { block: 102n, set: sortedSet(V.slice(0, 2)) },
      ],
      current: sortedSet(V.slice(0, 2)),
    });
  });

  it("has no current set for an account-only proof", () => {
    expect(decodeContractBundle(bundle(V, [])).current).toBeUndefined();
  });

  it("refuses a header too short to hold a block number", () => {
    const short = ethers.encodeRlp([["0x"], [V, [], contractProof()], "0x", "0x", "0x"]);
    expect(() => decodeContractBundle(short)).toThrow(/not a block header/);
  });
});

describe("changesIn", () => {
  it("is each hop at its change block, then the current block when its set moves past the last hop", () => {
    expect(changesIn(decodeContractBundle(bundle(V, [V.slice(0, 3)], V.slice(0, 2), 300n)))).toEqual([
      { block: 101n, set: sortedSet(V.slice(0, 3)) },
      { block: 300n, set: sortedSet(V.slice(0, 2)) },
    ]);
  });

  it("is a change at the current block alone when the bundle is proven at the change block", () => {
    expect(changesIn(decodeContractBundle(bundle(V, [], V.slice(0, 2), 140n)))).toEqual([{ block: 140n, set: sortedSet(V.slice(0, 2)) }]);
  });

  it("is nothing when the storage is unchanged, or re-proven with the trusted set", () => {
    expect(changesIn(decodeContractBundle(bundle(V, [])))).toEqual([]);
    expect(changesIn(decodeContractBundle(bundle(V, [], V)))).toEqual([]);
  });
});

describe("quorumOf", () => {
  it("is ceil(2n/3), as Besu and ClprQbftQuorum count it", () => {
    expect([1, 2, 3, 4, 5, 7].map(quorumOf)).toEqual([1, 2, 2, 3, 4, 5]);
  });
});

describe("quorumReplacement", () => {
  /** Every subset of `xs` with at least `min` members. */
  const subsets = (xs: string[], min: number) =>
    Array.from({ length: 2 ** xs.length }, (_, mask) => xs.filter((_, i) => mask & (1 << i))).filter((s) => s.length >= min);

  it("from all four keeps the first two, fewer than the three a quorum of four needs", () => {
    expect(quorumReplacement(V, V)).toEqual(sortedSet(V.slice(0, 2)));
  });

  it("keeps fewer than a quorum of any set of two or more, in at least two members", () => {
    for (const current of subsets(V, 2)) {
      const next = quorumReplacement(V, current);
      expect(next.length, current.join(",")).toBeGreaterThanOrEqual(2);
      expect(next.filter((v) => sortedSet(current).includes(v)).length, current.join(",")).toBeLessThan(quorumOf(current.length));
    }
  });

  it("refuses a one-member set: any successor keeping that member keeps its quorum", () => {
    expect(() => quorumReplacement(V, [V[0]])).toThrow(/fewer than a quorum/);
  });
});

describe("undoneChange", () => {
  it("has a missing validator join first", () => {
    expect(undoneChange(V, V.slice(0, 3))).toEqual({ member: V[3], joins: true });
  });

  it("with none missing, has the last member in pod order leave, never the first", () => {
    expect(undoneChange(V, V)).toEqual({ member: V[3], joins: false });
    expect(undoneChange(V.slice(0, 2), V.slice(0, 2))).toEqual({ member: V[1], joins: false });
  });
});
