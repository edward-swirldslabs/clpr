/**
 * Re-frames a Hiero node's native `StateProof` for the v2 `HieroVerifier` on an EVM chain.
 *
 * The node's block signature is `hintsVk` (1,096 bytes) + `hintsSig` (1,248) + a compressed WRAPS proof
 * (11,368) the EVM cannot verify. The verifier takes the 2,344-byte compact form inside a
 * `ClprHieroProofCodec` envelope (`08 01 12 <len> <state proof>`). The two enclosing length prefixes are
 * rewritten; every other field is copied byte for byte, so the Merkle paths are untouched.
 */
const HINTS_VK_LEN = 1096;
const HINTS_SIG_LEN = 1248;
export const COMPACT_SIGNATURE_LEN = HINTS_VK_LEN + HINTS_SIG_LEN;
export const NATIVE_SIGNATURE_LEN = COMPACT_SIGNATURE_LEN + 11_368;

const STATE_PROOF_SIGNED_BLOCK_PROOF = 2;
const SIGNED_BLOCK_PROOF_SIGNATURE = 1;

interface Field {
  readonly num: number;
  readonly raw: Uint8Array;
  readonly value: Uint8Array | null;
}

function readVarint(b: Uint8Array, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (pos >= b.length) throw new Error("truncated varint");
    const c = b[pos++];
    result += (c & 0x7f) * 2 ** shift;
    shift += 7;
    if ((c & 0x80) === 0) return [result, pos];
  }
}

function writeVarint(n: number): Uint8Array {
  const out: number[] = [];
  let v = n;
  for (;;) {
    const c = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) out.push(c | 0x80);
    else {
      out.push(c);
      return Uint8Array.from(out);
    }
  }
}

function fields(b: Uint8Array): Field[] {
  const out: Field[] = [];
  let pos = 0;
  while (pos < b.length) {
    const start = pos;
    let key: number;
    [key, pos] = readVarint(b, pos);
    const wire = key % 8;
    const num = Math.floor(key / 8);
    if (wire === 2) {
      let len: number;
      [len, pos] = readVarint(b, pos);
      if (pos + len > b.length) throw new Error("truncated length-delimited field");
      out.push({ num, raw: b.subarray(start, pos + len), value: b.subarray(pos, pos + len) });
      pos += len;
    } else if (wire === 0) {
      [, pos] = readVarint(b, pos);
      out.push({ num, raw: b.subarray(start, pos), value: null });
    } else {
      throw new Error(`unsupported wire type ${wire} in a state proof`);
    }
  }
  return out;
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const lengthDelimited = (num: number, value: Uint8Array): Uint8Array =>
  concat([writeVarint(num * 8 + 2), writeVarint(value.length), value]);

/** The state proof with its block signature cut to the compact form. Any other signature length is left for the contract to reject. */
export function compactSignatureStateProof(stateProof: Uint8Array): Uint8Array {
  return concat(
    fields(stateProof).map((field) => {
      if (field.num !== STATE_PROOF_SIGNED_BLOCK_PROOF || !field.value) return field.raw;
      const inner = fields(field.value);
      const sig = inner.find((f) => f.num === SIGNED_BLOCK_PROOF_SIGNATURE)?.value;
      if (!sig || (sig.length !== NATIVE_SIGNATURE_LEN && sig.length !== COMPACT_SIGNATURE_LEN)) return field.raw;
      const compact = lengthDelimited(SIGNED_BLOCK_PROOF_SIGNATURE, sig.subarray(0, COMPACT_SIGNATURE_LEN));
      return lengthDelimited(STATE_PROOF_SIGNED_BLOCK_PROOF, compact);
    }),
  );
}

/** A native Hiero `StateProof`, framed for the v2 `HieroVerifier`: compact signature inside the version-1 envelope. */
export function frameHieroProofForV2(stateProof: Uint8Array): Uint8Array {
  return concat([Uint8Array.from([0x08, 0x01]), lengthDelimited(2, compactSignatureStateProof(stateProof))]);
}

/** `frameHieroProofForV2` for a 0x-prefixed hex string. */
export function frameHieroProofHexForV2(proofHex: string): string {
  const bytes = Uint8Array.from(Buffer.from(proofHex.replace(/^0x/, ""), "hex"));
  return "0x" + Buffer.from(frameHieroProofForV2(bytes)).toString("hex");
}

/** The key from the exact signed bootstrap envelope passed to createChannel, before later blocks can rotate it. */
export function hieroProofSigningKey(envelope: Uint8Array): Uint8Array {
  if (envelope[0] !== 0x08 || envelope[1] !== 1) throw new Error("Expected a HieroProof V1 envelope");
  const state = fields(envelope).find((f) => f.num === 2)?.value;
  const signedBlock = state && fields(state).find((f) => f.num === STATE_PROOF_SIGNED_BLOCK_PROOF)?.value;
  const signature = signedBlock && fields(signedBlock).find((f) => f.num === SIGNED_BLOCK_PROOF_SIGNATURE)?.value;
  if (signature?.length !== COMPACT_SIGNATURE_LEN) throw new Error("Expected a 2,344-byte compact block signature");
  return signature.subarray(0, HINTS_VK_LEN);
}

/** Setup records the bootstrap expectation by channel, independent of whichever block is latest during the test. */
export const hieroBootstrapAnchorKey = (channelId: string): string => `HIERO_BOOTSTRAP_ANCHOR_${channelId.slice(2).toUpperCase()}`;
