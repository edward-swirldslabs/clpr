// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";

/// @notice `ClprBundleContent` decoder for the test-only verifiers that read `proofBytes` as an unproven
///         bundle content (`StubBundleContentVerifier`, `E2EVerifier`).
library BundleContentDecoder {
    /// @notice Decode a BundleContent proto encoded by `BundleContentEncoder.encodeBundleContent`. BundleContent has no
    ///         last-message fields, so a message-bearing bundle is taken to end at the sender's latest
    ///         message: `lastMessageId = nextMessageId - 1`, `lastMessageRunningHash = sentRunningHash`.
    function decodeBundleContent(bytes calldata data)
        internal
        pure
        returns (ClprTypes.QueueMetadata memory meta, bytes[] memory messagePayloads)
    {
        if (data.length == 0) return (meta, new bytes[](0));

        // First pass: count message payload fields for array sizing
        uint256 count = 0;
        uint256 pos = 0;
        while (pos < data.length) {
            uint64 fieldNum;
            uint8 wireType;
            (fieldNum, wireType, pos) = PB.decodeFieldKey(data, pos);
            if (fieldNum == 2) {
                count++;
                (, pos) = PB.decodeLengthDelimited(data, pos);
            } else if (fieldNum == 1) {
                (, pos) = PB.decodeLengthDelimited(data, pos);
            } else {
                revert ClprTypes.ClprUnknownWireField(fieldNum);
            }
        }

        // Second pass: decode
        messagePayloads = new bytes[](count);
        uint256 idx = 0;
        pos = 0;
        while (pos < data.length) {
            uint64 fieldNum;
            uint8 wireType;
            (fieldNum, wireType, pos) = PB.decodeFieldKey(data, pos);
            if (fieldNum == 1) {
                bytes memory metaBytes;
                (metaBytes, pos) = PB.decodeLengthDelimited(data, pos);
                uint256 mp = 0;
                while (mp < metaBytes.length) {
                    uint64 fn;
                    uint8 wt;
                    (fn, wt, mp) = PB.decodeFieldKey(metaBytes, mp);
                    if (fn == 1) {
                        (meta.nextMessageId, mp) = PB.decodeVarint(metaBytes, mp);
                    } else if (fn == 2) {
                        bytes memory h;
                        (h, mp) = PB.decodeLengthDelimited(metaBytes, mp);
                        // casting `h` to 'bytes32' is safe because the `h.length == 32` guard ensures exactly 32 bytes.
                        // forge-lint: disable-next-line(unsafe-typecast)
                        if (h.length == 32) meta.sentRunningHash = bytes32(h);
                    } else if (fn == 3) {
                        (meta.receivedMessageId, mp) = PB.decodeVarint(metaBytes, mp);
                    } else if (fn == 4) {
                        bytes memory h;
                        (h, mp) = PB.decodeLengthDelimited(metaBytes, mp);
                        // casting `h` to 'bytes32' is safe because the `h.length == 32` guard ensures exactly 32 bytes.
                        // forge-lint: disable-next-line(unsafe-typecast)
                        if (h.length == 32) meta.receivedRunningHash = bytes32(h);
                    } else if (fn == 5) {
                        uint64 s;
                        (s, mp) = PB.decodeVarint(metaBytes, mp);
                        // Bound-check before truncating to uint8: peer-supplied `s > 255` would
                        // truncate to a valid-looking uint8 and silently land on the wrong enum variant.
                        if (s > uint64(uint8(type(ClprTypes.ChannelStatus).max))) {
                            revert ClprTypes.ClprBundleVerificationFailed();
                        }
                        // casting to 'uint8' is safe because of the bound check above.
                        // forge-lint: disable-next-line(unsafe-typecast)
                        meta.state = ClprTypes.ChannelStatus(uint8(s));
                    } else if (fn == 7) {
                        (meta.endpointManifestVersion, mp) = PB.decodeVarint(metaBytes, mp);
                    } else {
                        revert ClprTypes.ClprUnknownWireField(fn);
                    }
                }
            } else {
                (messagePayloads[idx++], pos) = PB.decodeLengthDelimited(data, pos);
            }
        }
        if (messagePayloads.length > 0 && meta.nextMessageId > 0) {
            meta.lastMessageId = meta.nextMessageId - 1;
            meta.lastMessageRunningHash = meta.sentRunningHash;
        }
    }
}
