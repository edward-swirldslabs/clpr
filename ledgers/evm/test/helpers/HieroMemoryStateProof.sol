// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

// A Hiero `StateProof` decoder, Merkle fold and protobuf helpers that decode into memory structs with plain Solidity
// readers. Differential tests run `ClprHieroProofIndex` against them as an independent implementation.

library MemoryProtobufHelpers {
    /// @notice A read ran past the end of the buffer: a length prefix or varint extends
    ///         beyond `data`.
    error TruncatedInput();

    /// @notice A varint carries more than 64 bits of value, so decoding it would silently
    ///         discard the high bits.
    error VarintOverflow();

    /// @notice Encode a uint64 as a protobuf varint.
    function encodeVarint(uint64 value) internal pure returns (bytes memory) {
        if (value == 0) return hex"00";

        // Compute byte count with a single pass so we allocate exactly once.
        uint256 len = 0;
        uint64 tmp = value;
        while (tmp > 0) {
            tmp >>= 7;
            len++;
        }

        bytes memory result = new bytes(len);
        uint64 v = value;
        for (uint256 i = 0; i < len; i++) {
            // casting to 'uint8' is safe because `v & 0x7F` is in [0, 127].
            // forge-lint: disable-next-line(unsafe-typecast)
            uint8 b = uint8(v & 0x7F);
            v >>= 7;
            if (v > 0) b |= 0x80;
            result[i] = bytes1(b);
        }
        return result;
    }

    /// @notice Decode a protobuf varint from bytes at the given offset.
    /// @dev Reverts `TruncatedInput` if the varint runs off the end of `data` (including an
    ///      `offset` at or past the end), and `VarintOverflow` if it does not fit in a
    ///      `uint64`. Non-minimal encodings are accepted, matching the reference protobuf
    ///      implementations. On return `newOffset <= data.length` always holds, which is
    ///      what lets the callers below bound-check with an underflow-free subtraction.
    function decodeVarint(bytes memory data, uint256 offset) internal pure returns (uint64 value, uint256 newOffset) {
        uint256 end = data.length;
        // `shift` is uint64 so the shift below has matching operand types: solc warns
        // (3149) when a uint64 is shifted by a uint256. It reaches at most 63 — the loop
        // returns or reverts on the byte at that shift — so the `+= 7` cannot overflow.
        uint64 shift = 0;
        uint256 pos = offset;
        // An `offset` at or past the end simply skips the loop and falls through to the
        // truncation revert below, so it needs no separate check.
        while (pos < end) {
            uint8 b = uint8(data[pos]);
            // A 64-bit varint is at most 10 bytes (9 * 7 + 1 bits). On the tenth byte only
            // bit 63 is left, so anything above 0x01 — including the continuation bit,
            // which would imply an eleventh byte — cannot be represented.
            if (shift == 63 && b > 0x01) revert VarintOverflow();
            value |= uint64(b & 0x7F) << shift;
            // `pos` is bounded by `data.length` and `shift` by 63 (the branch above exits
            // on the byte that reaches it), so neither increment can wrap.
            unchecked {
                pos++;
                if (b & 0x80 == 0) return (value, pos);
                shift += 7;
            }
        }
        // Ran out of bytes with the continuation bit still set.
        revert TruncatedInput();
    }

    /// @notice Encode a protobuf field key (field_number << 3 | wire_type).
    function encodeFieldKey(uint64 fieldNumber, uint8 wireType) internal pure returns (bytes memory) {
        return encodeVarint((fieldNumber << 3) | uint64(wireType));
    }

    /// @notice Decode a protobuf field key.
    /// @dev Inherits the bounds and overflow checks of {decodeVarint}: a key that runs off
    ///      the end of `data` reverts rather than reporting field 0 / wire type 0.
    function decodeFieldKey(bytes memory data, uint256 offset)
        internal
        pure
        returns (uint64 fieldNumber, uint8 wireType, uint256 newOffset)
    {
        uint64 key;
        (key, newOffset) = decodeVarint(data, offset);
        // casting to 'uint8' is safe because `key & 0x07` is in [0, 7].
        // forge-lint: disable-next-line(unsafe-typecast)
        wireType = uint8(key & 0x07);
        fieldNumber = key >> 3;
    }

    /// @notice Encode bytes as a length-delimited protobuf field (length varint + raw bytes).
    function encodeLengthDelimited(bytes memory payload) internal pure returns (bytes memory) {
        bytes memory lengthBytes = encodeVarint(uint64(payload.length));
        return abi.encodePacked(lengthBytes, payload);
    }

    /// @notice Decode a length-delimited protobuf field at the given offset.
    /// @dev Reverts `TruncatedInput` when the declared length runs past the end of `data`.
    ///      Without the check the assembly copy below would splice adjacent memory into the
    ///      returned payload (zero-padded, so it looks like a well-formed short field), and
    ///      `newOffset` would jump past the end of the buffer, silently ending the caller's
    ///      decode loop with the remaining fields dropped.
    function decodeLengthDelimited(bytes memory data, uint256 offset)
        internal
        pure
        returns (bytes memory payload, uint256 newOffset)
    {
        uint64 length;
        (length, newOffset) = decodeVarint(data, offset);
        // `decodeVarint` bounds `newOffset` by `data.length`, so this subtraction cannot
        // underflow; `length` is a uint64 that the guard then bounds by the bytes actually
        // remaining, so the `newOffset += length` below cannot overflow either. Both are
        // `unchecked` because this helper is inlined at every length-delimited read, and
        // the redundant panic guards are pure bytecode.
        unchecked {
            if (length > data.length - newOffset) revert TruncatedInput();
        }

        payload = new bytes(length);
        uint256 src = newOffset;
        uint256 len = length;
        assembly ("memory-safe") {
            let dst := add(payload, 32)
            let srcPtr := add(add(data, 32), src)
            let end := add(dst, len)
            for {} lt(dst, end) {
                dst := add(dst, 32)
                srcPtr := add(srcPtr, 32)
            } { mstore(dst, mload(srcPtr)) }
        }
        unchecked {
            newOffset += length;
        }
    }

    /// @notice Encode a complete protobuf field: key + varint value.
    function encodeVarintField(uint64 fieldNumber, uint64 value) internal pure returns (bytes memory) {
        if (value == 0) return ""; // protobuf3 default, omit
        return abi.encodePacked(encodeFieldKey(fieldNumber, 0), encodeVarint(value));
    }

    /// @notice Encode a complete protobuf field: key + length-delimited value.
    function encodeBytesField(uint64 fieldNumber, bytes memory value) internal pure returns (bytes memory) {
        if (value.length == 0) return ""; // protobuf3 default, omit
        return abi.encodePacked(encodeFieldKey(fieldNumber, 2), encodeLengthDelimited(value));
    }

    /// @notice Skip a field value based on wire type. Returns the new offset.
    /// @dev Bounds-checked like the decoders: a truncated varint or a length prefix past the
    ///      end of `data` reverts rather than returning an offset beyond the buffer, which
    ///      the caller's `while (pos < data.length)` loop would read as a clean end of input.
    function skipField(bytes memory data, uint256 offset, uint8 wireType) internal pure returns (uint256) {
        if (wireType == 0) {
            (, offset) = decodeVarint(data, offset);
            return offset;
        } else if (wireType == 2) {
            uint64 length;
            (length, offset) = decodeVarint(data, offset);
            // Same reasoning as {decodeLengthDelimited}: `decodeVarint` bounds `offset` by
            // `data.length`, and the guard bounds `length` by what is left, so neither the
            // subtraction nor the addition can wrap.
            unchecked {
                if (length > data.length - offset) revert TruncatedInput();
                return offset + length;
            }
        } else {
            revert("Unsupported wire type");
        }
    }
}

