// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {LogicModuleBase} from "@hiero-ledger/clpr/service/logic/base/LogicModuleBase.sol";
import {MockClprApplication} from "@test/mocks/MockClprApplication.sol";
import {OversizedReplyApplication} from "@test/security/OversizedReplyApplication.sol";
import {TwoLedgerTestBase} from "@test/security/TwoLedgerTestBase.sol";

/// @notice Attacks that try to turn a destination application's return value or revert reason into
///         a REPLY the channel cannot carry.
/// @dev A sends one DATA message to `targetApp` on B. B dispatches it and queues the application's
///      return value or revert reason as the REPLY payload. Whoever can send through a connector
///      chooses the target, so any application that echoes caller-controlled data, or reverts with
///      it, is enough. B bounds the REPLY by A's `maxMessagePayloadBytes`. A call whose response
///      does not fit is undone and answered with an `APPLICATION_ERROR` without data, so the
///      channel keeps delivering.
contract ReplyAttacksTest is TwoLedgerTestBase {
    /// @dev EIP-7825 (Osaka) caps a transaction's gas limit at 2^24.
    uint256 internal constant TX_GAS_CAP = 1 << 24;

    /// @dev Sends from A and receives the REPLY.
    MockClprApplication internal sourceApp;
    /// @dev The destination application on B.
    OversizedReplyApplication internal targetApp;

    function setUp() public override {
        super.setUp();
        sourceApp = new MockClprApplication();
        targetApp = new OversizedReplyApplication();
    }

    /// A REPLY at the peer's payload limit is delivered with the whole return value.
    ///
    /// The peer limits the encoded REPLY, so the largest return value it accepts is
    /// `maxMessagePayloadBytes` minus the REPLY envelope.
    /// @custom:matrix-row B14
    function test_replyAtThePeerLimit_isDelivered() public {
        uint256 limit = defaultThrottles.maxMessagePayloadBytes;
        uint256 largest = limit - _replyEnvelope(limit);
        (, uint64 replyId) = _deliverToTargetApp(largest, false);
        assertEq(peer.getMessage(channelId, replyId).payload.length, limit, "precondition: the REPLY is at the limit");
        assertEq(targetApp.lastCaller(), address(peer), "the application is called by B's ClprService");

        _armRelayBToA();
        service.submitBundle(channelId, PROOF);

        assertEq(sourceApp.getResponseCallCount(), 1, "the sender on A receives the REPLY");
        (,, uint8 status, bytes memory data) = sourceApp.responseCalls(0);
        assertEq(status, uint8(ClprTypes.ReplyStatus.SUCCESS), "as SUCCESS");
        assertEq(data.length, largest, "with the whole return value");
    }

    /// A return value one byte past the peer's limit becomes an `APPLICATION_ERROR` without data,
    /// and the channel keeps delivering.
    ///
    /// The call is undone with its state changes, so the APPLICATION_ERROR A receives is true:
    /// nothing happened on B.
    /// @custom:matrix-row B14
    function test_returnValuePastThePeerLimit_repliesAnErrorAndTheChannelKeepsDelivering() public {
        uint256 limit = defaultThrottles.maxMessagePayloadBytes;
        (, uint64 replyId) = _deliverToTargetApp(limit - _replyEnvelope(limit) + 1, false);

        _assertQueuedAsEmptyError(replyId);
        assertEq(targetApp.deliveries(), 0, "the application's state change on B is undone");
        _assertAReceivesTheErrorAndALaterMessage();
    }

    /// A revert reason past the peer's limit is handled the same way.
    /// @custom:matrix-row B14
    function test_revertReasonPastThePeerLimit_repliesAnErrorAndTheChannelKeepsDelivering() public {
        uint256 limit = defaultThrottles.maxMessagePayloadBytes;
        (, uint64 replyId) = _deliverToTargetApp(limit, true);

        _assertQueuedAsEmptyError(replyId);
        assertEq(targetApp.deliveries(), 0, "the revert rolls the application's state back");
        _assertAReceivesTheErrorAndALaterMessage();
    }

    /// B's own `maxMessagePayloadBytes` does not cap the REPLY: only the peer's limit does.
    /// @custom:matrix-row B14
    function test_localLimitBelowThePeers_doesNotCapTheReply() public {
        uint32 localLimit = 512;
        ClprTypes.Throttles memory t = defaultThrottles;
        t.maxMessagePayloadBytes = localLimit;
        vm.warp(block.timestamp + 10);
        peer.updateLedgerConfiguration(hex"1234", t, "", "");

        uint256 replySize = localLimit + 100;
        (, uint64 replyId) = _deliverToTargetApp(replySize, false);
        ClprTypes.DecodedReply memory reply =
            ClprProtobuf.decodeReplyMessage(peer.getMessage(channelId, replyId).payload);
        assertEq(uint8(reply.status), uint8(ClprTypes.ReplyStatus.SUCCESS), "B queues SUCCESS");
        assertEq(reply.messageReplyData.length, replySize, "with the whole response, past B's own limit");
        assertEq(targetApp.deliveries(), 1, "and the call's state change stands");

        _armRelayBToA();
        service.submitBundle(channelId, PROOF);
        assertEq(sourceApp.getResponseCallCount(), 1, "A receives the REPLY");
    }

    /// A REPLY over the receiver's own payload limit is accepted: the limit is enforced on DATA
    /// messages only, and the sender of a REPLY bounds it by the limit it last learned.
    ///
    /// A lowers its limit after B queued a REPLY sized for the old one. Rejecting it would stop
    /// the channel, since no bundle can skip a message.
    /// @custom:matrix-row B14
    function test_replyOverTheReceiversOwnLimit_isAccepted() public {
        (, uint64 replyId) = _deliverToTargetApp(800, false);
        ClprTypes.Throttles memory t = defaultThrottles;
        t.maxMessagePayloadBytes = 512;
        vm.warp(block.timestamp + 10);
        service.updateLedgerConfiguration(hex"1234", t, "", "");
        assertGt(peer.getMessage(channelId, replyId).payload.length, 512, "precondition: the REPLY is over A's limit");

        _armRelayBToA();
        service.submitBundle(channelId, PROOF);

        assertEq(service.getChannel(channelId).receivedMessageId, replyId, "A accepts the REPLY");
        (,, uint8 status, bytes memory data) = sourceApp.responseCalls(0);
        assertEq(status, uint8(ClprTypes.ReplyStatus.SUCCESS), "as SUCCESS");
        assertEq(data.length, 800, "with the whole response");
    }

    /// A CONTROL message over the receiver's payload limit is accepted. The limit does not apply to
    /// CONTROL messages, whose size depends on the sender's own configuration.
    /// @custom:matrix-row M4
    function test_configUpdateOverThePayloadLimit_isAccepted() public {
        vm.warp(block.timestamp + 10);
        peer.updateLedgerConfiguration(hex"1234", defaultThrottles, new bytes(2048), hex"01");
        uint64 laterId = peer.sendMessage(channelId, connectorId, abi.encodePacked(address(sourceApp)), "later");
        assertGt(
            peer.getMessage(channelId, laterId - 1).payload.length,
            defaultThrottles.maxMessagePayloadBytes,
            "precondition: B's ConfigUpdate is over A's limit"
        );

        _armRelayBToA();
        service.submitBundle(channelId, PROOF);

        assertEq(service.getChannel(channelId).receivedMessageId, laterId, "A accepts the ConfigUpdate and the DATA");
    }

    /// Only `ClprService` itself may run an application call through `invokeApplication`.
    /// @custom:matrix-row B14
    function test_invokeApplication_rejectsOtherCallers() public {
        bytes memory callData = abi.encodeCall(targetApp.onClprMessage, (channelId, "", ""));
        vm.expectRevert(LogicModuleBase.UnauthorizedCaller.selector);
        peer.invokeApplication(address(targetApp), 100_000, callData, 1, 1024);
        assertEq(targetApp.deliveries(), 0, "the application is not called");
    }

    /// A return value of 32 KiB, cheap for the application to produce, no longer makes the bundle
    /// that carries the DATA unprocessable.
    ///
    /// B does not copy a return past what the REPLY can carry, so the bundle costs about what a
    /// bundle with a small return costs, well inside an Osaka transaction.
    /// @custom:matrix-row B14
    function test_largeReturnValue_doesNotMakeTheInboundBundleUnprocessable() public {
        targetApp.configure(32 * 1024, false);
        _sendFromSourceApp("ping");
        _armRelay(service, peer, peerVerifier, service.getChannel(channelId).nextMessageId - 1);
        vm.txGasPrice(1 gwei);

        uint256 gasBefore = gasleft();
        (bool ok,) = address(peer).call{gas: TX_GAS_CAP}(abi.encodeCall(peer.submitBundle, (channelId, PROOF)));
        uint256 bundleGas = gasBefore - gasleft();
        emit log_named_uint("submitBundle gas", bundleGas);

        assertTrue(ok, "the bundle applies within the transaction gas cap");
        assertLt(bundleGas, 1_000_000 + defaultThrottles.maxGasPerMessage, "and costs about a small-return bundle");
        _assertQueuedAsEmptyError(peer.getChannel(channelId).nextMessageId - 1);
    }

    /// A peer that advertises a large payload limit lets one DATA message produce a REPLY B cannot
    /// afford to store. This asserts today's behaviour, a known gap.
    ///
    /// The REPLY is bounded by the peer's limit only, as the protocol specifies, and B stores it
    /// outside the application's gas budget. A raises its limit to 64 KiB and B learns it from A's
    /// ConfigUpdate; a 32 KiB return then fits the REPLY, and storing it does not fit an Osaka
    /// transaction, so the bundle carrying the DATA can never apply.
    /// @custom:matrix-row B14
    function test_largePeerLimit_makesTheInboundBundleUnprocessable() public {
        ClprTypes.Throttles memory t = defaultThrottles;
        t.maxMessagePayloadBytes = 64 * 1024;
        if (t.maxSyncBytes < t.maxMessagePayloadBytes) t.maxSyncBytes = t.maxMessagePayloadBytes;
        vm.warp(block.timestamp + 10);
        service.updateLedgerConfiguration(hex"1234", t, "", "");

        targetApp.configure(32 * 1024, false);
        _sendFromSourceApp("ping");
        _armRelay(service, peer, peerVerifier, service.getChannel(channelId).nextMessageId - 1);
        uint64 receivedBefore = peer.getChannel(channelId).receivedMessageId;
        vm.txGasPrice(1 gwei);

        (bool ok,) = address(peer).call{gas: TX_GAS_CAP}(abi.encodeCall(peer.submitBundle, (channelId, PROOF)));
        assertFalse(ok, "the bundle does not apply within the transaction gas cap");
        assertEq(peer.getChannel(channelId).receivedMessageId, receivedBefore, "B receives nothing");
    }

    /// A 32 KiB revert reason is handled like a 32 KiB return value: it is not copied, and the bundle
    /// stays inside an Osaka transaction.
    /// @custom:matrix-row B14
    function test_largeRevertReason_doesNotMakeTheInboundBundleUnprocessable() public {
        targetApp.configure(32 * 1024, true);
        _sendFromSourceApp("ping");
        _armRelay(service, peer, peerVerifier, service.getChannel(channelId).nextMessageId - 1);
        vm.txGasPrice(1 gwei);

        (bool ok,) = address(peer).call{gas: TX_GAS_CAP}(abi.encodeCall(peer.submitBundle, (channelId, PROOF)));
        assertTrue(ok, "the bundle applies within the transaction gas cap");
        _assertQueuedAsEmptyError(peer.getChannel(channelId).nextMessageId - 1);
    }

    /// An application cannot use `invokeApplication` to have B call another application: inside
    /// `onClprMessage` it is not B's ClprService, so the call is refused and its own call fails.
    /// @custom:matrix-row B14
    function test_invokeApplication_cannotBeReenteredByAnApplication() public {
        ReentrantInvoker invoker = new ReentrantInvoker(address(targetApp));
        vm.prank(address(sourceApp));
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(invoker)), "ping");
        _relayAToB();

        ClprTypes.DecodedReply memory reply = ClprProtobuf.decodeReplyMessage(
            peer.getMessage(channelId, peer.getChannel(channelId).nextMessageId - 1).payload
        );
        assertEq(uint8(reply.status), uint8(ClprTypes.ReplyStatus.APPLICATION_ERROR), "the invoker's call fails");
        assertEq(
            reply.messageReplyData,
            abi.encodeWithSelector(LogicModuleBase.UnauthorizedCaller.selector),
            "because B refuses the nested invocation"
        );
        assertEq(targetApp.deliveries(), 0, "and the other application is never called");
    }

    /// A DATA message over the receiver's own payload limit is still rejected: the limit is
    /// enforced on DATA messages.
    /// @custom:matrix-row M4
    function test_dataOverTheReceiversOwnLimit_isRejected() public {
        uint64 dataId = _sendFromSourceApp(new bytes(800));
        ClprTypes.Throttles memory t = defaultThrottles;
        t.maxMessagePayloadBytes = 512;
        vm.warp(block.timestamp + 10);
        peer.updateLedgerConfiguration(hex"1234", t, "", "");

        _armRelay(service, peer, peerVerifier, dataId);
        vm.expectRevert(ClprTypes.ClprPayloadTooLarge.selector);
        peer.submitBundle(channelId, PROOF);
    }

    /// A DATA message is held to the peer's payload limit by its encoded size, the size the peer
    /// measures.
    ///
    /// Data exactly at the limit is refused by `sendMessage`, because the envelope pushes the encoded
    /// payload past it. The largest data that fits once encoded is queued and accepted by B.
    /// @custom:matrix-row M4
    function test_dataIsLimitedByItsEncodedSize() public {
        uint256 limit = defaultThrottles.maxMessagePayloadBytes;
        vm.prank(address(sourceApp));
        vm.expectRevert(ClprTypes.ClprPayloadTooLarge.selector);
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(targetApp)), new bytes(limit));

        uint256 largest = limit - _dataEnvelope(limit);
        uint64 dataId = _sendFromSourceApp(new bytes(largest));
        assertEq(service.getMessage(channelId, dataId).payload.length, limit, "precondition: the DATA is at the limit");

        vm.prank(address(sourceApp));
        vm.expectRevert(ClprTypes.ClprPayloadTooLarge.selector);
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(targetApp)), new bytes(largest + 1));

        _relayAToB();
        assertEq(peer.getChannel(channelId).receivedMessageId, dataId, "B accepts the DATA");
    }

    // ── Helpers

    /// @dev Bytes a REPLY adds around its data. The id varint is one byte for every id these tests
    ///      produce.
    function _replyEnvelope(uint256 dataLength) internal pure returns (uint256) {
        return
            ClprProtobuf.encodeReplyMessage(1, ClprTypes.ReplyStatus.SUCCESS, new bytes(dataLength)).length - dataLength;
    }

    /// @dev Bytes a DATA message from `sourceApp` to `targetApp` adds around its data.
    function _dataEnvelope(uint256 dataLength) internal view returns (uint256) {
        return ClprProtobuf.encodeDataMessage(
            connectorId,
            abi.encodePacked(address(targetApp)),
            abi.encodePacked(address(sourceApp)),
            new bytes(dataLength)
        )
            .length - dataLength;
    }

    function _sendFromSourceApp(bytes memory data) internal returns (uint64 dataId) {
        vm.prank(address(sourceApp));
        dataId = service.sendMessage(channelId, connectorId, abi.encodePacked(address(targetApp)), data);
    }

    /// @dev A sends one DATA message to `targetApp`, which answers with `replySize` bytes; B
    ///      dispatches it and queues the REPLY.
    function _deliverToTargetApp(uint256 replySize, bool revertWithReply)
        internal
        returns (uint64 dataId, uint64 replyId)
    {
        targetApp.configure(replySize, revertWithReply);
        dataId = _sendFromSourceApp("ping");
        _relayAToB();
        replyId = peer.getChannel(channelId).nextMessageId - 1;
    }

    function _assertQueuedAsEmptyError(uint64 replyId) internal {
        ClprTypes.DecodedReply memory reply =
            ClprProtobuf.decodeReplyMessage(peer.getMessage(channelId, replyId).payload);
        assertEq(uint8(reply.status), uint8(ClprTypes.ReplyStatus.APPLICATION_ERROR), "B queues APPLICATION_ERROR");
        assertEq(reply.messageReplyData.length, 0, "without data");
    }

    /// @dev Queues a DATA message of B's own behind the REPLY and shows A takes both in one bundle.
    function _assertAReceivesTheErrorAndALaterMessage() internal {
        uint64 laterId = peer.sendMessage(channelId, connectorId, abi.encodePacked(address(sourceApp)), "later");

        _armRelayBToA();
        service.submitBundle(channelId, PROOF);

        assertEq(service.getChannel(channelId).receivedMessageId, laterId, "A receives past the REPLY");
        assertEq(sourceApp.getResponseCallCount(), 1, "the sender on A learns the outcome");
        (,, uint8 status, bytes memory data) = sourceApp.responseCalls(0);
        assertEq(status, uint8(ClprTypes.ReplyStatus.APPLICATION_ERROR), "as APPLICATION_ERROR");
        assertEq(data.length, 0, "without data");
        assertEq(sourceApp.getMessageCallCount(), 1, "and the later DATA message is dispatched");
        assertEq(
            uint8(service.getChannel(channelId).status),
            uint8(ClprTypes.ChannelStatus.ACTIVE),
            "the channel stays ACTIVE"
        );
    }
}

/// @notice An application that, while it handles a message, asks the service that called it to
///         invoke another application.
contract ReentrantInvoker {
    address internal immutable victim;

    constructor(address victim_) {
        victim = victim_;
    }

    function onClprMessage(bytes32 channelId, bytes calldata, bytes calldata) external returns (bytes memory) {
        bytes memory callData = abi.encodeWithSignature("onClprMessage(bytes32,bytes,bytes)", channelId, "", "");
        return ClprService(payable(msg.sender)).invokeApplication(victim, 100_000, callData, 1, 1024);
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external {}
}
