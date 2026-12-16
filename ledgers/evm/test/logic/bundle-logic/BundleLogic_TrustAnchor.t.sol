// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {ClprTypes, ChannelStatusChanged} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {MockClprVerifier} from "@test/mocks/MockClprVerifier.sol";
import {MockClprApplication} from "@test/mocks/MockClprApplication.sol";
import {MockClprConnector} from "@test/mocks/MockClprConnector.sol";
import {BundleLib} from "@hiero-ledger/clpr/service/libraries/service/BundleLib.sol";
import {BundleLogicTestBase} from "@test/logic/bundle-logic/BundleLogicTestBase.sol";

contract BundleLogic_TrustAnchor is BundleLogicTestBase {
    MockClprApplication public app;

    function setUp() public override {
        super.setUp();
        app = new MockClprApplication();
        app.setResponse(hex"504F4E47"); // "PONG"
    }

    // ── Edge case - Trust anchor only progress

    function test_bundleProgress_trustAnchorOnly() public {
        // Submit bundle with no messages, no acks, no state change - only trust anchor
        bytes[] memory msgs = new bytes[](0);
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 1,
            sentRunningHash: bytes32(0),
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE, // same state
            endpointManifestVersion: 0,
            lastMessageId: 0,
            lastMessageRunningHash: bytes32(0)
        });
        verifier.setVerifyBundleResult(meta, msgs);
        verifier.setNewTrustAnchor(hex"ABCD1234"); // only progress is trust anchor
        _submitBundle(hex"00FF");

        // Should succeed (not revert with NoProgress)
        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
    }

    // ── Edge case - Invalid progress (no changes at all)

    function test_bundleProgress_noProgressAtAll_reverts() public {
        // Submit bundle with no messages, no acks, no state change, no trust anchor
        bytes[] memory msgs = new bytes[](0);
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 1,
            sentRunningHash: bytes32(0),
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE, // same state
            endpointManifestVersion: 0,
            lastMessageId: 0,
            lastMessageRunningHash: bytes32(0)
        });
        verifier.setVerifyBundleResult(meta, msgs);
        // No trust anchor advancement (verifier returns empty bytes by default)

        vm.expectRevert(BundleLib.NoProgress.selector);
        _submitBundle(hex"00FF");
    }

    // ── Trust anchor: finality-only bundle advances anchor in channel

    function test_finalityOnlyBundle_advancesTrustAnchor() public {
        bytes memory newAnchor = hex"CAFEBABE";
        bytes[] memory emptyMsgs = new bytes[](0);

        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 1,
            sentRunningHash: bytes32(0),
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 0,
            lastMessageRunningHash: bytes32(0)
        });
        verifier.setVerifyBundleResult(meta, emptyMsgs);
        verifier.setNewTrustAnchor(newAnchor);

        _submitBundle(hex"00");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.trustAnchor, newAnchor);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
    }

    function test_dataBundleWithTrustAnchorRotation_advancesAnchor() public {
        _registerTestConnector();

        bytes memory newAnchor = hex"DEADC0DE";
        bytes memory dataPayload =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"48454C4C4F");
        bytes[] memory msgs = new bytes[](1);
        msgs[0] = dataPayload;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(dataPayload)));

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
        verifier.setNewTrustAnchor(newAnchor);

        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.trustAnchor, newAnchor);
        assertEq(channel.receivedMessageId, 1);
    }

    // ── A verifier re-reporting the CURRENT anchor is not progress
    //
    // HintsVerifier returns keccak256(hintVk) on every WRAPS-settled proof as a cache hint, so
    // HieroVerifier reports the Channel's own anchor on each bundle. Counting that as progress let a
    // replayed, already-applied bundle through NoProgress and get mined.

    function test_bundleProgress_reportedCurrentAnchor_reverts() public {
        bytes memory anchor = hex"CAFEBABE";
        bytes[] memory emptyMsgs = new bytes[](0);
        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 1,
            sentRunningHash: bytes32(0),
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 0,
            lastMessageRunningHash: bytes32(0)
        });
        verifier.setVerifyBundleResult(meta, emptyMsgs);
        verifier.setNewTrustAnchor(anchor);
        _submitBundle(hex"00"); // rotation: progress
        assertEq(service.getChannel(channelId).trustAnchor, anchor);

        // The same bundle again: the verifier reports the anchor the Channel now holds.
        vm.expectRevert(BundleLib.NoProgress.selector);
        _submitBundle(hex"00");
    }

    function test_replayedDataBundle_reportedCurrentAnchor_reverts() public {
        _registerTestConnector();

        bytes memory anchor = hex"DEADC0DE";
        bytes memory dataPayload =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"48454C4C4F");
        bytes[] memory msgs = new bytes[](1);
        msgs[0] = dataPayload;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(dataPayload)));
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
        verifier.setNewTrustAnchor(anchor);
        _submitBundle(hex"00FF");
        assertEq(service.getChannel(channelId).receivedMessageId, 1);

        // Replaying the delivered bundle: message 1 is already received, and the anchor is unchanged.
        vm.expectRevert(BundleLib.NoProgress.selector);
        _submitBundle(hex"00FF");
    }

    function test_reportedCurrentAnchor_withProgress_keepsAnchorAndId() public {
        _registerTestConnector();

        // Rotate to an anchor with an id.
        bytes memory anchor = hex"A11C";
        bytes[] memory emptyMsgs = new bytes[](0);
        ClprTypes.QueueMetadata memory idle = ClprTypes.QueueMetadata({
            nextMessageId: 1,
            sentRunningHash: bytes32(0),
            receivedMessageId: 0,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 0,
            lastMessageRunningHash: bytes32(0)
        });
        verifier.setVerifyBundleResult(idle, emptyMsgs);
        verifier.setNewTrustAnchor(anchor);
        verifier.setNewTrustAnchorId(hex"1D");
        _submitBundle(hex"00");

        // A data bundle (real progress) re-reporting the same anchor with no id: the stored anchor
        // and id are left as they are, not rewritten.
        bytes memory dataPayload =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"48454C4C4F");
        bytes[] memory msgs = new bytes[](1);
        msgs[0] = dataPayload;
        bytes32 hash = sha256(abi.encodePacked(bytes32(0), sha256(dataPayload)));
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
        verifier.setNewTrustAnchorId(hex"");
        _submitBundle(hex"00FF");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.receivedMessageId, 1);
        assertEq(channel.trustAnchor, anchor);
        assertEq(channel.trustAnchorId, hex"1D");
    }

    // ── Authority-only result (HieroVerifier key-provenance chain): zero metadata, no payloads,
    // only a new anchor. It must advance the anchor without touching the queue state.

    function _deliverOneDataMessage() internal returns (bytes32 hash) {
        _registerTestConnector();
        bytes memory dataPayload =
            ClprProtobuf.encodeDataMessage(connectorId, abi.encodePacked(address(app)), hex"AA01BB02", hex"48454C4C4F");
        bytes[] memory msgs = new bytes[](1);
        msgs[0] = dataPayload;
        hash = sha256(abi.encodePacked(bytes32(0), sha256(dataPayload)));
        verifier.setVerifyBundleResult(
            ClprTypes.QueueMetadata({
                nextMessageId: 2,
                sentRunningHash: hash,
                receivedMessageId: 0,
                receivedRunningHash: bytes32(0),
                state: ClprTypes.ChannelStatus.ACTIVE,
                endpointManifestVersion: 0,
                lastMessageId: 1,
                lastMessageRunningHash: hash
            }),
            msgs
        );
        _submitBundle(hex"00FF");
        assertEq(service.getChannel(channelId).receivedMessageId, 1);
    }

    function test_authorityOnlyResult_advancesAnchor_keepsQueueState() public {
        bytes32 hash = _deliverOneDataMessage();
        ClprTypes.Channel memory before = service.getChannel(channelId);

        ClprTypes.QueueMetadata memory zero;
        verifier.setVerifyBundleResult(zero, new bytes[](0));
        verifier.setNewTrustAnchor(hex"5EC0");
        verifier.setNewTrustAnchorId(hex"5EC0");
        _submitBundle(hex"01");

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.trustAnchor, hex"5EC0");
        assertEq(channel.trustAnchorId, hex"5EC0");
        assertEq(channel.receivedMessageId, 1);
        assertEq(channel.receivedRunningHash, hash);
        assertEq(channel.ackedMessageId, before.ackedMessageId);
        assertEq(channel.nextMessageId, before.nextMessageId);
        assertEq(channel.lastConfigTimestamp, before.lastConfigTimestamp);
        assertEq(uint8(channel.status), uint8(before.status));

        // Replaying the same result re-reports the anchor the Channel now holds.
        vm.expectRevert(BundleLib.InvalidAuthorityOnlyResult.selector);
        _submitBundle(hex"01");
    }

    /// @dev Arms a valid authority-only result; each rejection test then breaks one requirement.
    function _armAuthorityOnly() internal {
        _deliverOneDataMessage();
        ClprTypes.QueueMetadata memory zero;
        verifier.setVerifyBundleResult(zero, new bytes[](0));
        verifier.setNewTrustAnchor(hex"5EC0");
        verifier.setNewTrustAnchorId(hex"5EC0");
    }

    function _expectAuthorityOnlyRejected() internal {
        vm.expectRevert(BundleLib.InvalidAuthorityOnlyResult.selector);
        _submitBundle(hex"01");
    }

    function test_authorityOnly_withPayloads_reverts() public {
        _armAuthorityOnly();
        ClprTypes.QueueMetadata memory zero;
        bytes[] memory msgs = new bytes[](1);
        msgs[0] = hex"AA";
        verifier.setVerifyBundleResult(zero, msgs);
        _expectAuthorityOnlyRejected();
    }

    function test_authorityOnly_nonZeroMetadataField_reverts() public {
        _armAuthorityOnly();
        ClprTypes.QueueMetadata memory meta;
        meta.receivedMessageId = 1;
        verifier.setVerifyBundleResult(meta, new bytes[](0));
        _expectAuthorityOnlyRejected();
    }

    function test_authorityOnly_withManifest_reverts() public {
        _armAuthorityOnly();
        verifier.setNewEndpointManifest(
            ClprTypes.ClprEndpointManifest({
                version: 2, serviceAddress: hex"AB", endpoints: new ClprTypes.Endpoint[](0)
            })
        );
        _expectAuthorityOnlyRejected();
    }

    function test_authorityOnly_emptyAnchorId_reverts() public {
        _armAuthorityOnly();
        verifier.setNewTrustAnchorId(hex"");
        _expectAuthorityOnlyRejected();
    }

    function test_authorityOnly_unchangedAnchor_reverts() public {
        _armAuthorityOnly();
        _submitBundle(hex"01"); // Channel now holds 0x5EC0; the same result re-reports it.
        _expectAuthorityOnlyRejected();
    }

    function test_authorityOnly_rejected_leavesChannelUntouched() public {
        _armAuthorityOnly();
        verifier.setNewTrustAnchorId(hex"");
        bytes memory before = abi.encode(service.getChannel(channelId));
        _expectAuthorityOnlyRejected();
        assertEq(abi.encode(service.getChannel(channelId)), before);
    }

    function test_authorityOnly_emitsBundleProcessedWithUnchangedCounters() public {
        _armAuthorityOnly();
        ClprTypes.Channel memory before = service.getChannel(channelId);
        vm.expectEmit(true, false, false, true, address(service));
        emit BundleLib.BundleProcessed(channelId, before.receivedMessageId, before.ackedMessageId, 0);
        _submitBundle(hex"01");
    }

    // A zero result without a successor anchor is an ordinary state result, rejected as on any
    // other empty or malformed bundle (test/e2e/tests/malformed.spec.ts relies on these errors).

    function test_zeroMetadata_withoutAnchor_revertsNoProgress() public {
        _armAuthorityOnly();
        verifier.setNewTrustAnchor(hex"");
        vm.expectRevert(BundleLib.NoProgress.selector);
        _submitBundle(hex"01");
    }

    function test_zeroMetadata_withManifest_withoutAnchor_revertsReplay() public {
        _armAuthorityOnly();
        verifier.setNewTrustAnchor(hex"");
        verifier.setNewEndpointManifest(
            ClprTypes.ClprEndpointManifest({
                version: 2, serviceAddress: hex"AB", endpoints: new ClprTypes.Endpoint[](0)
            })
        );
        vm.expectRevert(ClprTypes.ClprReplayDetected.selector);
        _submitBundle(hex"01");
    }

    /// @dev Status is forced through the Channel's packed slot (status byte at bit 160), as in
    ///      PeerEndpointManifest.t.sol; only the anchor and its ID may change in any live status.
    function test_authorityOnly_everyLiveStatus_onlyAnchorChanges() public {
        _deliverOneDataMessage();
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app)), hex"aabb");
        uint64 queuedId = service.getChannel(channelId).nextMessageId - 1;
        bytes memory queued = abi.encode(service.getMessage(channelId, queuedId));
        ClprTypes.QueueMetadata memory zero;
        verifier.setVerifyBundleResult(zero, new bytes[](0));

        bytes32 packedSlot = bytes32(uint256(keccak256(abi.encode(channelId, uint256(11)))) + 1);
        for (
            uint256 status = uint256(ClprTypes.ChannelStatus.ACTIVE);
            status <= uint256(ClprTypes.ChannelStatus.DRAINED);
            ++status
        ) {
            uint256 packed = uint256(vm.load(address(service), packedSlot));
            vm.store(address(service), packedSlot, bytes32((packed & ~(uint256(0xFF) << 160)) | (status << 160)));
            ClprTypes.Channel memory before = service.getChannel(channelId);
            assertEq(uint256(before.status), status);

            verifier.setNewTrustAnchor(abi.encode(status));
            verifier.setNewTrustAnchorId(abi.encode(status));
            _submitBundle(hex"01");

            ClprTypes.Channel memory channel = service.getChannel(channelId);
            assertEq(channel.trustAnchor, abi.encode(status));
            assertEq(channel.trustAnchorId, abi.encode(status));
            before.trustAnchor = channel.trustAnchor;
            before.trustAnchorId = channel.trustAnchorId;
            assertEq(abi.encode(channel), abi.encode(before));
            assertEq(abi.encode(service.getMessage(channelId, queuedId)), queued);
        }
    }

    receive() external payable override {}
}