library MemoryStateProof {
    uint64 internal constant SP_PATHS = 1;
    uint64 internal constant SP_SIGNED_BLOCK_PROOF = 2;

    uint64 internal constant MP_SIBLINGS = 1;
    uint64 internal constant MP_NEXT_PATH_INDEX = 2;
    uint64 internal constant MP_HASH = 3;
    uint64 internal constant MP_STATE_ITEM_LEAF = 4;
    uint64 internal constant MP_BLOCK_ITEM_LEAF = 5;
    uint64 internal constant MP_TIMESTAMP_LEAF = 6;

    uint64 internal constant SIB_HASH = 2;
    uint64 internal constant SIB_IS_LEFT = 1;

    uint64 internal constant SBP_BLOCK_SIGNATURE = 1;

    // Field 2 of StateItem = StateKey; field 3 = StateValue
    uint64 internal constant STATE_ITEM_KEY_FIELD = 2;
    uint64 internal constant STATE_ITEM_VALUE_FIELD = 3;
    // StateKey.ClprService_I_MESSAGE_QUEUE = ClprMessageKey { channel_id = 1; message_id = 2; }
    uint64 internal constant SK_MESSAGE_QUEUE_FIELD = 62;
    uint64 internal constant MESSAGE_KEY_MESSAGE_ID_FIELD = 2;

    // Tags identifying which state-item the leaf carries: `(field << 3) | 2` for `StateValue` fields 59
    // (ledger configuration), 60 (channel), 62 (message) and 66 (endpoint manifest)
    uint64 internal constant SV_LEDGER_CONFIGURATION_TAG = 474;
    uint64 internal constant SV_CHANNEL_TAG = 482;
    uint64 internal constant SV_MESSAGE_TAG = 498;
    uint64 internal constant SV_ENDPOINT_MANIFEST_TAG = 530;

    /// @notice A Merkle path chain does not converge on the expected block root hash.
    error StateProofPathInvalid();
    /// @notice The state proof contains no `ClprChannel` state-item leaf.
    error StateProofMissingChannel();
    /// @notice A `MerklePath` populated more than one `content`.
    error StateProofPathAmbiguousContent();
    /// @notice The last `ClprMessageValue` state-item leaf's key carries no `ClprMessageKey.message_id`.
    error StateProofMissingMessageKey();
    /// @notice A config proof carries no `ClprLedgerConfiguration` state-item leaf.
    error StateProofMissingConfiguration();
    /// @notice A config proof carries more than one leaf of the state item identified by `tag`.
    error StateProofDuplicateLeaf(uint64 tag);
    /// @notice A `StateProof` or its `TssSignedBlockProof` carries a field other than the known length-delimited ones.
    error StateProofUnknownField(uint64 fieldNumber);

    struct StateProofDecoded {
        // `TssSignedBlockProof.block_signature`: the compact hintVk || hintSig block signature.
        bytes signature;
        MerklePath[] paths;
    }

    struct SiblingNode {
        bytes hash;
        bool isLeft;
    }

    struct MerklePath {
        uint32 nextPathIndex; /* The next parent path of this path going up the tree. Expressed as an index
                              * into the array of MerklePaths in the StatePoof. For example 0 being first
                              * in list etc. If this is the root path then the value is UINT32_MAX
                              * (this is `-1` in Java; 0xFFFFFFFF).
                              */
        bytes explicitHash; /* The explicit hash of this path, if present. If not present, the hash is computed from the leaf and siblings. */
        bytes stateItemLeaf; /**
                              * StateItem leaf, if this path starts at a state item.
                              */
        bytes blockItemLeaf; /**
                              * BlockItem leaf, if this path starts at a block item.
                              */
        bytes timestampLeaf; /**
                              * Timestamp leaf, if this path starts at a timestamp.
                              */
        SiblingNode[] siblings;
    }

    /// @notice Decode a `StateProof` protobuf wire message into its structured form.
    /// @param wire Raw protobuf bytes of a `StateProof` message.
    /// @return proof Decoded struct containing the block signature and all `MerklePath` entries.
    function decode(bytes memory wire) internal pure returns (StateProofDecoded memory proof) {
        bytes[] memory rawPaths = new bytes[](64);
        uint256 pathN;
        uint256 pos;

        while (pos < wire.length) {
            uint64 fieldNum;
            uint8 wireType;
            (fieldNum, wireType, pos) = MemoryProtobufHelpers.decodeFieldKey(wire, pos);

            if (wireType != 2 || (fieldNum != SP_PATHS && fieldNum != SP_SIGNED_BLOCK_PROOF)) {
                revert StateProofUnknownField(fieldNum);
            }

            bytes memory val;
            (val, pos) = MemoryProtobufHelpers.decodeLengthDelimited(wire, pos);

            if (fieldNum == SP_PATHS) {
                rawPaths[pathN++] = val;
            } else if (fieldNum == SP_SIGNED_BLOCK_PROOF) {
                proof.signature = _decodeSignedBlockProofSignature(val);
            }
        }

        proof.paths = new MerklePath[](pathN);
        for (uint256 i = 0; i < pathN; i++) {
            proof.paths[i] = _decodeMerklePath(rawPaths[i]);
        }
    }

    function _decodeSignedBlockProofSignature(bytes memory wire) private pure returns (bytes memory sig) {
        uint256 pos;
        while (pos < wire.length) {
            uint64 fieldNum;
            uint8 wireType;
            (fieldNum, wireType, pos) = MemoryProtobufHelpers.decodeFieldKey(wire, pos);

            if (wireType != 2 || fieldNum != SBP_BLOCK_SIGNATURE) revert StateProofUnknownField(fieldNum);
            (sig, pos) = MemoryProtobufHelpers.decodeLengthDelimited(wire, pos);
        }
    }

    function _decodeMerklePath(bytes memory wire) private pure returns (MerklePath memory path) {
        bytes[] memory rawSiblings = new bytes[](64);
        uint256 siblingN;
        uint256 pos;

        while (pos < wire.length) {
            uint64 fieldNum;
            uint8 wireType;
            (fieldNum, wireType, pos) = MemoryProtobufHelpers.decodeFieldKey(wire, pos);

            if (wireType == 0) {
                uint64 v;
                (v, pos) = MemoryProtobufHelpers.decodeVarint(wire, pos);
                if (fieldNum == MP_NEXT_PATH_INDEX) {
                    path.nextPathIndex = SafeCast.toUint32(v);
                }
            } else if (wireType == 2) {
                bytes memory val;
                (val, pos) = MemoryProtobufHelpers.decodeLengthDelimited(wire, pos);

                if (fieldNum == MP_SIBLINGS) {
                    rawSiblings[siblingN++] = val;
                } else if (fieldNum == MP_HASH) {
                    path.explicitHash = val;
                } else if (fieldNum == MP_STATE_ITEM_LEAF) {
                    path.stateItemLeaf = val;
                } else if (fieldNum == MP_BLOCK_ITEM_LEAF) {
                    path.blockItemLeaf = val;
                } else if (fieldNum == MP_TIMESTAMP_LEAF) {
                    path.timestampLeaf = val;
                }
            } else {
                pos = MemoryProtobufHelpers.skipField(wire, pos, wireType);
            }
        }

        uint256 contentArms;
        if (path.explicitHash.length != 0) contentArms++;
        if (path.stateItemLeaf.length != 0) contentArms++;
        if (path.blockItemLeaf.length != 0) contentArms++;
        if (path.timestampLeaf.length != 0) contentArms++;
        if (contentArms > 1) revert StateProofPathAmbiguousContent();

        path.siblings = new SiblingNode[](siblingN);
        for (uint256 i = 0; i < siblingN; i++) {
            path.siblings[i] = _decodeSiblingNode(rawSiblings[i]);
        }
    }

    function _decodeSiblingNode(bytes memory wire) private pure returns (SiblingNode memory node) {
        uint256 pos;
        while (pos < wire.length) {
            uint64 fieldNum;
            uint8 wireType;
            (fieldNum, wireType, pos) = MemoryProtobufHelpers.decodeFieldKey(wire, pos);

            if (wireType == 2) {
                bytes memory val;
                (val, pos) = MemoryProtobufHelpers.decodeLengthDelimited(wire, pos);
                if (fieldNum == SIB_HASH) {
                    node.hash = val;
                }
            } else if (wireType == 0) {
                uint64 v;
                (v, pos) = MemoryProtobufHelpers.decodeVarint(wire, pos);
                if (fieldNum == SIB_IS_LEFT) {
                    node.isLeft = (v != 0);
                }
            } else {
                pos = MemoryProtobufHelpers.skipField(wire, pos, wireType);
            }
        }
    }
}

