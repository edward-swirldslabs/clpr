/**
 * bls-points.ts
 *
 * Conversions between the beacon API's compressed BLS12-381 points (ZCash encoding: 48-byte G1 keys,
 * 96-byte G2 signatures) and the EIP-2537 uncompressed encoding EthMainnetVerifier takes on the wire
 * (128-byte G1, 256-byte G2: each 48-byte field element left-padded to 64 bytes).
 */

import { bls12_381 } from "@noble/curves/bls12-381";

const G1_COMPRESSED_LENGTH = 48;
const G2_COMPRESSED_LENGTH = 96;

const FP_LENGTH = 48;
const FP_PADDED_LENGTH = 64;

export const G1 = bls12_381.G1.ProjectivePoint;
const G2 = bls12_381.G2.ProjectivePoint;
export type G1Point = InstanceType<typeof G1>;
type G2Point = InstanceType<typeof G2>;

function fpToPadded(x: bigint): Buffer {
  const out = Buffer.alloc(FP_PADDED_LENGTH);
  Buffer.from(x.toString(16).padStart(FP_LENGTH * 2, "0"), "hex").copy(out, FP_PADDED_LENGTH - FP_LENGTH);
  return out;
}

export function g1ToEip2537(p: G1Point): Buffer {
  const a = p.toAffine();
  return Buffer.concat([fpToPadded(a.x), fpToPadded(a.y)]);
}

function g2ToEip2537(p: G2Point): Buffer {
  const a = p.toAffine();
  return Buffer.concat([fpToPadded(a.x.c0), fpToPadded(a.x.c1), fpToPadded(a.y.c0), fpToPadded(a.y.c1)]);
}

/** Decompress a 48-byte G1 key. Throws if the bytes are not a valid point in the G1 subgroup. */
function g1FromCompressed(compressed: Buffer): G1Point {
  if (compressed.length !== G1_COMPRESSED_LENGTH) {
    throw new Error(`G1 compressed point must be ${G1_COMPRESSED_LENGTH} bytes, got ${compressed.length}`);
  }
  return G1.fromHex(compressed);
}

/** Decompress a 96-byte G2 signature. Throws if the bytes are not a valid point in the G2 subgroup. */
function g2FromCompressed(compressed: Buffer): G2Point {
  if (compressed.length !== G2_COMPRESSED_LENGTH) {
    throw new Error(`G2 compressed point must be ${G2_COMPRESSED_LENGTH} bytes, got ${compressed.length}`);
  }
  return G2.fromHex(compressed);
}

export function g1CompressedToEip2537(compressed: Buffer): Buffer {
  return g1ToEip2537(g1FromCompressed(compressed));
}

export function g2CompressedToEip2537(compressed: Buffer): Buffer {
  return g2ToEip2537(g2FromCompressed(compressed));
}

export function g1ToCompressed(p: G1Point): Buffer {
  return Buffer.from(p.toRawBytes(true));
}
