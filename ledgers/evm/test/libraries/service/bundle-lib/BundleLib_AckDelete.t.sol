// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprServiceStorageSlots, ClprStorageLayoutLib} from "@test/helpers/ClprServiceStorageSlots.sol";
import {BundleLibTestBase} from "@test/libraries/service/bundle-lib/BundleLibTestBase.sol";

/// @notice One ack for many queued replies is applied at once, and the acked entries are deleted over
///         several bundles.
contract BundleLib_AckDeleteTest is BundleLibTestBase {
    /// @dev Replies queued here: one per inbound DATA message.
    uint64 internal constant REPLIES = 600;
    /// @dev `defaultThrottles.maxMessagesPerBundle`.
    uint64 internal constant PER_BUNDLE = 100;

    bytes32 internal _inboundHash;
    uint64 internal _inboundCount;

    function setUp() public override {
        super.setUp();
        _registerTestConnector();
    }

    // ── helpers ────────────────────────────────────────────────────────────

    /// @dev Delivers `count` DATA messages in one bundle; the service queues one REPLY for each.
    function _deliverData(uint64 count, uint64 ackedByPeer) internal {
        bytes[] memory msgs = new bytes[](count);
        for (uint64 i = 0; i < count; i++) {
            msgs[i] = ClprProtobuf.encodeDataMessage(
                connectorId, abi.encodePacked(address(app)), hex"AA01BB02", abi.encodePacked(_inboundCount + i)
            );
            _inboundHash = sha256(abi.encodePacked(_inboundHash, sha256(msgs[i])));
        }
        _inboundCount += count;
        verifier.setVerifyBundleResult(_metadata(ackedByPeer, _inboundCount), msgs);
        service.submitBundle(channelId, hex"00FF");
    }

    /// @dev A bundle with no messages: only the peer's ack.
    function _deliverAck(uint64 ackedByPeer) internal {
        verifier.setVerifyBundleResult(_metadata(ackedByPeer, 0), new bytes[](0));
        service.submitBundle(channelId, hex"00FF");
    }

    function _metadata(uint64 ackedByPeer, uint64 lastMessageId)
        internal
        view
        returns (ClprTypes.QueueMetadata memory)
    {
        return ClprTypes.QueueMetadata({
            nextMessageId: _inboundCount + 1,
            sentRunningHash: _inboundHash,
            receivedMessageId: ackedByPeer,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: lastMessageId,
            lastMessageRunningHash: lastMessageId == 0 ? bytes32(0) : _inboundHash
        });
    }

    function _queueReplies() internal {
        for (uint64 i = 0; i < REPLIES / PER_BUNDLE; i++) {
            _deliverData(PER_BUNDLE, 0);
        }
        assertEq(service.getChannel(channelId).nextMessageId, REPLIES + 1, "one reply for each message");
    }

    function _deleteCursor() internal view returns (uint64) {
        bytes32 slot = ClprStorageLayoutLib.mapBytes32Slot(channelId, ClprServiceStorageSlots.ACKED_DELETE_CURSORS);
        return uint64(uint256(vm.load(address(service), slot)));
    }

    function _stored(uint64 id) internal returns (bool) {
        return service.getMessage(channelId, id).payload.length > 0;
    }

    // ── tests ──────────────────────────────────────────────────────────────

    function test_largeAck_isAppliedAtOnce_andDeletedInSteps() public {
        _queueReplies();

        _deliverAck(REPLIES);

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.ackedMessageId, REPLIES, "the ack number is applied at once");
        uint64 cursor = _deleteCursor();
        assertGt(cursor, 0, "the first bundle deletes a part");
        assertLt(cursor, REPLIES, "the first bundle does not delete all");
        assertFalse(_stored(1));
        assertFalse(_stored(cursor));
        assertTrue(_stored(cursor + 1), "the entry after the cursor is still stored");
        assertTrue(_stored(REPLIES));
    }

    function test_laterBundles_finishTheDelete() public {
        _queueReplies();
        _deliverAck(REPLIES);
        uint64 firstStep = _deleteCursor();

        // Each later bundle has one new message, so it makes progress, and it carries the same ack.
        uint256 bundles;
        while (_deleteCursor() < REPLIES) {
            _deliverData(1, REPLIES);
            bundles++;
            assertLe(bundles, REPLIES / firstStep, "each bundle deletes one more step");
        }

        for (uint64 id = 1; id <= REPLIES; id++) {
            assertFalse(_stored(id));
        }
        assertEq(service.getChannel(channelId).ackedMessageId, REPLIES);
        assertTrue(_stored(REPLIES + 1), "a reply that is not acked stays in the queue");
    }

    function test_smallAck_isDeletedInTheSameBundle() public {
        _deliverData(PER_BUNDLE, 0);

        _deliverAck(PER_BUNDLE);

        assertEq(_deleteCursor(), PER_BUNDLE);
        for (uint64 id = 1; id <= PER_BUNDLE; id++) {
            assertFalse(_stored(id));
        }
    }

    function test_ackedDataWithoutReply_isKept() public {
        // Outbound ids: 1 = DATA from this side, 2 = REPLY to the inbound message.
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app)), hex"01020304");
        _deliverData(1, 0);

        // The peer acks both, in a bundle that does not reach the end of its queue, so the DATA
        // message is still waiting for its reply.
        _inboundCount += 1;
        verifier.setVerifyBundleResult(_metadata(2, 0), new bytes[](0));
        _inboundCount -= 1;
        service.submitBundle(channelId, hex"00FF");

        assertEq(_deleteCursor(), 2);
        assertTrue(_stored(1), "an acked DATA message stays until its reply arrives");
        assertFalse(_stored(2), "the acked REPLY is deleted");
    }

    function test_replyCursor_movesPastAckedReplies() public {
        _deliverData(PER_BUNDLE, 0);
        assertEq(service.getChannel(channelId).nextExpectedReplyId, 1);

        _deliverAck(PER_BUNDLE);

        assertEq(
            service.getChannel(channelId).nextExpectedReplyId,
            PER_BUNDLE + 1,
            "acked ids with no live DATA are not scanned again"
        );
    }

    function test_replyCursor_movesInStepsForALargeAck() public {
        _queueReplies();

        _deliverAck(REPLIES);
        uint64 firstStep = service.getChannel(channelId).nextExpectedReplyId;
        assertGt(firstStep, 1, "the first bundle scans a part");
        assertLe(firstStep, REPLIES, "the first bundle does not scan all");

        uint256 bundles;
        while (service.getChannel(channelId).nextExpectedReplyId <= REPLIES) {
            _deliverData(1, REPLIES);
            bundles++;
            assertLe(bundles, REPLIES / (firstStep - 1), "each bundle scans one more step");
        }
    }

    function test_unrepliedData_afterTheFirstScanStep_pausesOnALaterBundle() public {
        _queueReplies();
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app)), hex"01020304");
        uint64 dataId = REPLIES + 1;

        _deliverAck(dataId);
        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(
            uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE), "the scan did not reach the DATA message"
        );
        assertLt(channel.nextExpectedReplyId, dataId);

        _deliverData(1, dataId);
        channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.PAUSED));
        assertLe(channel.nextExpectedReplyId, dataId, "the cursor does not pass a DATA message with no reply");
        assertTrue(_stored(dataId));
    }

    function test_largeAck_gasDoesNotGrowWithTheAckSize() public {
        _queueReplies();
        uint256 snapshot = vm.snapshotState();
        uint256 gasFor600 = _coldAckGas(REPLIES);

        vm.revertToState(snapshot);
        for (uint64 i = 0; i < REPLIES / PER_BUNDLE; i++) {
            _deliverData(PER_BUNDLE, 0);
        }
        uint256 gasFor1200 = _coldAckGas(2 * REPLIES);

        assertApproxEqRel(gasFor1200, gasFor600, 0.05e18, "the work for one ack has a limit");
    }

    function test_ackedControl_isDeleted() public {
        // Outbound ids: 1 = CONTROL with the new configuration, 2 = DATA.
        vm.warp(block.timestamp + 1);
        service.updateLedgerConfiguration(hex"1234", defaultThrottles, "", "");
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app)), hex"01020304");
        assertTrue(_stored(1));

        _inboundCount += 1;
        verifier.setVerifyBundleResult(_metadata(1, 0), new bytes[](0));
        _inboundCount -= 1;
        service.submitBundle(channelId, hex"00FF");

        assertEq(_deleteCursor(), 1);
        assertFalse(_stored(1), "the acked CONTROL is deleted");
        assertTrue(_stored(2));
    }

    function test_pausingBundle_deletesAckedReplies() public {
        // Outbound ids: 1 = REPLY to the inbound message, 2 = DATA from this side.
        _deliverData(1, 0);
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app)), hex"01020304");

        // The peer acks both at the end of its queue, with no reply for the DATA message.
        _deliverAck(2);

        assertEq(uint8(service.getChannel(channelId).status), uint8(ClprTypes.ChannelStatus.PAUSED));
        assertEq(_deleteCursor(), 2);
        assertFalse(_stored(1), "the acked REPLY is deleted");
        assertTrue(_stored(2), "the DATA message still waits for its reply");
    }

    function _coldAckGas(uint64 ackedByPeer) internal returns (uint256 used) {
        verifier.setVerifyBundleResult(_metadata(ackedByPeer, 0), new bytes[](0));
        vm.cool(address(service));
        uint256 before = gasleft();
        service.submitBundle(channelId, hex"00FF");
        used = before - gasleft();
        emit log_named_uint("submitBundle gas, cold storage, acked replies", ackedByPeer);
        emit log_named_uint("gas", used);
    }
}