library MemoryMerkleProof {
    /// @notice Domain-separation prefix of a Hiero block-tree hash
    /// @dev The member's value is the prefix byte on the wire: never reorder.
    enum HashPrefix {
        Leaf, // 0x00
        SingleChild, // 0x01: unary climb, empty sibling
        InternalNode // 0x02
    }

    /// @notice Content variant of a `MerklePath` — mirrors the proto's
    ///         `oneof content { hash, state_item_leaf, block_item_leaf,
    ///         timestamp_leaf }` discriminator
    ///         (`block/stream/state_proof.proto`), with an `Any` sentinel for
    ///         callers that match the first populated variant of any kind.
    enum LeafKind {
        Any,
        Hash, // proto field 3 — internal-node hash (e.g. prev-block-root spine)
        StateItemLeaf, // proto field 4 — `StateItem` leaf
        BlockItemLeaf, // proto field 5 — `BlockItem` leaf
        TimestampLeaf // proto field 6 — `proto.Timestamp` leaf
    }

    /// @notice The leaf path has no computable base hash (all content variants are empty).
    error MerkleProofNoBaseHash();
    /// @notice A cycle was detected while following `next_path_index` chain links.
    error MerkleProofChainCycle();
    /// @notice A `next_path_index` link points outside the `paths` array.
    error MerkleProofChainOutOfRange(uint256 index);
    /// @notice A non-leaf spine path unexpectedly carries leaf content.
    error MerkleProofChainHasContent(uint256 pathIndex);
    /// @notice A `MerklePath` populates more than one `content`
    error MerkleProofAmbiguousContent();
    /// @notice The requested `startIndex` is out of range for the given `paths` array.
    error MerkleProofStartIndexOutOfRange(uint256 startIndex);

    /// @dev Marker for "no further path in the chain" — equals
    ///      `MerklePath.next_path_index` when set to UINT32_MAX (the proto
    ///      comment's `-1` sentinel from `BlockStateProofGenerator.java:57`).
    uint32 internal constant TERMINATOR = type(uint32).max;

    /// @notice Walks a chained `MerklePath` proof starting at an explicit index.
    ///         Used when the caller has *already* picked which leaf-bearing path
    ///         to anchor on (e.g. iterating over every state-item leaf in a
    ///         bundle and checking each chain against a known block root).
    function computeChainedRoot(MemoryStateProof.MerklePath[] memory paths, uint256 startIndex)
        internal
        pure
        returns (bytes memory)
    {
        if (startIndex >= paths.length) revert MerkleProofStartIndexOutOfRange(startIndex);
        bytes memory baseHash = _baseHashOf(paths[startIndex]);
        if (baseHash.length == 0) revert MerkleProofNoBaseHash();
        return _walkChain(paths, startIndex, baseHash);
    }

    /// @notice Returns the index of the first path in `paths` whose `content`
    ///         oneof matches `kind`, or `type(uint256).max` if none does.
    /// @dev    The proto documents `paths` as ordered
    ///         [prev-block-spine (Hash), consensus-timestamp (TimestampLeaf),
    ///          block-root spine (Hash), state-item leaves...]
    function findFirstPath(MemoryStateProof.MerklePath[] memory paths, LeafKind kind) internal pure returns (uint256) {
        for (uint256 i = 0; i < paths.length; i++) {
            if (_pathMatches(paths[i], kind)) return i;
        }
        return type(uint256).max;
    }

    /// @dev Returns the merkle base hash implied by a path's content variants.
    ///      Empty bytes if none of the four content fields are populated.
    function _baseHashOf(MemoryStateProof.MerklePath memory p) private pure returns (bytes memory) {
        uint256 variants;
        if (p.explicitHash.length != 0) variants++;
        if (p.stateItemLeaf.length != 0) variants++;
        if (p.blockItemLeaf.length != 0) variants++;
        if (p.timestampLeaf.length != 0) variants++;
        if (variants > 1) revert MerkleProofAmbiguousContent();
        if (variants == 0) return "";

        if (p.explicitHash.length != 0) return p.explicitHash;

        bytes memory leaf;
        if (p.stateItemLeaf.length != 0) leaf = p.stateItemLeaf;
        else if (p.blockItemLeaf.length != 0) leaf = p.blockItemLeaf;
        else leaf = p.timestampLeaf;

        return abi.encodePacked(hashLeaf(leaf));
    }

    /// @notice Hash of a leaf: sha256(0x00 || leaf).
    function hashLeaf(bytes memory leaf) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(bytes1(uint8(HashPrefix.Leaf)), leaf));
    }

    /// @notice Hash of an internal node: sha256(0x02 || left || right).
    function hashInternalNode(bytes32 left, bytes32 right) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(bytes1(uint8(HashPrefix.InternalNode)), left, right));
    }

    /// @dev Predicate for `findFirstPath`: checks whether `p`'s populated
    ///      content variant matches `kind`. `LeafKind.Any` matches any
    ///      populated content variant.
    function _pathMatches(MemoryStateProof.MerklePath memory p, LeafKind kind) private pure returns (bool) {
        if (kind == LeafKind.StateItemLeaf) return p.stateItemLeaf.length != 0;
        if (kind == LeafKind.BlockItemLeaf) return p.blockItemLeaf.length != 0;
        if (kind == LeafKind.TimestampLeaf) return p.timestampLeaf.length != 0;
        if (kind == LeafKind.Hash) return p.explicitHash.length != 0;
        return p.explicitHash.length != 0 || p.stateItemLeaf.length != 0 || p.blockItemLeaf.length != 0
            || p.timestampLeaf.length != 0;
    }

    /// @dev Shared walk: combine `baseHash` with `paths[startIndex].siblings`,
    ///      then follow `next_path_index` through intermediates (which must have
    ///      no content), combining siblings at each hop. Returns the accumulated
    ///      SHA-256 hash.
    function _walkChain(MemoryStateProof.MerklePath[] memory paths, uint256 startIndex, bytes memory baseHash)
        private
        pure
        returns (bytes memory acc)
    {
        MemoryStateProof.MerklePath memory cur = paths[startIndex];
        acc = computeRootOfSiblings(cur.siblings, baseHash);

        uint32 next = cur.nextPathIndex;
        uint256 hopGuard = 0;
        while (next != TERMINATOR) {
            if (++hopGuard > paths.length) revert MerkleProofChainCycle();
            if (uint256(next) >= paths.length) revert MerkleProofChainOutOfRange(next);

            cur = paths[uint256(next)];
            if (_baseHashOf(cur).length != 0) revert MerkleProofChainHasContent(next);
            acc = computeRootOfSiblings(cur.siblings, acc);
            next = cur.nextPathIndex;
        }
    }

    /// @notice Combine `startHash` with `siblings` bottom-to-top, producing the Merkle root.
    /// @dev An empty sibling is a unary climb (`HashPrefix.SingleChild`), any other a binary combine
    ///      (`HashPrefix.InternalNode`). `isLeft` determines whether the sibling is prepended or appended.
    ///      Hashes stay variable-length `bytes` here, so `hashInternalNode` does not apply.
    /// @param siblings Ordered sibling nodes from leaf to root.
    /// @param startHash SHA-256 hash of the leaf (or intermediate node) to start from.
    /// @return The computed Merkle root bytes (32-byte SHA-256, `startHash` itself if `siblings` is empty).
    function computeRootOfSiblings(MemoryStateProof.SiblingNode[] memory siblings, bytes memory startHash)
        internal
        pure
        returns (bytes memory)
    {
        bytes memory computed = startHash;

        for (uint256 i = 0; i < siblings.length; i++) {
            bytes memory sib = siblings[i].hash;

            if (sib.length == 0) {
                computed = abi.encodePacked(sha256(abi.encodePacked(bytes1(uint8(HashPrefix.SingleChild)), computed)));
            } else if (siblings[i].isLeft) {
                computed =
                    abi.encodePacked(sha256(abi.encodePacked(bytes1(uint8(HashPrefix.InternalNode)), sib, computed)));
            } else {
                computed =
                    abi.encodePacked(sha256(abi.encodePacked(bytes1(uint8(HashPrefix.InternalNode)), computed, sib)));
            }
        }

        return computed;
    }
}

