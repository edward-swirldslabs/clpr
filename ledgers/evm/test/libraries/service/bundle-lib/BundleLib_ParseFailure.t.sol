// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprProtobufHelpers} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {BundleLib} from "@hiero-ledger/clpr/service/libraries/service/BundleLib.sol";
import {MockClprVerifier} from "@test/mocks/MockClprVerifier.sol";
import {MockClprApplication} from "@test/mocks/MockClprApplication.sol";
import {MockClprConnector} from "@test/mocks/MockClprConnector.sol";
import {MockBundleDecodeHelper} from "@test/mocks/MockBundleDecodeHelper.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {ClprDeployHelper} from "@test/helpers/ClprDeployHelper.sol";
import {BundleLibTestBase} from "@test/libraries/service/bundle-lib/BundleLibTestBase.sol";
import {ClprTestBase} from "@test/helpers/ClprTestBase.sol";

contract BundleLib_ParseFailureTest is BundleLibTestBase {
    function _decodeStringError(bytes memory encodedError) internal pure returns (string memory) {
        // Skip the 4-byte selector and decode the remaining ABI-encoded string
        bytes memory errorDataWithoutSelector = new bytes(encodedError.length - 4);
        for (uint256 i = 0; i < errorDataWithoutSelector.length; i++) {
            errorDataWithoutSelector[i] = encodedError[i + 4];
        }
        (string memory result) = abi.decode(errorDataWithoutSelector, (string));
        return result;
    }

    function test_parseFailure_control_revertsEntireBundle() public {
        // 0x1A is a CONTROL tag (field 3, wire type 2). The body byte 0xFF sets the continuation
        // bit with no next byte, so the inner varint is truncated. decodeControlMessage reverts
        // TruncatedInput. A CONTROL message that does not parse must reject the whole bundle.
        bytes memory malformedControl = hex"1A01FF";

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = malformedControl;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(malformedControl)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(ClprProtobufHelpers.TruncatedInput.selector);
        service.submitBundle(channelId, hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(channel.receivedMessageId, 0, "inbound cursor must not advance on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no reply queued on a rejected bundle");
    }

    function test_parseFailure_control_unknownWireField_revertsEntireBundle() public {
        // ClprMessage(3) -> ControlMessage(1) -> ConfigUpdate(1) -> LedgerConfiguration{ field 99 }.
        bytes memory configMsg = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(99, 2), ClprProtobufHelpers.encodeLengthDelimited(hex"00")
        );
        bytes memory configUpdate = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(1, 2), ClprProtobufHelpers.encodeLengthDelimited(configMsg)
        );
        bytes memory controlMsg = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(1, 2), ClprProtobufHelpers.encodeLengthDelimited(configUpdate)
        );
        bytes memory badControl = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(3, 2), ClprProtobufHelpers.encodeLengthDelimited(controlMsg)
        );

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = badControl;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(badControl)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprUnknownWireField.selector, 99));
        service.submitBundle(channelId, hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no reply queued on a rejected bundle");
    }

    /// @dev A DATA message carrying a field number the protocol version does not define is a
    ///      protocol violation
    function test_parseFailure_data_unknownField_revertsEntireBundle() public {
        _registerTestConnector();

        // Well-formed DataMessage body (fields 1-4) plus an unknown field 99.
        bytes memory inner = abi.encodePacked(
            ClprProtobufHelpers.encodeBytesField(1, abi.encodePacked(connectorId)),
            ClprProtobufHelpers.encodeBytesField(2, abi.encodePacked(address(app))),
            ClprProtobufHelpers.encodeBytesField(3, hex"AA01BB02"),
            ClprProtobufHelpers.encodeBytesField(4, hex"FFEEDD"),
            ClprProtobufHelpers.encodeBytesField(99, hex"EE")
        );
        bytes memory badData = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(1, 2), ClprProtobufHelpers.encodeLengthDelimited(inner)
        );

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = badData;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(badData)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprUnknownWireField.selector, 99));
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no APPLICATION_ERROR reply for a protocol violation");
        assertEq(app.getMessageCallCount(), 0, "app must not observe the rejected DATA message");
    }

    /// @dev A malformed DATA envelope is a remote CLPR Service fault, not an application error:
    ///      the bundle reverts with the decoder's error and no APPLICATION_ERROR reply is queued.
    function test_parseFailure_data_malformedEnvelope_revertsEntireBundle() public {
        // 0x08 = (field_number=1 << 3) | wire_type=0 → passes getMessageType as DATA,
        // but decodeData() requires wire_type=2 (length-delimited), so it fails.
        bytes memory malformedData = hex"0800";

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = malformedData;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(malformedData)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprMalformedWireField.selector, 1));
        service.submitBundle(channelId, hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no APPLICATION_ERROR reply for a malformed envelope");
    }

    /// @dev A connector_id that is not 32 bytes is a malformed envelope, not an application error.
    function test_parseFailure_data_badConnectorIdLength_revertsEntireBundle() public {
        // DataMessage{ connector_id(1) = 1 byte } wrapped as ClprMessage.data (1).
        bytes memory body = hex"0a01aa";
        bytes memory malformedData = abi.encodePacked(hex"0a", uint8(body.length), body);

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = malformedData;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(malformedData)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprMalformedWireField.selector, 1));
        service.submitBundle(channelId, hex"00FF");

        assertEq(service.getChannel(channelId).nextMessageId, 1, "no reply queued on a rejected bundle");
    }

    // DATA: [good][fail][fail][good] — a malformed DATA envelope anywhere in the bundle
    // rejects it atomically, including the good DATA message dispatched before it.
    function test_parseFailure_data_middle2of4_revertsEntireBundle() public {
        _registerTestConnector();

        bytes memory good =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"48454C4C4F");
        // 0x08 = DATA tag with varint wire type — passes getMessageType, fails decodeData.
        bytes memory bad = hex"0800";

        bytes[] memory msgs = new bytes[](4);
        msgs[0] = good; // inbound msg 1 — would succeed
        msgs[1] = bad; // inbound msg 2 — malformed envelope
        msgs[2] = bad; // inbound msg 3 — malformed envelope
        msgs[3] = good; // inbound msg 4 — would succeed

        bytes32 h = bytes32(0);
        for (uint256 i = 0; i < 4; i++) {
            h = sha256(abi.encodePacked(h, sha256(msgs[i])));
        }

        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 5,
            sentRunningHash: h,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 4,
            lastMessageRunningHash: h
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprMalformedWireField.selector, 1));
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no replies queued on a rejected bundle");
        assertEq(app.getMessageCallCount(), 0, "app must not observe a rejected bundle's DATA messages");
    }

    // CONTROL: [DATA-good][CTRL-fail][CTRL-fail][DATA-good] — an unknown CONTROL oneof
    // variant anywhere in the bundle must reject the whole thing atomically, even though
    // DATA msg 1 dispatched (and would have queued a SUCCESS reply) before the bad CONTROL
    // was reached.
    function test_parseFailure_control_middle2of4_revertsEntireBundle() public {
        _registerTestConnector();

        bytes memory goodData =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"CCDDEE");
        // 0x1A = CONTROL tag (field 3, wire_type 2), length=1, one garbage byte — see
        // test_parseFailure_control_revertsEntireBundle for why this trips the oneof guard.
        bytes memory badCtrl = hex"1A01FF";

        bytes[] memory msgs = new bytes[](4);
        msgs[0] = goodData; // inbound msg 1 — DATA, would succeed
        msgs[1] = badCtrl; // inbound msg 2 — CONTROL, truncated (malformed)
        msgs[2] = badCtrl; // inbound msg 3 — CONTROL, truncated (malformed)
        msgs[3] = goodData; // inbound msg 4 — DATA, would succeed

        bytes32 h = bytes32(0);
        for (uint256 i = 0; i < 4; i++) {
            h = sha256(abi.encodePacked(h, sha256(msgs[i])));
        }

        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 5,
            sentRunningHash: h,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 4,
            lastMessageRunningHash: h
        });
        verifier.setVerifyBundleResult(meta, msgs);

        uint96 timestampBefore = service.getChannel(channelId).peerConfigTimestamp;

        vm.expectRevert(ClprProtobufHelpers.TruncatedInput.selector);
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        // Atomic rejection: DATA msg 1, which ran before the bad CONTROL was reached, must
        // not have taken effect either.
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no replies queued on a rejected bundle");
        assertEq(
            channel.peerConfigTimestamp, timestampBefore, "peerConfigTimestamp must not change on a rejected bundle"
        );
        assertEq(app.getMessageCallCount(), 0, "app must not observe a rejected bundle's DATA messages");
    }

    // Mixed: [CTRL-good][DATA-good][CTRL-fail][DATA-good] — a truncated CONTROL (msg 3) must
    // reject the whole bundle atomically, even though the earlier good CONTROL (msg 1) and
    // DATA (msg 2) would otherwise have taken effect on their own.
    function test_parseFailure_mixed_types_middle2of4_revertsEntireBundle() public {
        _registerTestConnector();

        uint64 newTimestamp = 5_000_000;
        bytes memory goodCtrl = ClprProtobuf.encodeControlMessage(_makeConfig(newTimestamp));
        bytes memory badCtrl = hex"1A01FF";
        bytes memory goodData =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"FFEEDD");

        bytes[] memory msgs = new bytes[](4);
        msgs[0] = goodCtrl; // inbound msg 1 — CONTROL, would succeed
        msgs[1] = goodData; // inbound msg 2 — DATA, would succeed
        msgs[2] = badCtrl; // inbound msg 3 — CONTROL, truncated (malformed)
        msgs[3] = goodData; // inbound msg 4 — DATA, would succeed

        bytes32 h = bytes32(0);
        for (uint256 i = 0; i < 4; i++) {
            h = sha256(abi.encodePacked(h, sha256(msgs[i])));
        }

        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 5,
            sentRunningHash: h,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 4,
            lastMessageRunningHash: h
        });
        verifier.setVerifyBundleResult(meta, msgs);

        uint96 timestampBefore = service.getChannel(channelId).peerConfigTimestamp;

        vm.expectRevert(ClprProtobufHelpers.TruncatedInput.selector);
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no replies queued on a rejected bundle");
        // The earlier successful CONTROL (msg 1) must not have applied either.
        assertEq(channel.peerConfigTimestamp, timestampBefore, "CONTROL config must not apply on a rejected bundle");
        assertEq(app.getMessageCallCount(), 0, "app must not observe a rejected bundle's DATA messages");
    }

    /// @dev A CONTROL message whose protocolVersion overflows uint32 is a malformed field, a protocol
    ///      violation: the whole bundle reverts with ClprMalformedWireField.
    function test_parseFailure_control_uint32Overflow_revertsEntireBundle() public {
        // ClprControlMessage carrying a LedgerConfiguration whose protocolVersion (field 1) exceeds
        // uint32 → decodeControl reverts ClprMalformedWireField(1) on the bound check.
        bytes memory configMsg = ClprProtobufHelpers.encodeVarintField(1, uint64(type(uint32).max) + 1);
        bytes memory configUpdate = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(1, 2), ClprProtobufHelpers.encodeLengthDelimited(configMsg)
        );
        bytes memory controlMsg = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(1, 2), ClprProtobufHelpers.encodeLengthDelimited(configUpdate)
        );
        bytes memory badControl = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(3, 2), ClprProtobufHelpers.encodeLengthDelimited(controlMsg)
        );

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = badControl;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(badControl)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprMalformedWireField.selector, 1));
        service.submitBundle(channelId, hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE), "ACTIVE after a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no reply queued on a rejected bundle");
    }

    /// @dev A CONTROL message whose Timestamp seconds is negative (int64 sign bit set) is an invalid
    ///      timestamp: the whole bundle reverts with ClprMalformedWireField(1).
    function test_parseFailure_control_negativeTimestampSeconds_revertsEntireBundle() public {
        // ClprControlMessage carrying a LedgerConfiguration whose protocolVersion (field 1) exceeds
        // uint32 → decodeControl reverts ClprMalformedWireField(1) on the bound check.
        bytes memory tsMsg = ClprProtobufHelpers.encodeVarintField(1, uint64(type(int64).max) + 1);
        bytes memory configMsg = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(4, 2), ClprProtobufHelpers.encodeLengthDelimited(tsMsg)
        );
        bytes memory configUpdate = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(1, 2), ClprProtobufHelpers.encodeLengthDelimited(configMsg)
        );
        bytes memory controlMsg = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(1, 2), ClprProtobufHelpers.encodeLengthDelimited(configUpdate)
        );
        bytes memory badControl = abi.encodePacked(
            ClprProtobufHelpers.encodeFieldKey(3, 2), ClprProtobufHelpers.encodeLengthDelimited(controlMsg)
        );

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = badControl;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(badControl)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprMalformedWireField.selector, 1));
        service.submitBundle(channelId, hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE), "ACTIVE after a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no reply queued on a rejected bundle");
    }

    // ── Unknown message type: protocol violation, whole-bundle rejection ──

    /// @dev 0x2a = (field_number=5 << 3) | wire_type=2 → not a ClprMessage oneof member (1-4).
    ///      An unrecognized discriminator from a same-version peer is a protocol violation, the
    ///      sender runs the wrong version or produces malformed output so the entire bundle is
    ///      rejected.
    function test_unknownMessageType_singleMessage_revertsEntireBundle() public {
        bytes memory unknownType = hex"2a00";

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = unknownType;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(unknownType)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprUnknownWireField.selector, 5));
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE), "channel state untouched");
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no replies queued on a rejected bundle");
    }

    /// @dev A payload carrying ClprMessagePayload field 4 (the former `redacted_message` variant) is an
    ///      unknown wire field: the whole bundle is rejected.
    function test_redactedMessage_rejectsBundle() public {
        // 0x22 = (field_number=4 << 3) | wire_type=2, empty body.
        bytes memory redacted = hex"2200";

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = redacted;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(redacted)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprUnknownWireField.selector, uint64(4)));
        service.submitBundle(channelId, hex"00FF");
    }

    function test_replyWithRemovedStatus_rejectsBundle() public {
        _registerTestConnector();
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app)), hex"0001");

        for (uint64 status = 4; status <= 5; status++) {
            bytes memory reply = abi.encodePacked(
                ClprProtobufHelpers.encodeFieldKey(2, 2),
                ClprProtobufHelpers.encodeLengthDelimited(
                    abi.encodePacked(
                        ClprProtobufHelpers.encodeVarintField(1, 1), ClprProtobufHelpers.encodeVarintField(2, status)
                    )
                )
            );
            bytes[] memory msgs = new bytes[](1);
            msgs[0] = reply;
            bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(reply)));
            verifier.setVerifyBundleResult(
                ClprTypes.QueueMetadata({
                    nextMessageId: 2,
                    sentRunningHash: hash,
                    receivedMessageId: 1,
                    receivedRunningHash: bytes32(0),
                    state: ClprTypes.ChannelStatus.ACTIVE,
                    endpointManifestVersion: 0,
                    lastMessageId: 1,
                    lastMessageRunningHash: hash
                }),
                msgs
            );

            vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprMalformedWireField.selector, 2));
            service.submitBundle(channelId, hex"00FF");
        }

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.ackedMessageId, 0, "the outbound DATA stays unacked");
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertGt(service.getMessage(channelId, 1).payload.length, 0, "the outbound DATA stays queued");
    }

    /// @dev An empty-payload message is unclassifiable (getMessageType has nothing to read). It is
    ///      a protocol violation distinct from an unknown discriminator, so the whole bundle is
    ///      rejected with the dedicated empty-payload error rather than ClprUnknownWireField.
    function test_emptyPayload_singleMessage_revertsEntireBundle() public {
        bytes memory emptyPayload = hex"";

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = emptyPayload;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(emptyPayload)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(ClprTypes.ClprBundleVerificationFailedEmptyPayload.selector);
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE), "channel state untouched");
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no replies queued on a rejected bundle");
    }

    /// @dev An unknown-type message between two good DATA messages rejects the ENTIRE bundle,
    ///      including the good messages dispatched before it (atomic rejection).
    function test_unknownMessageType_middleOf3_revertsEntireBundle() public {
        _registerTestConnector();

        bytes memory goodData1 =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"FFEEDD");
        bytes memory unknownType = hex"2a00"; // field 5 → unclassifiable
        bytes memory goodData2 =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"CC03DD04", hex"112233");

        bytes[] memory msgs = new bytes[](3);
        msgs[0] = goodData1; // inbound msg 1 — DATA, succeeds
        msgs[1] = unknownType; // inbound msg 2 — unknown type, rejects the bundle
        msgs[2] = goodData2; // inbound msg 3 — DATA, succeeds

        bytes32 h = bytes32(0);
        for (uint256 i = 0; i < 3; i++) {
            h = sha256(abi.encodePacked(h, sha256(msgs[i])));
        }

        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 4,
            sentRunningHash: h,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 3,
            lastMessageRunningHash: h
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprUnknownWireField.selector, 5));
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        // Atomic rejection: the good DATA messages dispatched before the unknown type must not
        // have taken effect either.
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no replies queued on a rejected bundle");
        assertEq(app.getMessageCallCount(), 0, "app must not observe a rejected bundle's DATA messages");
    }

    // ── Fix: unknown CONTROL oneof variant rejects the entire bundle ──

    /// @dev Per CLPR spec, an unrecognized `ClprControlMessage` oneof variant is a
    ///      protocol-level violation: the whole bundle MUST be rejected before any of its
    ///      messages take effect. `ClprProtobuf.decodeControlMessage` throws a dedicated
    ///      error for it — `ClprBundleVerificationFailedOneOfVariant`.
    ///
    ///      `_dispatchMessages` re-throws it out of its CONTROL try/catch, so it propagates
    ///      out of `submitBundle` and reverts the whole call.
    ///
    ///      Bundle: [DATA-good][DATA-good][CONTROL-unknown-variant][DATA-good]. DATA1/DATA2
    ///      dispatch (and would-be app calls / queued replies) before message 3 is reached,
    ///      but the revert must unwind them along with everything else in the bundle.
    function test_unknownControlOneOfVariant_revertsEntireBundle() public {
        _registerTestConnector();

        bytes memory data1 =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"D1D1D1");
        bytes memory data2 =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"D2D2D2");
        // ClprMessage field 3 (CONTROL), length 2, inner ClprControlMessage field 2 (not the
        // field-1 config_update oneof member) → decodeControlMessage reverts with
        // ClprBundleVerificationFailedOneOfVariant.
        bytes memory unknownControlVariant = hex"1A021000";
        bytes memory data4 =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"D4D4D4");

        bytes[] memory msgs = new bytes[](4);
        msgs[0] = data1;
        msgs[1] = data2;
        msgs[2] = unknownControlVariant;
        msgs[3] = data4;

        bytes32 h = bytes32(0);
        for (uint256 i = 0; i < 4; i++) {
            h = sha256(abi.encodePacked(h, sha256(msgs[i])));
        }

        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 5,
            sentRunningHash: h,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 4,
            lastMessageRunningHash: h
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(ClprTypes.ClprBundleVerificationFailedOneOfVariant.selector);
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        // Atomic rejection: DATA1/DATA2, which ran before the bad CONTROL was reached, must
        // not have taken effect either.
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.nextMessageId, 1, "no replies queued on a rejected bundle");
        assertEq(app.getMessageCallCount(), 0, "app must not observe a rejected bundle's DATA messages");
    }

    receive() external payable {}
}

