import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import {
  anchorId,
  applyVote,
  decodeHeaderAnchor,
  divergeVotes,
  followingAnchor,
  followingNativeHeaderAnchor,
  impliedAnchor,
  rotationsInBundle,
  rotationStep,
  setCommitment,
  signersOfExtraData,
  sortedSet,
} from "./qbft-signers.js";

const V = ["0x00000000000000000000000000000000000000d4", "0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000c3", "0x00000000000000000000000000000000000000b2"];
const CODE_HASH = ethers.keccak256("0x01");

/** A QBFT extraData listing `validators`: RLP([vanity, validators, vote, round, seals]). */
const extraData = (validators: string[]) => ethers.encodeRlp([ethers.zeroPadValue("0x", 32), validators, [], "0x", []]);
/** A header with only the fields the counter reads: extraData at index 12. */
const header = (validators: string[]) => [...Array.from({ length: 12 }, () => "0x"), extraData(validators), "0x"];
const bundle = (current: string[], trusted: string[], hops: string[][]) =>
  ethers.encodeRlp([header(current), [trusted, hops.map(header)], "0x", "0x", "0x"]);

describe("validator sets", () => {
  it("sorts by address value, lowercased, without duplicates", () => {
    expect(sortedSet([V[0], V[1], V[1].toUpperCase().replace("0X", "0x")])).toEqual([V[1], V[0]]);
  });

  it("reads the set a header's extraData lists", () => {
    expect(signersOfExtraData(extraData(V))).toEqual([V[1], V[3], V[2], V[0]]);
  });

  it("commits to the sorted set, whatever order it is listed in", () => {
    const sorted = sortedSet(V);
    expect(setCommitment(V)).toBe(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address[]"], [sorted])));
    expect(setCommitment([...V].reverse())).toBe(setCommitment(V));
  });
});

describe("header-mode trust anchor", () => {
  it("encodes mode 0, the set commitment, the code hash and the block in four words, and decodes back", () => {
    const anchor = impliedAnchor(V, CODE_HASH, 42n);
    expect(ethers.dataLength(anchor)).toBe(128);
    expect(decodeHeaderAnchor(anchor)).toEqual({ setCommitment: setCommitment(V), codeHash: CODE_HASH, block: 42n });
  });

  it("is undefined for any other anchor: the epoch-mode RLP, an empty one, or another mode", () => {
    expect(decodeHeaderAnchor("0x")).toBeUndefined();
    expect(decodeHeaderAnchor(ethers.encodeRlp([V[0], V[1], CODE_HASH]))).toBeUndefined();
    const otherMode = ethers.AbiCoder.defaultAbiCoder().encode(["uint8", "bytes32", "bytes32", "uint64"], [1, setCommitment(V), CODE_HASH, 42n]);
    expect(decodeHeaderAnchor(otherMode)).toBeUndefined();
  });

  it("ids the anchor by its block as 8 big-endian bytes", () => {
    expect(anchorId(258n)).toBe("0x0000000000000102");
  });

  it("follows a header-mode anchor to a new set and block, keeping its code hash, and nothing else", () => {
    const prior = impliedAnchor(V, CODE_HASH, 42n);
    expect(followingAnchor(prior, V.slice(0, 3), 50n)).toBe(impliedAnchor(V.slice(0, 3), CODE_HASH, 50n));
    expect(followingAnchor(ethers.encodeRlp([V[0], V[1], CODE_HASH]), V, 50n)).toBeUndefined();
  });
});

describe("native header-mode anchors (Hiero)", () => {
  const SERVICE = "0x00000000000000000000000000000000000000e5";
  // BesuQbftVerifier.TrustAnchor.encode: five RLP byte strings, mode 0 first and the set one holding RLP([sorted addresses]).
  const native = (set: string[], block: bigint) =>
    ethers.encodeRlp(["0x00", ethers.encodeRlp(sortedSet(set)), SERVICE, CODE_HASH, ethers.toBeHex(block, 8)]);

  it("follows one to a new set and id, keeping the service and code hash", () => {
    expect(followingNativeHeaderAnchor(native(V, 42n), V.slice(0, 3), 50n)).toBe(native(V.slice(0, 3), 50n));
  });

  it("is undefined for any other anchor: Solidity's, a native contract-mode one, or an empty one", () => {
    expect(followingNativeHeaderAnchor(impliedAnchor(V, CODE_HASH, 42n), V, 50n)).toBeUndefined();
    const contractMode = ethers.encodeRlp(["0x01", ethers.encodeRlp(sortedSet(V)), SERVICE, CODE_HASH, ethers.toBeHex(42n, 8)]);
    expect(followingNativeHeaderAnchor(contractMode, V, 50n)).toBeUndefined();
    expect(followingNativeHeaderAnchor("0x", V, 50n)).toBeUndefined();
  });
});

describe("rotations a bundle proves", () => {
  const three = V.slice(0, 3);
  it("none when the current header lists the trusted set, or the trusted list is empty", () => {
    expect(rotationsInBundle(bundle(V, [], []))).toBe(0);
    expect(rotationsInBundle(bundle(V, V, []))).toBe(0);
  });

  it("one when the current header carries the change and there are no hops", () => {
    expect(rotationsInBundle(bundle(three, V, []))).toBe(1);
  });

  it("one per hop, plus one when the current header changes the last hop's set", () => {
    const two = V.slice(0, 2);
    expect(rotationsInBundle(bundle(two, V, [three]))).toBe(2);
    expect(rotationsInBundle(bundle(three, V, [three]))).toBe(1);
  });
});

describe("rotation cycle", () => {
  it("removes the last two validators one at a time, then adds them back, one change per step", () => {
    let set = sortedSet(V);
    const steps = [];
    for (let i = 0; i < 4; i++) {
      const vote = rotationStep(V, set);
      steps.push(vote);
      set = applyVote(set, vote);
    }
    expect(steps).toEqual([
      { validator: V[3], add: false },
      { validator: V[2], add: false },
      { validator: V[3], add: true },
      { validator: V[2], add: true },
    ]);
    expect(set).toEqual(sortedSet(V));
  });

  it("adds a validator back from a set off the cycle, and refuses fewer than three validators", () => {
    expect(rotationStep(V, sortedSet([V[0], V[2]]))).toEqual({ validator: V[1], add: true });
    expect(() => rotationStep(V.slice(0, 2), V.slice(0, 2))).toThrow(/at least 3/);
  });
});

// invariant: inv-qbft-catch-up-chunks-by-hop-cap (k counts changes no later one undoes)
describe("diverging changes", () => {
  const distance = (a: string[], b: string[]) => a.filter((m) => !b.includes(m)).length + b.filter((m) => !a.includes(m)).length;

  it("change three different members from any set on the cycle, so the set ends three away and never empties", () => {
    let start = sortedSet(V);
    for (let i = 0; i < 4; i++, start = applyVote(start, rotationStep(V, start))) {
      const votes = divergeVotes(V, start, 3);
      expect(new Set(votes.map((v) => v.validator)).size).toBe(3);
      let set = start;
      for (const vote of votes) {
        set = applyVote(set, vote);
        expect(set.length).toBeGreaterThan(0);
      }
      expect(distance(start, set), `from ${start.join(",")}`).toBe(3);
    }
  });

  it("add missing validators first, then remove from the end of pod order, keeping the first", () => {
    expect(divergeVotes(V, sortedSet(V.slice(0, 3)), 3)).toEqual([
      { validator: V[3], add: true },
      { validator: V[2], add: false },
      { validator: V[1], add: false },
    ]);
    expect(() => divergeVotes(V, sortedSet(V), 4)).toThrow(/no 4 distinct changes/);
  });
});
