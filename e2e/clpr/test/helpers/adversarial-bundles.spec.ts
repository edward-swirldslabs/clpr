import { describe, expect, it } from "vitest";
import { flipLowBit, malformedProofs, proofLength, REPLAY_ERRORS, spreadOffsets, structuralErrors, verificationErrors } from "./adversarial-bundles.js";

describe("verificationErrors", () => {
  it("lists the QBFT verifier's errors for a QBFT proof checked on a Solidity endpoint", () => {
    const errors = verificationErrors("besu2", "besu1");
    expect(errors).toContain("RlpCursorOutOfBounds");
    expect(errors).toContain("ClprRunningHashMismatch");
    expect(errors).not.toContain("ClprBundleStartsAtOrBeforeAcked");
    for (const replay of REPLAY_ERRORS) expect(errors).not.toContain(replay);
  });

  it("refuses a verifier it has no list for, rather than judging it by another's", () => {
    expect(() => verificationErrors("besu1", "hiero1")).toThrow(/hiero@solidity/);
  });

  it("allows replay, size and version errors, but not Panic, for a malformed proof", () => {
    const errors = structuralErrors("besu2", "besu1");
    expect(errors).toEqual(expect.arrayContaining([...verificationErrors("besu2", "besu1"), ...REPLAY_ERRORS, "TooManyMessages"]));
    expect(errors).not.toContain("Panic");
  });
});

describe("proof variants", () => {
  const proof = "0x00112233445566778899aabbccddeeff";

  it("flips the low bit of one byte and leaves the rest", () => {
    expect(flipLowBit(proof, 2)).toBe("0x00112333445566778899aabbccddeeff");
    expect(proof).toBe("0x00112233445566778899aabbccddeeff");
  });

  it("spreads three offsets over a quarter, half and three quarters of the length", () => {
    expect(spreadOffsets(proofLength(proof))).toEqual([4, 8, 12]);
  });

  it("truncates three ways and pads once", () => {
    expect(malformedProofs(proof)).toEqual([
      { label: "one byte", proof: "0x00" },
      { label: "half", proof: "0x0011223344556677" },
      { label: "len-1", proof: "0x00112233445566778899aabbccddee" },
      { label: "trailing garbage", proof: "0x00112233445566778899aabbccddeeffdeadbeef" },
    ]);
  });
});
