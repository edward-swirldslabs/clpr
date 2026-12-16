// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";

/// @title ClprProtobuf
/// @notice Encodes/decodes CLPR message payloads in protobuf wire format.
/// @dev Handles only the specific CLPR message schemas, not general protobuf.
///      Wire format matches Hiero's clpr_message.proto definitions exactly.
library ClprProtobuf {
    // Per-message schemas for {_checkField}, as bitmaps by field number: bit n marks field n as defined,
    // bit `VARINT_SHIFT + n` marks it as a varint. Every other defined field is length-delimited. Field numbers at or
    // above `VARINT_SHIFT` cannot be defined and always revert as unknown.
    uint256 private constant VARINT_SHIFT = 128;
    uint256 private constant DATA_SCHEMA = (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4);
    uint256 private constant REPLY_SCHEMA = (1 << 1) | (1 << 2) | (1 << 3) | (((1 << 1) | (1 << 2)) << VARINT_SHIFT);
    uint256 private constant CONFIG_SCHEMA =
        (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 7) | (1 << 8) | ((1 << 1) << VARINT_SHIFT);
    uint256 private constant TIMESTAMP_SCHEMA = (1 << 1) | (1 << 2) | (((1 << 1) | (1 << 2)) << VARINT_SHIFT);
    /// @dev Fields 1-7, all varints.
    uint256 private constant THROTTLES_SCHEMA = ((1 << 8) - 2) | (((1 << 8) - 2) << VARINT_SHIFT);
    uint256 private constant MANIFEST_SCHEMA = (1 << 1) | (1 << 2) | (1 << 3) | ((1 << 1) << VARINT_SHIFT);
    uint256 private constant ENDPOINT_SCHEMA = (1 << 1) | (1 << 2) | (1 << 3);
    uint256 private constant SERVICE_ENDPOINT_SCHEMA = (1 << 1) | (1 << 2) | ((1 << 2) << VARINT_SHIFT);
    /// @dev Fields 1-23.
    uint256 private constant CHANNEL_SCHEMA =
        ((1 << 24) - 2) | (((1 << 7) | (1 << 8) | (1 << 9) | (1 << 11) | (1 << 20) | (1 << 22)) << VARINT_SHIFT);

    /// @notice Infer the CLPR message type from the first protobuf field tag in `payload`.
    /// @param payload Encoded CLPR message bytes (must be non-empty).
    /// @return The `MessageType` discriminator.
    function getMessageType(bytes memory payload) internal pure returns (ClprTypes.MessageType) {
        if (payload.length == 0) revert ClprTypes.ClprBundleVerificationFailedEmptyPayload();
        (bool known, ClprTypes.MessageType msgType) = tryGetMessageType(payload);
        if (!known) {
            (uint64 tag,,) = PB.decodeFieldKey(payload, 0);
            revert ClprTypes.ClprUnknownWireField(tag);
        }
        return msgType;
    }

    /// @notice Non-reverting variant of {getMessageType} for untrusted bundle payloads.
    /// @dev Returns `known = false` for an empty payload or an unrecognized field tag instead of
    ///      reverting, for callers that only need to pick out one message type. The underlying
    ///      varint decode cannot revert, so these two are the only failure modes.
    /// @param payload Encoded CLPR message bytes.
    /// @return known True if `payload` carries a recognized CLPR message tag (field 1/2/3).
    /// @return msgType The decoded discriminator; only meaningful when `known` is true.
    function tryGetMessageType(bytes memory payload) internal pure returns (bool known, ClprTypes.MessageType msgType) {
        if (payload.length == 0) return (false, ClprTypes.MessageType.DATA);
        (uint64 fieldNumber,,) = PB.decodeFieldKey(payload, 0);
        if (fieldNumber == 1) return (true, ClprTypes.MessageType.DATA);
        if (fieldNumber == 2) return (true, ClprTypes.MessageType.REPLY);
        if (fieldNumber == 3) return (true, ClprTypes.MessageType.CONTROL);
        return (false, ClprTypes.MessageType.DATA);
    }

    /// @notice Encode a DATA message as `ClprMessage { data: DataMessage { ... } }`.
    /// @param connectorId Connector identifier (32-byte keccak); serialized as a 32-byte protobuf
    ///        bytes field, so the wire format is unchanged from the previous dynamic-`bytes` form.
    /// @param targetApplication ABI-encoded target application address on the peer.
    /// @param sender ABI-encoded msg.sender set by the router (cannot be spoofed).
    /// @param messageData Opaque payload for the peer application.
    /// @return Encoded protobuf bytes.
    function encodeDataMessage(
        bytes32 connectorId,
        bytes memory targetApplication,
        bytes memory sender,
        bytes memory messageData
    ) internal pure returns (bytes memory) {
        bytes memory innerMsg = abi.encodePacked(
            PB.encodeBytesField(1, abi.encodePacked(connectorId)),
            PB.encodeBytesField(2, targetApplication),
            PB.encodeBytesField(3, sender),
            PB.encodeBytesField(4, messageData)
        );
        return _encodeMessageField(1, innerMsg);
    }

    /// @notice Encode a REPLY message as `ClprMessage { reply: ReplyMessage { ... } }`.
    /// @param messageId The original DATA message id this is a reply to.
    /// @param status Outcome of the original message dispatch.
    /// @param replyData Optional application-level response bytes.
    /// @return Encoded protobuf bytes.
    function encodeReplyMessage(uint64 messageId, ClprTypes.ReplyStatus status, bytes memory replyData)
        internal
        pure
        returns (bytes memory)
    {
        bytes memory innerReply = abi.encodePacked(
            PB.encodeVarintField(1, messageId),
            PB.encodeVarintField(2, uint64(uint8(status))),
            PB.encodeBytesField(3, replyData)
        );
        return _encodeMessageField(2, innerReply);
    }

    /// @notice Encode a CONTROL message wrapping a `ClprLedgerConfiguration` update.
    /// @dev Wire format: `ClprMessage { control: ControlMessage { config_update: ClprLedgerConfiguration } }`.
    /// @param config The current ledger configuration to broadcast to the peer.
    /// @return Encoded protobuf bytes.
    function encodeControlMessage(ClprTypes.LedgerConfiguration memory config) internal pure returns (bytes memory) {
        // Encode Timestamp submessage: split nanosSinceEpoch into seconds (field 1) and nanos (field 2).
        uint96 ns = config.nanosSinceEpoch;
        // Bound the seconds component before truncating: uint96 / 1e9 can exceed uint64 max
        // (uint96 max ≈ 7.9e28 → seconds max ≈ 7.9e19; uint64 max ≈ 1.84e19).
        uint256 secondsValue = uint256(ns) / 1_000_000_000;
        if (secondsValue > type(uint64).max) revert ClprTypes.ClprInvalidConfiguration();
        // casting to 'uint64' is safe because of the bound check above.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 tsSeconds = uint64(secondsValue);
        // casting to 'uint32' is safe because `ns % 1_000_000_000` is in [0, 1e9), which fits in uint32 (max ~4.29e9).
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 tsNanos = uint32(ns % 1_000_000_000);
        bytes memory tsMsg = abi.encodePacked(PB.encodeVarintField(1, tsSeconds), PB.encodeVarintField(2, tsNanos));
        bytes memory throttlesMsg = _encodeThrottles(config.throttles);
        bytes memory configMsg = abi.encodePacked(
            PB.encodeVarintField(1, uint64(config.protocolVersion)),
            PB.encodeBytesField(2, bytes(config.chainId)),
            PB.encodeBytesField(3, config.serviceAddress),
            _encodeMessageField(4, tsMsg),
            _encodeMessageField(5, throttlesMsg),
            PB.encodeBytesField(7, config.trustAnchor),
            PB.encodeBytesField(8, config.trustAnchorId)
        );
        bytes memory configUpdate = _encodeMessageField(1, configMsg);
        bytes memory controlMsg = _encodeMessageField(1, configUpdate);
        return _encodeMessageField(3, controlMsg);
    }

    /// @dev A length-delimited submessage field, written even when `body` is empty: unlike
    ///      `PB.encodeBytesField`, presence of a message field is significant on the wire.
    function _encodeMessageField(uint64 fieldNum, bytes memory body) private pure returns (bytes memory) {
        return abi.encodePacked(PB.encodeFieldKey(fieldNum, 2), PB.encodeLengthDelimited(body));
    }

    function _encodeThrottles(ClprTypes.Throttles memory t) private pure returns (bytes memory) {
        return abi.encodePacked(
            PB.encodeVarintField(1, t.maxMessagesPerBundle),
            PB.encodeVarintField(2, t.maxMessagePayloadBytes),
            PB.encodeVarintField(3, t.maxGasPerMessage),
            PB.encodeVarintField(4, t.maxQueueDepth),
            PB.encodeVarintField(5, t.maxSyncBytes),
            PB.encodeVarintField(6, uint64(t.maxLocalEndpoints)),
            PB.encodeVarintField(7, uint64(t.maxPeerEndpoints))
        );
    }

    /// @dev Encode one `ClprEndpoint` submessage body (no outer field key). Fields:
    ///      service_endpoint=1 (nested ServiceEndpoint{ip=1, port=2}), tls_certificate=2,
    ///      account_id=3.
    function _encodeEndpointBody(ClprTypes.Endpoint memory ep) private pure returns (bytes memory) {
        bytes memory svcEpMsg =
            abi.encodePacked(PB.encodeBytesField(1, bytes(ep.ipAddress)), PB.encodeVarintField(2, uint64(ep.port)));
        return abi.encodePacked(
            _encodeMessageField(1, svcEpMsg),
            PB.encodeBytesField(2, ep.tlsCertificate),
            PB.encodeBytesField(3, ep.accountId)
        );
    }

    /// @notice Encode a `ClprEndpointManifest`: version=1 (varint), service_address=2 (bytes),
    ///         endpoints=3 (repeated ClprEndpoint).
    function encodeEndpointManifest(ClprTypes.ClprEndpointManifest memory m) internal pure returns (bytes memory out) {
        out = abi.encodePacked(PB.encodeVarintField(1, m.version), PB.encodeBytesField(2, m.serviceAddress));
        for (uint256 i = 0; i < m.endpoints.length; i++) {
            out = abi.encodePacked(out, _encodeMessageField(3, _encodeEndpointBody(m.endpoints[i])));
        }
    }

    /// @notice Decode a `ClprEndpointManifest` (as produced by {encodeEndpointManifest}).
    /// @dev Reverts per {_checkField} on an unknown field, a repeated version or service_address, or a
    ///      wrong wire type, here and in each endpoint.
    function decodeEndpointManifest(bytes memory data) internal pure returns (ClprTypes.ClprEndpointManifest memory m) {
        // Every field is at least two bytes (key + value or length), which bounds the endpoint count.
        // The array is allocated uninitialised at that bound and shrunk to the decoded count afterwards.
        uint256 maxEndpoints = data.length / 2;
        ClprTypes.Endpoint[] memory eps;
        assembly ("memory-safe") {
            eps := mload(0x40)
            mstore(eps, maxEndpoints)
            mstore(0x40, add(eps, shl(5, add(maxEndpoints, 1))))
        }
        uint256 pos;
        uint256 epIdx;
        uint256 seen;
        while (pos < data.length) {
            (uint64 fieldNum, uint8 wireType, uint256 next) = PB.decodeFieldKey(data, pos);
            seen = _checkField(seen, fieldNum, wireType, MANIFEST_SCHEMA);
            if (fieldNum == 1) {
                (m.version, pos) = PB.decodeVarint(data, next);
            } else if (fieldNum == 2) {
                (m.serviceAddress, pos) = PB.decodeLengthDelimited(data, next);
            } else {
                // endpoints is repeated: clear its bit so the next occurrence is not a duplicate.
                seen ^= 1 << 3;
                uint256 epStart;
                (epStart,, pos) = PB.decodeLengthDelimitedSpan(data, next, data.length);
                eps[epIdx++] = _decodeEndpoint(data, epStart, pos);
            }
        }
        assembly ("memory-safe") {
            mstore(eps, epIdx)
        }
        m.endpoints = eps;
    }

    /// @notice Decode a DATA message encoded by `encodeDataMessage`.
    /// @dev Reverts per {_checkField} on an unknown, duplicate, or wrong-wire-type field, and
    ///      `ClprMalformedWireField(1)` when connector_id is not 32 bytes.
    /// @param payload Full `ClprMessage` bytes; must hold only outer field 1 (the `DataMessage`).
    function decodeDataMessage(bytes memory payload)
        internal
        pure
        returns (ClprTypes.DecodedDataMessage memory result)
    {
        (uint256 pos, uint256 end) = _soleFieldSpan(payload, 0, payload.length, 1);
        uint256 seen;
        while (pos < end) {
            (uint64 fieldNum, uint8 wireType, uint256 next) = PB.decodeFieldKey(payload, pos, end);
            seen = _checkField(seen, fieldNum, wireType, DATA_SCHEMA);
            if (fieldNum == 1) {
                // connectorId is a fixed 32-byte keccak id; reject any other length rather than
                // truncate or pad it.
                (result.connectorId, pos) = _bytes32Field(payload, next, end, 1);
            } else if (fieldNum == 2) {
                (result.targetApplication, pos) = PB.decodeLengthDelimited(payload, next, end);
            } else if (fieldNum == 3) {
                (result.sender, pos) = PB.decodeLengthDelimited(payload, next, end);
            } else {
                (result.messageData, pos) = PB.decodeLengthDelimited(payload, next, end);
            }
        }
    }

    /// @notice Decode a REPLY message encoded by `encodeReplyMessage`.
    /// @dev Reverts per {_checkField} on an unknown, duplicate, or wrong-wire-type field, and
    ///      `ClprMalformedWireField(2)` when status is outside `ReplyStatus`.
    /// @param payload Full `ClprMessage` bytes; must hold only outer field 2 (the `ReplyMessage`).
    function decodeReplyMessage(bytes memory payload) internal pure returns (ClprTypes.DecodedReply memory result) {
        (uint256 pos, uint256 end) = _soleFieldSpan(payload, 0, payload.length, 2);
        uint256 seen;
        while (pos < end) {
            (uint64 fieldNum, uint8 wireType, uint256 next) = PB.decodeFieldKey(payload, pos, end);
            seen = _checkField(seen, fieldNum, wireType, REPLY_SCHEMA);
            // REPLY_SCHEMA pins fields 1 and 2 to varint, so only reply data (3) arrives length-delimited.
            if (wireType == 2) {
                (result.messageReplyData, pos) = PB.decodeLengthDelimited(payload, next, end);
            } else {
                uint64 v;
                (v, pos) = PB.decodeVarint(payload, next, end);
                if (fieldNum == 1) result.messageId = v;
                else result.status = _toReplyStatus(v);
            }
        }
    }

    /// @notice Decode a CONTROL message encoded by `encodeControlMessage`.
    /// @dev Reverts `ClprBundleVerificationFailedOneOfVariant` when the control oneof is not config_update,
    ///      and per {_soleFieldSpan} when any wrapper layer holds anything besides its one field.
    /// @param payload Full `ClprMessage` bytes; must hold only outer field 3 (the `ControlMessage`).
    function decodeControlMessage(bytes memory payload) internal pure returns (ClprTypes.DecodedControl memory result) {
        // ClprMessage.control (3) → ClprControlMessage.config_update (1) → ClprConfigUpdate.configuration (1).
        (uint256 start, uint256 end) = _soleFieldSpan(payload, 0, payload.length, 3);
        (uint64 ctrlField,,) = PB.decodeFieldKey(payload, start, end);
        if (ctrlField != 1) revert ClprTypes.ClprBundleVerificationFailedOneOfVariant();
        (start, end) = _soleFieldSpan(payload, start, end, 1);
        (start, end) = _soleFieldSpan(payload, start, end, 1);
        result.config = _decodeLedgerConfiguration(payload, start, end);
    }

    /// @notice Decode a `ClprLedgerConfiguration` message body.
    /// @dev Reverts per {_checkField} on an unknown, duplicate, or wrong-wire-type field, including inside
    ///      the Timestamp and throttles submessages; `ClprMalformedWireField(2)` when Timestamp nanos is
    ///      >= 1e9, or when protocol_version or a uint32 throttle exceeds uint32.
    function decodeLedgerConfiguration(bytes memory configMsg)
        internal
        pure
        returns (ClprTypes.LedgerConfiguration memory)
    {
        return _decodeLedgerConfiguration(configMsg, 0, configMsg.length);
    }

    /// @dev {decodeLedgerConfiguration} over `data[pos:end]`, read in place.
    function _decodeLedgerConfiguration(bytes memory data, uint256 pos, uint256 end)
        private
        pure
        returns (ClprTypes.LedgerConfiguration memory config)
    {
        uint256 seen;
        while (pos < end) {
            (uint64 fieldNum, uint8 wireType, uint256 next) = PB.decodeFieldKey(data, pos, end);
            seen = _checkField(seen, fieldNum, wireType, CONFIG_SCHEMA);
            if (fieldNum == 1) {
                uint64 v;
                (v, pos) = PB.decodeVarint(data, next, end);
                config.protocolVersion = _toUint32(v, 1);
            } else if (fieldNum == 4) {
                uint256 tsPos;
                (tsPos,, pos) = PB.decodeLengthDelimitedSpan(data, next, end);
                config.nanosSinceEpoch = _decodeTimestamp(data, tsPos, pos);
            } else if (fieldNum == 5) {
                uint256 tStart;
                (tStart,, pos) = PB.decodeLengthDelimitedSpan(data, next, end);
                config.throttles = _decodeThrottles(data, tStart, pos);
            } else {
                bytes memory b;
                (b, pos) = PB.decodeLengthDelimited(data, next, end);
                if (fieldNum == 2) config.chainId = string(b);
                else if (fieldNum == 3) config.serviceAddress = b;
                else if (fieldNum == 7) config.trustAnchor = b;
                else config.trustAnchorId = b;
            }
        }
    }

    /// @dev Decodes `Timestamp { int64 seconds = 1; int32 nanos = 2 }` at `data[pos:end]` into nanoseconds.
    ///      Reverts `ClprMalformedWireField(2)` when nanos is >= 1e9, which would alias another
    ///      (seconds, nanos) pair onto the same instant; the error carries Timestamp.nanos's field number.
    function _decodeTimestamp(bytes memory data, uint256 pos, uint256 end) private pure returns (uint96) {
        uint64[8] memory v = _decodeVarints(data, pos, end, TIMESTAMP_SCHEMA);
        // `seconds` is an int64 on the wire; a set sign bit is a negative value.
        if (v[1] > uint64(type(int64).max)) revert ClprTypes.ClprMalformedWireField(1);
        if (v[2] >= 1_000_000_000) revert ClprTypes.ClprMalformedWireField(2);
        return uint96(v[1]) * 1_000_000_000 + uint96(v[2]);
    }

    function _decodeThrottles(bytes memory data, uint256 pos, uint256 end)
        private
        pure
        returns (ClprTypes.Throttles memory t)
    {
        uint64[8] memory v = _decodeVarints(data, pos, end, THROTTLES_SCHEMA);
        t.maxMessagesPerBundle = _toUint32(v[1], 1);
        t.maxMessagePayloadBytes = v[2];
        t.maxGasPerMessage = v[3];
        t.maxQueueDepth = _toUint32(v[4], 4);
        t.maxSyncBytes = v[5];
        t.maxLocalEndpoints = _toUint32(v[6], 6);
        t.maxPeerEndpoints = _toUint32(v[7], 7);
    }

    /// @dev Decodes an all-varint submessage at `data[pos:end]` into `v[fieldNumber]`. `schema` must
    ///      define only varint fields below 8.
    function _decodeVarints(bytes memory data, uint256 pos, uint256 end, uint256 schema)
        private
        pure
        returns (uint64[8] memory v)
    {
        uint256 seen;
        while (pos < end) {
            (uint64 fn, uint8 wt, uint256 next) = PB.decodeFieldKey(data, pos, end);
            seen = _checkField(seen, fn, wt, schema);
            uint64 val;
            (val, pos) = PB.decodeVarint(data, next, end);
            // `_checkField` has already limited `fn` to the schema's fields, all below 8.
            assembly ("memory-safe") {
                mstore(add(v, shl(5, fn)), val)
            }
        }
    }

    /// @dev Decodes the `ClprEndpoint` at `data[pos:end]` in place.
    function _decodeEndpoint(bytes memory data, uint256 pos, uint256 end)
        private
        pure
        returns (ClprTypes.Endpoint memory ep)
    {
        // ClprEndpoint: service_endpoint=1 (nested ServiceEndpoint LEN), tls_certificate=2,
        //               account_id=3.
        // ServiceEndpoint: ip=1, port=2
        uint256 seen;
        while (pos < end) {
            (uint64 fieldNumber, uint8 wireType, uint256 next) = PB.decodeFieldKey(data, pos, end);
            seen = _checkField(seen, fieldNumber, wireType, ENDPOINT_SCHEMA);
            if (fieldNumber == 1) {
                uint256 svcPos;
                (svcPos,, pos) = PB.decodeLengthDelimitedSpan(data, next, end);
                uint256 svcSeen;
                while (svcPos < pos) {
                    (uint64 sfn, uint8 swt, uint256 svcNext) = PB.decodeFieldKey(data, svcPos, pos);
                    svcSeen = _checkField(svcSeen, sfn, swt, SERVICE_ENDPOINT_SCHEMA);
                    if (sfn == 1) {
                        bytes memory b;
                        (b, svcPos) = PB.decodeLengthDelimited(data, svcNext, pos);
                        ep.ipAddress = string(b);
                    } else {
                        uint64 v;
                        (v, svcPos) = PB.decodeVarint(data, svcNext, pos);
                        ep.port = _toUint32(v, 2);
                    }
                }
            } else {
                bytes memory b;
                (b, pos) = PB.decodeLengthDelimited(data, next, end);
                if (fieldNumber == 2) ep.tlsCertificate = b;
                else ep.accountId = b;
            }
        }
    }

    /// @notice Decode a `ClprChannel` (proven state-item value) from memory bytes.
    /// @dev    Wire layout: `services/state/clpr/clpr_channel.proto`,
    ///         fields 1-23. Decodes only what the bundle verifier needs — channel_id (1), service_address (3),
    ///         status (7), next/acked/received message id (8, 9, 11), sent/received running hash (10, 12),
    ///         endpoint_manifest_version (20) — and skips the rest without copying their bodies.
    ///         Reverts per {_checkField} on an unknown, duplicate, or wrong-wire-type field, and
    ///         `ClprMalformedWireField` when status is outside `ChannelStatus` or channel_id or a running
    ///         hash is not 32 bytes.
    function decodeChannelFromMemory(bytes memory data) internal pure returns (ClprTypes.Channel memory channel) {
        uint256 pos;
        uint256 seen;
        while (pos < data.length) {
            (uint64 fieldNum, uint8 wireType, uint256 next) = PB.decodeFieldKey(data, pos);
            seen = _checkField(seen, fieldNum, wireType, CHANNEL_SCHEMA);

            if (wireType == 0) {
                uint64 v;
                (v, pos) = PB.decodeVarint(data, next);

                if (fieldNum == 7) {
                    if (v > uint64(uint8(type(ClprTypes.ChannelStatus).max))) {
                        revert ClprTypes.ClprMalformedWireField(7);
                    }
                    // forge-lint: disable-next-line(unsafe-typecast)
                    channel.status = ClprTypes.ChannelStatus(uint8(v));
                } else if (fieldNum == 8) {
                    channel.nextMessageId = v;
                } else if (fieldNum == 9) {
                    channel.ackedMessageId = v;
                } else if (fieldNum == 11) {
                    channel.receivedMessageId = v;
                } else if (fieldNum == 20) {
                    channel.endpointManifestVersion = v;
                }
            } else {
                if (fieldNum == 1) {
                    (channel.channelId, pos) = _bytes32Field(data, next, data.length, fieldNum);
                } else if (fieldNum == 3) {
                    (channel.peerServiceAddress, pos) = PB.decodeLengthDelimited(data, next);
                } else if (fieldNum == 10) {
                    (channel.sentRunningHash, pos) = _bytes32Field(data, next, data.length, fieldNum);
                } else if (fieldNum == 12) {
                    (channel.receivedRunningHash, pos) = _bytes32Field(data, next, data.length, fieldNum);
                } else {
                    pos = PB.skipField(data, next, wireType);
                }
            }
        }
    }

    /// @dev Narrows field `fieldNum`'s decoded varint, reverting `ClprMalformedWireField` if it does not fit.
    function _toUint32(uint64 v, uint64 fieldNum) private pure returns (uint32) {
        if (v > type(uint32).max) revert ClprTypes.ClprMalformedWireField(fieldNum);
        // casting to 'uint32' is safe because of the bound check above.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32(v);
    }

    /// @dev Validates one field key against a message schema (see the `*_SCHEMA` constants) and returns
    ///      `seen` with the field recorded. Reverts `ClprUnknownWireField` for a field the schema does not
    ///      define, `ClprDuplicateWireField` for a second occurrence, and `ClprMalformedWireField` for a
    ///      wire type other than the schema's.
    function _checkField(uint256 seen, uint256 fieldNum, uint256 wireType, uint256 schema)
        private
        pure
        returns (uint256)
    {
        uint256 bit = fieldNum < VARINT_SHIFT ? uint256(1) << fieldNum : 0;
        // forge-lint: disable-next-line(unsafe-typecast)
        if (schema & bit == 0) revert ClprTypes.ClprUnknownWireField(uint64(fieldNum));
        // forge-lint: disable-next-line(unsafe-typecast)
        if (seen & bit != 0) revert ClprTypes.ClprDuplicateWireField(uint64(fieldNum));
        if (wireType != ((schema >> VARINT_SHIFT) & bit != 0 ? 0 : 2)) {
            // forge-lint: disable-next-line(unsafe-typecast)
            revert ClprTypes.ClprMalformedWireField(uint64(fieldNum));
        }
        return seen | bit;
    }

    /// @dev Reads a oneof wrapper in place: `data[start:end]` must be exactly the length-delimited field
    ///      `expectedField`, whose body is returned as `data[bodyStart:bodyEnd]`. Reverts
    ///      `ClprUnknownWireField` for any other field number, `ClprMalformedWireField` if it is not
    ///      length-delimited, and `ClprDuplicateWireField` (carrying the trailing key's field number) for
    ///      any bytes after it.
    function _soleFieldSpan(bytes memory data, uint256 start, uint256 end, uint64 expectedField)
        private
        pure
        returns (uint256 bodyStart, uint256 bodyEnd)
    {
        (uint64 fieldNum, uint8 wireType, uint256 pos) = PB.decodeFieldKey(data, start, end);
        if (fieldNum != expectedField) revert ClprTypes.ClprUnknownWireField(fieldNum);
        if (wireType != 2) revert ClprTypes.ClprMalformedWireField(fieldNum);
        uint256 length;
        (bodyStart, length, pos) = PB.decodeLengthDelimitedSpan(data, pos, end);
        if (pos != end) {
            (uint64 trailing,,) = PB.decodeFieldKey(data, pos, end);
            revert ClprTypes.ClprDuplicateWireField(trailing);
        }
        bodyEnd = pos;
    }

    /// @dev Narrows a decoded status varint, reverting `ClprMalformedWireField(2)` outside `ReplyStatus`.
    function _toReplyStatus(uint64 v) private pure returns (ClprTypes.ReplyStatus) {
        if (v > uint8(type(ClprTypes.ReplyStatus).max)) revert ClprTypes.ClprMalformedWireField(2);
        // casting to 'uint8' is safe because of the bound check above.
        // forge-lint: disable-next-line(unsafe-typecast)
        return ClprTypes.ReplyStatus(uint8(v));
    }

    /// @dev Reads the 32-byte length-delimited value at `pos` without copying it.
    function _bytes32Field(bytes memory data, uint256 pos, uint256 end, uint64 fieldNum)
        private
        pure
        returns (bytes32 out, uint256 next)
    {
        uint256 start;
        uint256 length;
        (start, length, next) = PB.decodeLengthDelimitedSpan(data, pos, end);
        if (length != 32) revert ClprTypes.ClprMalformedWireField(fieldNum);
        assembly ("memory-safe") {
            out := mload(add(add(data, 32), start))
        }
    }
}