/// @dev External entry points over the memory-based decoder, shaped like `HieroProofHarness.indexDump` and `root`.
contract HieroMemoryProofHarness {
    function memoryDump(bytes memory wire)
        external
        pure
        returns (bytes memory sig, uint8[] memory kinds, bytes[] memory contents)
    {
        MemoryStateProof.StateProofDecoded memory p = MemoryStateProof.decode(wire);
        sig = p.signature;
        kinds = new uint8[](p.paths.length);
        contents = new bytes[](p.paths.length);
        for (uint256 i = 0; i < p.paths.length; i++) {
            MemoryStateProof.MerklePath memory path = p.paths[i];
            if (path.explicitHash.length != 0) (kinds[i], contents[i]) = (3, path.explicitHash);
            else if (path.stateItemLeaf.length != 0) (kinds[i], contents[i]) = (4, path.stateItemLeaf);
            else if (path.blockItemLeaf.length != 0) (kinds[i], contents[i]) = (5, path.blockItemLeaf);
            else if (path.timestampLeaf.length != 0) (kinds[i], contents[i]) = (6, path.timestampLeaf);
        }
    }

    function memoryRoot(bytes memory wire, uint256 start) external pure returns (bytes32) {
        return bytes32(MemoryMerkleProof.computeChainedRoot(MemoryStateProof.decode(wire).paths, start));
    }
}
