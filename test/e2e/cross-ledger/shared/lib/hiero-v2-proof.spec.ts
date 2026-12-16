import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { SHARED_FIXTURES_DIR } from "#shared/paths.js";
import { COMPACT_SIGNATURE_LEN, compactSignatureStateProof, frameHieroProofForV2, frameHieroProofHexForV2, hieroProofSigningKey } from "./hiero-v2-proof.js";

const fixture = (name: string): Uint8Array =>
  Uint8Array.from(Buffer.from(fs.readFileSync(path.join(SHARED_FIXTURES_DIR, "hiero-v2-proof", name), "utf8").trim(), "hex"));

// A bundle proof a Hiero node emitted (13,712-byte signature), and the bytes the v2 HieroVerifier
// accepted through its envelope, length and hinTS checks.
const NATIVE = fixture("hub-native-proof.hex");
const FRAMED = fixture("hub-verifier-format-proof.hex");

describe("hieroProofSigningKey", () => {
  it("extracts the 1,096-byte key from the recorded signed envelope", () => {
    const key = hieroProofSigningKey(FRAMED);
    expect(key).toHaveLength(1096);
    expect(Buffer.from(NATIVE).includes(Buffer.from(key))).toBe(true);
  });
  it("refuses a native proof or an unsigned envelope as a bootstrap key source", () => {
    expect(() => hieroProofSigningKey(NATIVE)).toThrow("V1 envelope");
    expect(() => hieroProofSigningKey(Uint8Array.from([8, 1, 18, 0]))).toThrow("compact block signature");
  });
});

describe("frameHieroProofForV2", () => {
  it("turns the node's native proof into the bytes the v2 verifier accepted", () => {
    expect(Buffer.from(frameHieroProofForV2(NATIVE)).equals(Buffer.from(FRAMED))).toBe(true);
  });

  it("leaves a proof that already has the compact signature as it is, apart from the envelope", () => {
    const compact = compactSignatureStateProof(NATIVE);
    expect(Buffer.from(compactSignatureStateProof(compact)).equals(Buffer.from(compact))).toBe(true);
    expect(frameHieroProofForV2(compact).length).toBe(FRAMED.length);
  });

  it("starts with the version-1 envelope and shrinks by the WRAPS proof", () => {
    expect(Array.from(FRAMED.subarray(0, 2))).toEqual([0x08, 0x01]);
    expect(NATIVE.length - compactSignatureStateProof(NATIVE).length).toBe(11_368);
    expect(COMPACT_SIGNATURE_LEN).toBe(2344);
  });
});

describe("frameHieroProofHexForV2", () => {
  it("frames a hex string the way frameHieroProofForV2 frames the bytes", () => {
    const hex = "0x" + Buffer.from(NATIVE).toString("hex");
    expect(frameHieroProofHexForV2(hex)).toBe("0x" + Buffer.from(FRAMED).toString("hex"));
  });
});
