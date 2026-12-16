// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";
import {ClprHieroProofIndex} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofIndex.sol";

/// @title ClprHieroStateProof
/// @notice Index and leaf extraction for a Hiero `StateProof` protobuf message
/// @dev    Wire shapes mirror the protos under
///         `hapi/hedera-protobuf-java-api/service/main/proto/block/stream/` in the Hiero consensus node:
///         - `StateProof { repeated MerklePath paths = 1; oneof proof { TssSignedBlockProof signed_block_proof = 2; } }`
///         - `MerklePath { repeated SiblingNode siblings = 1; uint32 next_path_index = 2; oneof content { bytes hash = 3; bytes state_item_leaf = 4; bytes block_item_leaf = 5; bytes timestamp_leaf = 6; } }`
///         - `SiblingNode { bool is_left = 1; bytes hash = 2; }`
///         - `TssSignedBlockProof { bytes block_signature = 1; }`

library ClprHieroStateProof {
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
    /// @notice A proof carries more than one leaf of the state item identified by `tag`.
    error StateProofDuplicateLeaf(uint64 tag);
    /// @notice A `StateProof` or its `TssSignedBlockProof` carries a field other than the known length-delimited ones.
    error StateProofUnknownField(uint64 fieldNumber);
    /// @notice A `MerklePath` or `SiblingNode` field uses a wire type other than varint (0) or length-delimited (2).
    error StateProofUnsupportedWireType();

    /// @notice Index a `StateProof` protobuf wire message without copying it.
    /// @dev Path count is bounded only by `wire.length`; callers bound that (`maxSyncBytes`). Reverts
    ///      `StateProofPathAmbiguousContent` if a path sets more than one leaf/hash field;
    ///      `StateProofUnknownField` for any `StateProof` or `TssSignedBlockProof` field other than
    ///      `paths`/`signed_block_proof`/`block_signature` as length-delimited; `SafeCast` overflow
    ///      if `next_path_index` exceeds uint32; `StateProofUnsupportedWireType` for a path field under a wire
    ///      type other than 0 or 2; and the `ClprProtobufHelpers` truncation and varint-overflow errors on
    ///      malformed framing. Siblings are read, and can revert, only when
    ///      their path is folded by `ClprHieroMerkleProof.computeChainedRoot`.
    /// @param wire Raw protobuf bytes of a `StateProof` message, in calldata.
    /// @return proof The index. `sigLength` is 0 when the proof carries no block signature bytes.
    function index(bytes calldata wire) internal pure returns (ClprHieroProofIndex.StateProofIndex memory proof) {
        return ClprHieroProofIndex.build(wire);
    }

    /// @notice Number of `MerklePath` entries in `proof`.
    function pathCount(ClprHieroProofIndex.StateProofIndex memory proof) internal pure returns (uint256) {
        return ClprHieroProofIndex.pathCount(proof);
    }

    /// @notice Whether path `i` carries a `state_item_leaf`.
    function hasStateItemLeaf(ClprHieroProofIndex.StateProofIndex memory proof, uint256 i)
        internal
        pure
        returns (bool)
    {
        return proof.paths[2 * i] >> 248 == MP_STATE_ITEM_LEAF;
    }

    /// @notice Index of the first path carrying a `state_item_leaf`, or `type(uint256).max` if none does.
    function firstStateItemPath(ClprHieroProofIndex.StateProofIndex memory proof) internal pure returns (uint256) {
        uint256 n = pathCount(proof);
        for (uint256 i = 0; i < n; i++) {
            if (hasStateItemLeaf(proof, i)) return i;
        }
        return type(uint256).max;
    }

    /// @notice Copy path `i`'s `state_item_leaf` out of calldata; empty if the path carries none.
    function copyStateItemLeaf(ClprHieroProofIndex.StateProofIndex memory proof, uint256 i)
        internal
        pure
        returns (bytes memory)
    {
        return hasStateItemLeaf(proof, i) ? ClprHieroProofIndex.copyContent(proof, i) : bytes("");
    }

    /// @notice Copy the compact `hintVk || hintSig` block signature out of calldata.
    function copySignature(ClprHieroProofIndex.StateProofIndex memory proof) internal pure returns (bytes memory) {
        return ClprHieroProofIndex.copySignature(proof);
    }

    /// @notice Walks every `state_item_leaf` path of `proof`, authenticates the channel, manifest and
    ///         last message leaves against the trusted `blockRoot`, and decodes the proven
    ///         leaves into a `ClprChannel` (required, at most one) and an
    ///         in-order list of `ClprMessageValue` payloads plus the last
    ///         message's id and `runningHashAfterProcessing`.
    ///
    /// @dev    hiero-consensus-node bundles (`ClprStateProofManager`) carry one standalone path per
    ///         leaf: the leaf's siblings all the way to the block root, ending at `next_path_index =
    ///         0xFFFFFFFF`. A path that hops through `next_path_index` is folded by joining sibling lists
    ///         (`ClprHieroMerkleProof.computeChainedRoot`), not by upstream's merged-proof combine, so a merged
    ///         upstream proof does not verify here. Paths without `state_item_leaf` are ignored. Each
    ///         authenticated path MUST converge on `blockRoot`. Earlier message leaves are not folded:
    ///         their payloads are bound by `BundleLib` recomputing the running hash up to
    ///         `lastMessageRunningHash`.
    ///         Tag dispatch on the StateItem→StateValue oneof:
    ///           - `SV_CHANNEL_TAG` (482): exactly one; a second reverts `StateProofDuplicateLeaf`.
    ///             The wire bytes are decoded via `decodeChannelFromMemory`.
    ///           - `SV_MESSAGE_TAG` (498): zero or more; each contributes one
    ///             payload, in path order.
    ///           - `SV_ENDPOINT_MANIFEST_TAG` (530): at most one (a second reverts
    ///             `StateProofDuplicateLeaf`); carries the
    ///             source ledger's `ClprEndpointManifest` singleton for an
    ///             in-bundle manifest update. Its raw wire bytes are
    ///             returned for the verifier to decode and bind.
    ///
    /// @return channel            Decoded `ClprChannel` from the proven leaf.
    /// @return messagePayloads       Proven message payloads in path order.
    /// @return manifestWire          Raw proven `ClprEndpointManifest` bytes; empty
    ///                               when the proof carries no manifest leaf.
    /// @return lastMessageId         `message_id` from the last message leaf's key; 0 with no messages.
    /// @return lastMessageRunningHash `running_hash_after_processing` of the last message leaf; zero with no messages.
    function extractDecodedQueueData(ClprHieroProofIndex.StateProofIndex memory proof, bytes32 blockRoot)
        internal
        view
        returns (
            ClprTypes.Channel memory channel,
            bytes[] memory messagePayloads,
            bytes memory manifestWire,
            uint64 lastMessageId,
            bytes32 lastMessageRunningHash
        )
    {
        // Upper-bound at the path count (every leaf path contributes at most one entry) and truncate after the loop.
        uint256 pathN = pathCount(proof);
        bytes[] memory rawPayloads = new bytes[](pathN);
        uint256 messageN;
        bytes memory channelWire;
        bytes memory lastMessageLeaf;

        uint256 lastMessageIndex = type(uint256).max;
        for (uint256 i = 0; i < pathN; i++) {
            if (!hasStateItemLeaf(proof, i)) continue;
            bytes memory leaf = copyStateItemLeaf(proof, i);

            // Unwrap `StateItem.value` → `StateValue.{channel|message_value}`.
            bytes memory stateValue = extractStateItemValue(leaf);
            if (stateValue.length == 0) continue;

            uint64 tag = readFirstVarintTag(stateValue);
            bytes memory inner = unwrapStateValueField(stateValue);
            if (inner.length == 0) continue;

            if (tag == SV_CHANNEL_TAG) {
                if (channelWire.length != 0) revert StateProofDuplicateLeaf(tag);
                channelWire = inner;

                if (ClprHieroMerkleProof.computeChainedRoot(proof, i) != blockRoot) revert StateProofPathInvalid();
            } else if (tag == SV_MESSAGE_TAG) {
                ClprTypes.MessageValue memory mv = _decodeMessageValueFromMemory(inner);
                rawPayloads[messageN] = mv.payload;
                messageN++;
                lastMessageIndex = i;
                lastMessageLeaf = leaf;
                lastMessageRunningHash = mv.runningHashAfterProcessing;
            } else if (tag == SV_ENDPOINT_MANIFEST_TAG) {
                if (manifestWire.length != 0) revert StateProofDuplicateLeaf(tag);
                manifestWire = inner;

                if (ClprHieroMerkleProof.computeChainedRoot(proof, i) != blockRoot) revert StateProofPathInvalid();
            }
            // Unknown StateValue tags (forward-compatibility): skipped silently.
            // Trust anchor update is not supported yet.
        }

        if (channelWire.length == 0) revert StateProofMissingChannel();

        channel = ClprProtobuf.decodeChannelFromMemory(channelWire);

        if (lastMessageIndex != type(uint256).max) {
            if (ClprHieroMerkleProof.computeChainedRoot(proof, lastMessageIndex) != blockRoot) {
                revert StateProofPathInvalid();
            }
            lastMessageId = _messageIdFromStateItem(lastMessageLeaf);
        }

        messagePayloads = new bytes[](messageN);
        for (uint256 i = 0; i < messageN; i++) {
            messagePayloads[i] = rawPayloads[i];
        }
    }

    /// @notice Walk the `state_item_leaf` paths and return the raw wire bytes of the single
    ///         proven `ClprEndpointManifest` leaf.
    /// @dev Reverts `StateProofPathInvalid` if the leaf's path does not converge on `blockRoot`, and
    ///      `StateProofDuplicateLeaf` if the proof carries more than one manifest leaf.
    function extractManifestWire(ClprHieroProofIndex.StateProofIndex memory proof, bytes32 blockRoot)
        internal
        view
        returns (bytes memory manifestWire)
    {
        uint256 pathN = pathCount(proof);

        for (uint256 i = 0; i < pathN; i++) {
            if (!hasStateItemLeaf(proof, i)) continue;

            bytes memory stateValue = extractStateItemValue(copyStateItemLeaf(proof, i));
            if (stateValue.length == 0) continue;

            uint64 tag = readFirstVarintTag(stateValue);
            bytes memory inner = unwrapStateValueField(stateValue);
            if (inner.length == 0) continue;

            if (tag == SV_ENDPOINT_MANIFEST_TAG) {
                if (manifestWire.length != 0) revert StateProofDuplicateLeaf(tag);
                manifestWire = inner;
                if (ClprHieroMerkleProof.computeChainedRoot(proof, i) != blockRoot) revert StateProofPathInvalid();
            }
        }
    }

    /// @notice Return the raw wire bytes of the proven `ClprLedgerConfiguration` leaf, which must appear exactly
    ///         once, and of the `ClprEndpointManifest` leaf, which may appear at most once (empty when absent).
    /// @dev Every returned leaf's path must converge on `blockRoot`.
    function extractConfigAndManifest(ClprHieroProofIndex.StateProofIndex memory proof, bytes32 blockRoot)
        internal
        view
        returns (bytes memory configWire, bytes memory manifestWire)
    {
        bool hasConfig;
        bool hasManifest;
        uint256 pathN = pathCount(proof);

        for (uint256 i = 0; i < pathN; i++) {
            if (!hasStateItemLeaf(proof, i)) continue;

            bytes memory stateValue = extractStateItemValue(copyStateItemLeaf(proof, i));
            if (stateValue.length == 0) continue;

            uint64 tag = readFirstVarintTag(stateValue);
            if (tag != SV_LEDGER_CONFIGURATION_TAG && tag != SV_ENDPOINT_MANIFEST_TAG) continue;
            bytes memory inner = unwrapStateValueField(stateValue);
            if (inner.length == 0) continue;

            if (ClprHieroMerkleProof.computeChainedRoot(proof, i) != blockRoot) revert StateProofPathInvalid();
            if (tag == SV_LEDGER_CONFIGURATION_TAG) {
                if (hasConfig) revert StateProofDuplicateLeaf(tag);
                hasConfig = true;
                configWire = inner;
            } else {
                if (hasManifest) revert StateProofDuplicateLeaf(tag);
                hasManifest = true;
                manifestWire = inner;
            }
        }
        if (!hasConfig) revert StateProofMissingConfiguration();
    }

    /// @notice Extract the `StateValue` bytes from an encoded `StateItem` leaf.
    /// @dev Returns empty bytes if field 3 (`StateValue`) is absent.
    /// @param stateItemLeaf Encoded `StateItem` protobuf bytes.
    /// @return value Raw `StateValue` bytes, or empty if not present.
    function extractStateItemValue(bytes memory stateItemLeaf) internal pure returns (bytes memory value) {
        return _lengthDelimitedField(stateItemLeaf, STATE_ITEM_VALUE_FIELD);
    }

    /// @dev `ClprMessageKey.message_id` of a message-queue state-item leaf; reverts when absent,
    ///      `ClprDuplicateWireField` when it appears more than once, and `ClprMalformedWireField` when it is
    ///      not a varint.
    function _messageIdFromStateItem(bytes memory stateItemLeaf) private pure returns (uint64 messageId) {
        (, uint256 start, uint256 end) = _fieldSpan(stateItemLeaf, 0, stateItemLeaf.length, STATE_ITEM_KEY_FIELD, 2);
        (, start, end) = _fieldSpan(stateItemLeaf, start, end, SK_MESSAGE_QUEUE_FIELD, 2);
        bool found;
        (found, start, end) = _fieldSpan(stateItemLeaf, start, end, MESSAGE_KEY_MESSAGE_ID_FIELD, 0);
        if (!found) revert StateProofMissingMessageKey();
        (messageId,) = PB.decodeVarint(stateItemLeaf, start, end);
    }

    /// @dev The length-delimited field `fieldNumber` of `data`; empty when absent. Reverts per {_fieldSpan}.
    function _lengthDelimitedField(bytes memory data, uint64 fieldNumber) private pure returns (bytes memory) {
        (, uint256 start, uint256 end) = _fieldSpan(data, 0, data.length, fieldNumber, 2);
        return PB.copyBytes(data, start, end - start);
    }

    /// @dev Locates the single field `fieldNumber` in `data[pos:end]`. The value is
    ///      `data[valueStart:valueEnd]`: the body for a length-delimited field, the raw value bytes otherwise;
    ///      an empty span at 0 when absent. Reverts `ClprDuplicateWireField` when the field appears more than
    ///      once, and `ClprMalformedWireField` when its wire type is not `wireType`.
    function _fieldSpan(bytes memory data, uint256 pos, uint256 end, uint64 fieldNumber, uint8 wireType)
        private
        pure
        returns (bool found, uint256 valueStart, uint256 valueEnd)
    {
        while (pos < end) {
            (uint64 fieldNum, uint8 wt, uint256 next) = PB.decodeFieldKey(data, pos, end);
            if (fieldNum != fieldNumber) {
                pos = PB.skipField(data, next, wt, end);
                continue;
            }
            if (found) revert ClprTypes.ClprDuplicateWireField(fieldNum);
            if (wt != wireType) revert ClprTypes.ClprMalformedWireField(fieldNum);
            found = true;
            if (wt == 2) {
                (valueStart,, pos) = PB.decodeLengthDelimitedSpan(data, next, end);
            } else {
                valueStart = next;
                pos = PB.skipField(data, next, wt, end);
            }
            valueEnd = pos;
        }
    }

    /// @notice Read the first varint from `data` — used to get the `StateValue` oneof tag.
    /// @param data Protobuf-encoded `StateValue` bytes.
    /// @return tag The field number / wire-type packed varint (e.g. 482 for Channel).
    function readFirstVarintTag(bytes memory data) internal pure returns (uint64 tag) {
        uint256 pos;
        (tag, pos) = PB.decodeVarint(data, pos);
    }

    /// @notice Unwrap the length-delimited member of a `StateValue` oneof.
    /// @dev Returns the LEN-delimited field regardless of field number (fieldNum 60 for
    ///      Channel, 62 for MessageValue); the caller uses `readFirstVarintTag` to know which.
    ///      Reverts `ClprDuplicateWireField` when a second LEN-delimited field is present.
    /// @param stateValue Raw `StateValue` protobuf bytes.
    /// @return inner The embedded message bytes, or empty if none found.
    function unwrapStateValueField(bytes memory stateValue) internal pure returns (bytes memory inner) {
        uint256 pos;
        bool found;
        while (pos < stateValue.length) {
            uint64 fieldNum;
            uint8 wireType;
            (fieldNum, wireType, pos) = PB.decodeFieldKey(stateValue, pos);

            if (wireType == 2) {
                if (found) revert ClprTypes.ClprDuplicateWireField(fieldNum);
                found = true;
                (inner, pos) = PB.decodeLengthDelimited(stateValue, pos);
            } else {
                pos = PB.skipField(stateValue, pos, wireType);
            }
        }
    }

    // --- Inline protobuf decoders for state values --------------------------
    function _decodeMessageValueFromMemory(bytes memory data) private pure returns (ClprTypes.MessageValue memory mv) {
        uint256 pos;
        uint256 seen;
        while (pos < data.length) {
            uint64 fieldNum;
            uint8 wireType;
            (fieldNum, wireType, pos) = PB.decodeFieldKey(data, pos);

            if (fieldNum == 1 || fieldNum == 2) {
                // One bit per field number, so the literal is meant to be the shifted operand.
                // forge-lint: disable-next-line(incorrect-shift)
                uint256 bit = 1 << fieldNum;
                if (seen & bit != 0) revert ClprTypes.ClprDuplicateWireField(fieldNum);
                if (wireType != 2) revert ClprTypes.ClprMalformedWireField(fieldNum);
                seen |= bit;
                bytes memory val;
                (val, pos) = PB.decodeLengthDelimited(data, pos);
                if (fieldNum == 1) {
                    mv.payload = val;
                } else {
                    if (val.length != 32) revert ClprTypes.ClprMalformedWireField(fieldNum);
                    mv.runningHashAfterProcessing = _toBytes32(val);
                }
            } else {
                pos = PB.skipField(data, pos, wireType);
            }
        }
    }

    /// @dev The caller has checked that `b` is exactly 32 bytes.
    function _toBytes32(bytes memory b) private pure returns (bytes32 out) {
        assembly {
            out := mload(add(b, 32))
        }
    }
}