// ── Decode failures that need MockBundleDecodeHelper ──────────────────────────

contract BundleProcessor_MockDecodeHelperTest is ClprTestBase {
    MockBundleDecodeHelper internal mockHelper;
    MockClprApplication internal app2;

    function setUp() public override {
        // Perform the standard base setup but replace the BundleDecodeHelper.
        mockHelper = new MockBundleDecodeHelper();

        signer = vm.addr(signerPk);

        // Deploy service with mock helper.
        ClprDeployHelper.Modules memory m = ClprDeployHelper.deployModules();
        m.bundleDecodeHelper = address(mockHelper);
        service = new ClprService(
            owner,
            1,
            "eip155:1337",
            m.channelLogic,
            m.messagingLogic,
            m.bundleLogic,
            m.connectorLogic,
            m.adminLogic,
            m.bundleDecodeHelper,
            address(0)
        );

        verifier = new MockClprVerifier();
        verifier.setVerifyConfigResult("eip155:1", hex"AABB", 1000);
        verifier.setPeerThrottles(defaultThrottles);
        connector = new MockClprConnector();

        _initializeAndEnable();

        ClprTypes.Endpoint[] memory seeds = new ClprTypes.Endpoint[](1);
        seeds[0] = _peerEndpointSeedEntry();
        verifier.setSeedEndpoints(seeds);

        _createActiveChannel();

        app2 = new MockClprApplication();
        app2.setResponse(hex"504F4E47");
    }

    // REPLY: [good][fail][fail][good] — a REPLY that fails to decode has no in-protocol
    // recovery (it can never be matched, so response ordering can never advance past it):
    // the ENTIRE bundle is rejected, including the good REPLYs around it.
    function test_parseFailure_reply_middle2of4_revertsEntireBundle() public {
        connectorId = ConnectorRegistrar.register(
            IClprService(address(service)),
            channelId,
            keccak256(abi.encodePacked("svc-test-connector")),
            address(connector),
            owner,
            0.5 ether
        );
        (bool ok,) = address(connector).call{value: 0.5 ether}("");
        require(ok, "fund connector");

        // Send 4 outbound DATA messages (IDs 1-4).
        vm.startPrank(address(app2));
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app2)), hex"0001");
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app2)), hex"0002");
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app2)), hex"0003");
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app2)), hex"0004");
        vm.stopPrank();
        // channel.nextMessageId == 5, channel.nextExpectedReplyId == 1

        // Build 4 valid REPLY payloads (all pass _checkResponseOrdering's direct decode).
        bytes memory rp1 = ClprProtobuf.encodeReplyMessage(1, ClprTypes.ReplyStatus.SUCCESS, hex"");
        bytes memory rp2 = ClprProtobuf.encodeReplyMessage(2, ClprTypes.ReplyStatus.SUCCESS, hex"");
        bytes memory rp3 = ClprProtobuf.encodeReplyMessage(3, ClprTypes.ReplyStatus.SUCCESS, hex"");
        bytes memory rp4 = ClprProtobuf.encodeReplyMessage(4, ClprTypes.ReplyStatus.SUCCESS, hex"");

        // Tell the mock to fail dispatch-level decode for REPLY messages 2 and 3.
        mockHelper.setReplyDecodeFails(rp2);
        mockHelper.setReplyDecodeFails(rp3);

        bytes[] memory msgs = new bytes[](4);
        msgs[0] = rp1;
        msgs[1] = rp2;
        msgs[2] = rp3;
        msgs[3] = rp4;

        bytes32 h = bytes32(0);
        for (uint256 i = 0; i < 4; i++) {
            h = sha256(abi.encodePacked(h, sha256(msgs[i])));
        }

        // Peer acks all 4 of our DATA messages.
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 5,
            sentRunningHash: h,
            receivedMessageId: 4,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 4,
            lastMessageRunningHash: h
        });
        verifier.setVerifyBundleResult(meta, msgs);

        vm.expectRevert(bytes("mock: REPLY decode failed"));
        service.submitBundle(channelId, hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE), "channel stays ACTIVE");
        // Atomic rejection: nothing in the bundle takes effect, not even the good REPLYs.
        assertEq(channel.receivedMessageId, 0, "no inbound progress on a rejected bundle");
        assertEq(channel.ackedMessageId, 0, "no ack progress on a rejected bundle");
        assertGt(service.getMessage(channelId, 1).payload.length, 0, "DATA slot 1 retained");
        assertGt(service.getMessage(channelId, 2).payload.length, 0, "DATA slot 2 retained");
        assertGt(service.getMessage(channelId, 3).payload.length, 0, "DATA slot 3 retained");
        assertGt(service.getMessage(channelId, 4).payload.length, 0, "DATA slot 4 retained");
        assertEq(app2.getResponseCallCount(), 0, "no responses delivered from a rejected bundle");
    }

    /// @dev Decoding `payload` costs 40M gas; a 30M-gas submission starves the decode sub-call while the
    ///      caller's remaining 1/64 could still finish the bundle.
    function _stageSingleInbound(bytes memory payload) internal {
        mockHelper.setDecodeGas(payload, 40_000_000);
        bytes[] memory msgs = new bytes[](1);
        msgs[0] = payload;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(payload)));
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: hash,
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: hash
        });
        verifier.setVerifyBundleResult(meta, msgs);
    }

    function test_decodeOutOfGas_data_revertsEntireBundle() public {
        _registerTestConnector();
        _stageSingleInbound(
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app2)), hex"AA01BB02", hex"CCDDEE")
        );

        vm.expectRevert(BundleLib.InsufficientGasForDecode.selector);
        service.submitBundle{gas: 30_000_000}(channelId, hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.receivedMessageId, 0, "message not consumed");
        assertEq(channel.nextMessageId, 1, "no APPLICATION_ERROR reply queued");

        // The same bundle with enough gas delivers the message.
        service.submitBundle(channelId, hex"00FF");
        assertEq(app2.getMessageCallCount(), 1, "app receives the message");
        ClprTypes.DecodedReply memory dr = ClprProtobuf.decodeReplyMessage(service.getMessage(channelId, 1).payload);
        assertEq(uint8(dr.status), uint8(ClprTypes.ReplyStatus.SUCCESS));
    }

    function test_decodeOutOfGas_control_revertsEntireBundle() public {
        ClprTypes.LedgerConfiguration memory config;
        config.protocolVersion = 1;
        config.nanosSinceEpoch = service.getChannel(channelId).peerConfigTimestamp + 1;
        config.throttles = defaultThrottles;
        config.throttles.maxGasPerMessage = defaultThrottles.maxGasPerMessage + 1;
        _stageSingleInbound(ClprProtobuf.encodeControlMessage(config));

        vm.expectRevert(BundleLib.InsufficientGasForDecode.selector);
        service.submitBundle{gas: 30_000_000}(channelId, hex"00FF");
        assertEq(service.getChannel(channelId).receivedMessageId, 0, "message not consumed");

        service.submitBundle(channelId, hex"00FF");
        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.peerConfigTimestamp, config.nanosSinceEpoch, "config update applied");
        assertEq(channel.peerThrottles.maxGasPerMessage, config.throttles.maxGasPerMessage);
    }

    receive() external payable {}
}
