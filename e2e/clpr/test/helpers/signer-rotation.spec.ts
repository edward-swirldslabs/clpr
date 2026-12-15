import { describe, expect, it } from "vitest";
import { anchorMoves } from "./signer-rotation.js";

const id = (block: number) => `0x${block.toString(16).padStart(16, "0")}`;
const write = (block: number, anchorBlock: number, receivedMessageId: number) => ({ block, trustAnchorId: id(anchorBlock), receivedMessageId });
/** A source whose handle made changes at blocks 110, 120 and 130. */
const source = {
  positionOf: (anchorId: string) => BigInt(anchorId),
  changesBetween: (from: bigint, to: bigint) => [110n, 120n, 130n].filter((p) => p > from && p <= to).length,
};

describe("anchorMoves", () => {
  it("takes each write that moves the anchor as a bundle, with the changes between the two anchors", () => {
    const writes = [write(5, 100, 3), write(9, 100, 4), write(12, 120, 4), write(15, 131, 5)];
    expect(anchorMoves(writes, 6, source)).toEqual([
      { block: 12, messageCount: 0n, rotations: 2 },
      { block: 15, messageCount: 1n, rotations: 1 },
    ]);
  });

  it("leaves out writes before fromBlock, and the first write, which has no anchor before it to compare", () => {
    const writes = [write(5, 100, 3), write(12, 120, 4)];
    expect(anchorMoves(writes, 13, source)).toEqual([]);
    expect(anchorMoves(writes.slice(1), 0, source)).toEqual([]);
  });

  it("counts no rotation for an anchor that moves with no change between (a new storage root, or a later block)", () => {
    expect(anchorMoves([write(5, 131, 3), write(9, 140, 3)], 0, source)).toEqual([{ block: 9, messageCount: 0n, rotations: 0 }]);
  });
});
