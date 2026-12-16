import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import {
  ethRotationsInBundle,
  followingEthAnchor,
  periodsBetween,
  rotationsPerBundleUnder,
  syncCommitteeHandle,
  type AnchorCommittee,
} from "./sync-committee-signers.js";

const committee = (fill: number): AnchorCommittee => ({
  aggregate: ethers.hexlify(new Uint8Array(128).fill(fill)),
  pubkeysRoot: ethers.hexlify(new Uint8Array(32).fill(fill + 1)),
});
const id = (period: number) => ethers.toBeHex(period, 8);
/** A Solidity anchor at `period`: gvr, fork version, channel id, code hash, period, current, next (EthMainnetCodec). */
const solidityAnchor = (period: number, current: AnchorCommittee, next: AnchorCommittee) =>
  ethers.concat([
    ethers.hexlify(new Uint8Array(32).fill(0xa1)),
    "0x90000075",
    ethers.hexlify(new Uint8Array(32).fill(0xc1)),
    ethers.hexlify(new Uint8Array(32).fill(0xd1)),
    id(period),
    current.aggregate,
    current.pubkeysRoot,
    next.aggregate,
    next.pubkeysRoot,
  ]);

describe("followingEthAnchor", () => {
  it("moves the window one period on: the old next becomes current, the chain-pinning fields carry over", () => {
    const prior = solidityAnchor(4, committee(4), committee(5));
    expect(followingEthAnchor(prior, 5n, committee(5), committee(6))).toBe(solidityAnchor(5, committee(5), committee(6)));
  });

  it("is undefined for an anchor that is not the Solidity verifier's 428 bytes", () => {
    expect(followingEthAnchor(ethers.encodeRlp(["0x01", "0x02"]), 5n, committee(5), committee(6))).toBeUndefined();
  });
});

describe("ethRotationsInBundle", () => {
  const rotation = ["0x01", "0x02"];
  it("counts the rotations of a bundle with a delivery, and of a rotation-only catch-up", () => {
    expect(ethRotationsInBundle(ethers.encodeRlp([[], ["0xdd"]]))).toBe(0);
    expect(ethRotationsInBundle(ethers.encodeRlp([[rotation, rotation], ["0xdd"]]))).toBe(2);
    expect(ethRotationsInBundle(ethers.encodeRlp([[rotation]]))).toBe(1);
  });

  it("throws on proof bytes whose first item is not a list", () => {
    expect(() => ethRotationsInBundle(ethers.encodeRlp(["0x01", []]))).toThrow("not an Ethereum bundle");
  });
});

describe("periodsBetween", () => {
  it("counts one rotation per period, none when the anchor did not move forward", () => {
    expect([periodsBetween(4n, 4n), periodsBetween(4n, 5n), periodsBetween(4n, 7n), periodsBetween(7n, 4n)]).toEqual([0, 1, 3, 0]);
  });
});

describe("rotationsPerBundleUnder", () => {
  it("reads the relay's beacon.maxRotationsPerBundle, and falls back to its default of 30", () => {
    expect(rotationsPerBundleUnder("beacon:\n  url: http://eth1:5052\n  maxRotationsPerBundle: 2\n")).toBe(2);
    expect(rotationsPerBundleUnder("beacon:\n  url: http://eth1:5052\n")).toBe(30);
  });
});

describe("syncCommitteeHandle", () => {
  /** A beacon chain whose finalized period advances one period per read after the first `holdReads`. */
  function chain(finalized: number, holdReads = 0) {
    let reads = 0;
    return {
      finalizedPeriod: async () => BigInt(finalized + Math.max(0, reads++ - holdReads)),
      committee: async (period: bigint) => committee(Number(period)),
    };
  }
  const handle = (source: ReturnType<typeof chain>, timeoutMs = 1_000) =>
    syncCommitteeHandle("eth1", source, { timeoutMs, rotationsPerBundle: 30, pollMs: 1 });

  it("rotate(n) resolves at the n-th period past the one a destination reaches now, one behind finality", async () => {
    expect(await handle(chain(10)).rotate()).toEqual({ position: 10n });
    expect(await handle(chain(10, 2)).rotate(2)).toEqual({ position: 11n });
  });

  it("diverge(n) resolves with each of the next n periods", async () => {
    expect(await handle(chain(10)).diverge(3)).toEqual([{ position: 10n }, { position: 11n }, { position: 12n }]);
  });

  it("fails when finality stalls past the rotation's budget", async () => {
    await expect(handle(chain(10, Number.MAX_SAFE_INTEGER), 20).rotate()).rejects.toThrow("eth1 to finalize past sync-committee period 10");
  });

  it("reads a period from an anchor id, and builds the anchor a destination stores for it", async () => {
    const h = handle(chain(10));
    expect(h.positionOf(id(9))).toBe(9n);
    const prior = solidityAnchor(8, committee(8), committee(9));
    expect(await h.anchor(prior, id(9))).toBe(solidityAnchor(9, committee(9), committee(10)));
  });

  it("counts every period between two anchors as a change, and offers no leave-and-return", () => {
    const h = handle(chain(10));
    expect(h.changesBetween(7n, 9n)).toBe(2);
    expect(h.leaveAndReturn).toBeUndefined();
  });
});
