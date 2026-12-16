import {concat, keccak256, stringToHex, zeroHash, type Hex} from "viem";
import {pbBytes, pbFindField, pbInt} from "./proto.js";

/// `HieroVerifier` proof framing (`ClprHieroProofCodec` V1): field 1 version = 1, field 2 the `StateProof`,
/// optionally field 3 a provenance chain from the channel's anchor key to the key that signed the block.

export const HINTS_VK_LEN = 1096;
const HINTS_SIG_LEN = 1248;
const COMPACT_BLOCK_SIGNATURE_LEN = HINTS_VK_LEN + HINTS_SIG_LEN;
/// Native TSS block signature: hintsVk || hintsSig || 11,368-byte compressed WRAPS proof.
const NATIVE_BLOCK_SIGNATURE_LEN = 13_712;

/// One provenance link: `key` is the successor's 1,096-byte hinTS VK, `signature` the predecessor's
/// 1,248-byte aggregate over it (a `HINTS_KEY_PROVENANCE` record's target_verification_key / signature).
export interface ProvenanceLink {
    key: Buffer;
    signature: Buffer;
}

export interface ProvenanceChain {
    /// The channel's current hinTS VK; must hash to the channel's on-chain trust anchor.
    head: Buffer;
    links: ProvenanceLink[];
}

/// `TssSignedBlockProof` reduced to the compact `hintsVk || hintsSig` block signature `HieroVerifier` accepts.
export function compactSignedBlockProof(signedBlockProof: Buffer): Buffer {
    const signature = pbFindField(signedBlockProof, 1);
    if (!signature) throw new Error("signed_block_proof carries no block_signature");
    if (signature.length !== COMPACT_BLOCK_SIGNATURE_LEN && signature.length !== NATIVE_BLOCK_SIGNATURE_LEN) {
        throw new Error(`unexpected block_signature length ${signature.length}`);
    }
    return pbBytes(1, signature.subarray(0, COMPACT_BLOCK_SIGNATURE_LEN));
}

/// The hinTS VK that signed a `StateProof` whose block signature is already compact.
export function signingKeyOf(stateProof: Buffer): Buffer {
    const signedBlockProof = pbFindField(stateProof, 2);
    const signature = signedBlockProof && pbFindField(signedBlockProof, 1);
    if (!signature || signature.length !== COMPACT_BLOCK_SIGNATURE_LEN) {
        throw new Error("StateProof carries no compact block signature");
    }
    return signature.subarray(0, HINTS_VK_LEN);
}

export function encodeProvenanceChain(chain: ProvenanceChain): Buffer {
    return Buffer.concat([
        pbBytes(1, chain.head),
        ...chain.links.map((l) => pbBytes(2, Buffer.concat([pbBytes(1, l.key), pbBytes(2, l.signature)])))
    ]);
}

/// A `HieroVerifier` trust anchor: keccak256(hinTS VK) ‖ meta word (cursor, witness checkpoint) ‖ 1 to
/// `HIERO_MAX_CACHED_AGGREGATES` cached keccak256(aggPk ‖ aggWeight).
export const HIERO_ANCHOR_HEADER_LEN = 64;
export const HIERO_MAX_CACHED_AGGREGATES = 10;

/// The key-hash word of a `HieroVerifier` trust anchor: keccak256 of the channel's current hinTS VK.
export function anchorKeyHash(trustAnchor: Hex): Hex {
    const bytes = Buffer.from(trustAnchor.slice(2), "hex");
    const max = HIERO_ANCHOR_HEADER_LEN + 32 * HIERO_MAX_CACHED_AGGREGATES;
    if (bytes.length <= HIERO_ANCHOR_HEADER_LEN || bytes.length > max || bytes.length % 32 !== 0) {
        throw new Error(`${bytes.length} bytes is not a HieroVerifier trust anchor`);
    }
    return `0x${bytes.subarray(0, 32).toString("hex")}` as Hex;
}

/// An anchor for the key hashing to `keyHash` with a zero checkpoint and one cached entry that matches no signature,
/// so the next bundle takes the full hinTS check (the same anchor as `HieroAnchor.uncached` in the Forge tests).
export function uncachedHieroAnchor(keyHash: Hex): Hex {
    return concat([keyHash, zeroHash, keccak256(stringToHex("HieroAnchor.uncached"))]);
}

/// Wrap `stateProof` for `HieroVerifier.verifyBundle` against a channel whose anchor is `trustAnchor`.
/// When the block was signed by a key other than the anchor's, `provenance` must lead from the anchor key to
/// that signer; it is checked here so a mismatch fails before submission.
export function encodeHieroBundleProof(stateProof: Buffer, trustAnchor: Hex, provenance?: ProvenanceChain): Buffer {
    const envelope = Buffer.concat([pbInt(1, 1n), pbBytes(2, stateProof)]);
    const signer = keccak256(signingKeyOf(stateProof));
    const anchorKey = anchorKeyHash(trustAnchor);
    if (signer.toLowerCase() === anchorKey.toLowerCase()) return envelope;

    if (!provenance || provenance.links.length === 0) {
        throw new Error(`block signed by ${signer}, channel anchor key is ${anchorKey}: a provenance chain is required`);
    }
    if (keccak256(provenance.head).toLowerCase() !== anchorKey.toLowerCase()) {
        throw new Error("provenance chain does not start at the channel's anchor key");
    }
    const last = provenance.links[provenance.links.length - 1]!.key;
    if (keccak256(last).toLowerCase() !== signer.toLowerCase()) {
        throw new Error("provenance chain does not end at the key that signed the block");
    }
    return Buffer.concat([envelope, pbBytes(3, encodeProvenanceChain(provenance))]);
}
