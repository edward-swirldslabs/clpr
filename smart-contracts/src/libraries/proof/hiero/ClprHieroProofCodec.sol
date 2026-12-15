// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {HINTS_SIG_LEN} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";

/// @notice Strict, canonical protobuf decoder for the version-one HieroProof envelope.
/// @dev Field order and minimal varints are part of the V1 wire contract. Rejects duplicate,
///      unknown and conflicting fields instead of protobuf's usual last-value-wins behaviour.
library ClprHieroProofCodec {
    /// @dev Maximum links in a provenance chain; enforced by the caller iterating `chainLink`.
    uint256 internal constant MAX_LINKS = 8;

    /// @dev A block witness's sibling is a SHA-256 node hash.
    uint256 internal constant WITNESS_SIBLING_LEN = 32;
    /// @dev Upper bound on an encoded `Timestamp`: two tagged varints, 12 bytes at most for real values.
    uint256 internal constant WITNESS_MAX_TIMESTAMP_LEN = 16;

    bytes1 internal constant ENVELOPE_VERSION_TAG = 0x08;
    bytes1 internal constant ENVELOPE_STATE_PROOF_TAG = 0x12;
    bytes1 internal constant ENVELOPE_CHAIN_TAG = 0x1a;
    bytes1 internal constant ENVELOPE_WITNESS_TAG = 0x22;
    bytes1 internal constant CHAIN_HEAD_KEY_TAG = 0x0a;
    bytes1 internal constant CHAIN_LINK_TAG = 0x12;
    bytes1 internal constant LINK_KEY_TAG = 0x0a;
    bytes1 internal constant LINK_SIGNATURE_TAG = 0x12;
    bytes1 internal constant WITNESS_TIMESTAMP_TAG = 0x0a;
    bytes1 internal constant WITNESS_SIBLING_TAG = 0x12;
    bytes1 internal constant WITNESS_SIGNATURE_TAG = 0x1a;
    bytes1 internal constant TIMESTAMP_SECONDS_TAG = 0x08;
    bytes1 internal constant TIMESTAMP_NANOS_TAG = 0x10;

    /// @notice The envelope, provenance or witness fields violate the canonical V1 encoding.
    error MalformedHieroProof();
    /// @notice The envelope names a format version other than one.
    error UnsupportedHieroProofVersion();

    /// @dev Decodes one of two forms; the tag after the version selects which.
    ///      State form: a non-empty state proof (field 2), then optionally a non-empty provenance chain (field 3).
    ///      Witness form: a non-empty provenance chain (field 3), then a non-empty block witness (field 4).
    ///      Exactly one of `stateProof` and `witness` is non-empty; an absent field decodes as an empty slice.
    function decode(bytes calldata wire)
        internal
        pure
        returns (bytes calldata stateProof, bytes calldata chain, bytes calldata witness)
    {
        if (wire.length < 4 || wire[0] != ENVELOPE_VERSION_TAG) revert MalformedHieroProof();
        (uint256 version, uint256 pos) = _varint(wire, 1);
        if (version != 1) revert UnsupportedHieroProofVersion();
        if (pos < wire.length && wire[pos] == ENVELOPE_STATE_PROOF_TAG) {
            (stateProof, pos) = field(wire, pos, ENVELOPE_STATE_PROOF_TAG);
            if (stateProof.length == 0) revert MalformedHieroProof();
            if (pos == wire.length) return (stateProof, wire[pos:pos], wire[pos:pos]);
            (chain, pos) = field(wire, pos, ENVELOPE_CHAIN_TAG);
            if (pos != wire.length || chain.length == 0) revert MalformedHieroProof();
            return (stateProof, chain, wire[pos:pos]);
        }
        (chain, pos) = field(wire, pos, ENVELOPE_CHAIN_TAG);
        (witness, pos) = field(wire, pos, ENVELOPE_WITNESS_TAG);
        if (pos != wire.length || chain.length == 0 || witness.length == 0) revert MalformedHieroProof();
        stateProof = wire[pos:pos];
    }

    /// @dev Reads a block witness: the encoded `Timestamp` (field 1, 1 to `WITNESS_MAX_TIMESTAMP_LEN` bytes), the
    ///      timestamp leaf's sibling (field 2, `WITNESS_SIBLING_LEN` bytes) and the aggregate signature over the
    ///      block root (field 3, `HINTS_SIG_LEN` bytes), in that order with nothing after. The timestamp is
    ///      returned raw, since the root binds its exact bytes; `witnessTime` orders it.
    function witnessFields(bytes calldata witness)
        internal
        pure
        returns (bytes calldata timestamp, bytes32 sibling, bytes calldata signature)
    {
        uint256 pos;
        bytes calldata siblingBytes;
        (timestamp, pos) = field(witness, 0, WITNESS_TIMESTAMP_TAG);
        (siblingBytes, pos) = field(witness, pos, WITNESS_SIBLING_TAG);
        (signature, pos) = field(witness, pos, WITNESS_SIGNATURE_TAG);
        if (
            pos != witness.length || timestamp.length == 0 || timestamp.length > WITNESS_MAX_TIMESTAMP_LEN
                || siblingBytes.length != WITNESS_SIBLING_LEN || signature.length != HINTS_SIG_LEN
        ) revert MalformedHieroProof();
        // casting to 'bytes32' is safe because siblingBytes is exactly 32 bytes, checked above
        // forge-lint: disable-next-line(unsafe-typecast)
        sibling = bytes32(siblingBytes);
    }

    /// @dev Orders a witness's encoded `google.protobuf.Timestamp` as (seconds << 32) | nanos. Nine varint bytes
    ///      bound seconds to a non-negative int64.
    function witnessTime(bytes calldata timestamp) internal pure returns (uint256 time) {
        uint256 pos;
        uint256 seconds_;
        uint256 nanos;
        if (pos < timestamp.length && timestamp[pos] == TIMESTAMP_SECONDS_TAG) {
            (seconds_, pos) = _varintBounded(timestamp, pos + 1, 9);
        }
        if (pos < timestamp.length && timestamp[pos] == TIMESTAMP_NANOS_TAG) {
            (nanos, pos) = _varintBounded(timestamp, pos + 1, 5);
            if (nanos >= 1e9) revert MalformedHieroProof();
        }
        if (pos != timestamp.length) revert MalformedHieroProof();
        // nanos < 1e9 < 2^32 fills only the low 32 bits, so packed values order by seconds, then nanos:
        // 5 s 999,999,999 ns -> 5 * 2^32 + 999,999,999 = 22,474,836,479 < 6 s 0 ns -> 6 * 2^32 = 25,769,803,776.
        time = (seconds_ << 32) | nanos;
    }

    /// @dev Reads a provenance chain's head key (field 1); `linksStart` is the offset of its first link.
    function chainHead(bytes calldata chain) internal pure returns (bytes calldata head, uint256 linksStart) {
        return field(chain, 0, CHAIN_HEAD_KEY_TAG);
    }

    /// @dev Reads the link (field 2) at `pos`: a successor key (field 1) then the predecessor's aggregate
    ///      signature over it (field 2), with nothing after. `end` is the offset just past the link.
    function chainLink(bytes calldata chain, uint256 pos)
        internal
        pure
        returns (bytes calldata next, bytes calldata sig, uint256 end)
    {
        bytes calldata link;
        (link, end) = field(chain, pos, CHAIN_LINK_TAG);
        uint256 cursor;
        (next, cursor) = field(link, 0, LINK_KEY_TAG);
        (sig, cursor) = field(link, cursor, LINK_SIGNATURE_TAG);
        if (cursor != link.length) revert MalformedHieroProof();
    }

    /// @dev Reads the length-delimited field at `pos`, whose single-byte key must equal `tag`. `value` may be
    ///      empty; `end` is the offset just past it.
    function field(bytes calldata wire, uint256 pos, bytes1 tag)
        internal
        pure
        returns (bytes calldata value, uint256 end)
    {
        if (pos >= wire.length || wire[pos] != tag) revert MalformedHieroProof();
        uint256 len;
        (len, pos) = _varint(wire, pos + 1);
        if (len > wire.length - pos) revert MalformedHieroProof();
        end = pos + len;
        value = wire[pos:end];
    }

    /// @dev A minimal varint of at most `maxBytes` bytes.
    function _varintBounded(bytes calldata wire, uint256 pos, uint256 maxBytes)
        private
        pure
        returns (uint256 value, uint256 end)
    {
        for (uint256 i; i < maxBytes; ++i) {
            if (pos >= wire.length) revert MalformedHieroProof();
            uint256 b = uint8(wire[pos++]);
            // Seven value bits per byte, lowest group first; a set top bit (0x80) means another byte follows.
            // 300 = 0xAC 0x02: 0xAC & 0x7f = 44, then (0x02 & 0x7f) << 7 = 256, and 44 | 256 = 300.
            value |= (b & 0x7f) << (7 * i);
            if (b < 128) {
                if (i != 0 && b == 0) revert MalformedHieroProof();
                return (value, pos);
            }
        }
        revert MalformedHieroProof();
    }

    function _varint(bytes calldata wire, uint256 pos) private pure returns (uint256 value, uint256 end) {
        // V1 lengths and versions are uint32. Five bytes are sufficient and bound all shifts.
        for (uint256 i; i < 5; ++i) {
            if (pos >= wire.length) revert MalformedHieroProof();
            uint256 b = uint8(wire[pos++]);
            if (i == 4 && b > 15) revert MalformedHieroProof();
            value |= (b & 0x7f) << (7 * i);
            if (b < 128) {
                if (i != 0 && b == 0) revert MalformedHieroProof();
                return (value, pos);
            }
        }
        revert MalformedHieroProof();
    }
}
