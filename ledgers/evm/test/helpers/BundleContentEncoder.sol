// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";

/// @notice `ClprBundleContent` encoder for tests and for the test-only verifiers that read `proofBytes` as an
///         unproven bundle content; the inverse of `BundleContentDecoder.decodeBundleContent`.
library BundleContentEncoder {
    /// @notice Encode a BundleContent proto: field 1 = QueueMetadata, field 2 = each message payload (repeated).
    function encodeBundleContent(ClprTypes.QueueMetadata memory meta, bytes[] memory messagePayloads)
        internal
        pure
        returns (bytes memory out)
    {
        bytes memory metaBytes = abi.encodePacked(
            PB.encodeVarintField(1, meta.nextMessageId),
            PB.encodeBytesField(2, abi.encodePacked(meta.sentRunningHash)),
            PB.encodeVarintField(3, meta.receivedMessageId),
            PB.encodeBytesField(4, abi.encodePacked(meta.receivedRunningHash)),
            PB.encodeVarintField(5, uint64(uint8(meta.state))),
            PB.encodeVarintField(7, meta.endpointManifestVersion)
        );
        bytes memory metaField = abi.encodePacked(PB.encodeFieldKey(1, 2), PB.encodeLengthDelimited(metaBytes));

        // Pre-encode each message field; accumulate total length for a single allocation.
        bytes[] memory msgFields = new bytes[](messagePayloads.length);
        uint256 total = metaField.length;
        for (uint256 i = 0; i < messagePayloads.length; i++) {
            msgFields[i] = abi.encodePacked(PB.encodeFieldKey(2, 2), PB.encodeLengthDelimited(messagePayloads[i]));
            total += msgFields[i].length;
        }

        // Single allocation + sequential copy; avoids O(N²) buffer growth.
        out = new bytes(total);
        uint256 pos = 0;
        _appendBytes(out, metaField, pos);
        pos += metaField.length;
        for (uint256 i = 0; i < msgFields.length; i++) {
            _appendBytes(out, msgFields[i], pos);
            pos += msgFields[i].length;
        }
    }

    /// @dev Copy `src` into `dst` starting at byte offset `at`, using 32-byte word stores.
    function _appendBytes(bytes memory dst, bytes memory src, uint256 at) private pure {
        assembly ("memory-safe") {
            let len := mload(src)
            let srcPtr := add(src, 32)
            let dstPtr := add(add(dst, 32), at)
            let end := add(dstPtr, len)
            for {} lt(dstPtr, end) {
                dstPtr := add(dstPtr, 32)
                srcPtr := add(srcPtr, 32)
            } { mstore(dstPtr, mload(srcPtr)) }
        }
    }
}
