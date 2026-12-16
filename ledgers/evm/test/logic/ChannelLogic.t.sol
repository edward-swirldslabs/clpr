// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Vm} from "forge-std/Vm.sol";
import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {ClprServiceStorage} from "@hiero-ledger/clpr/service/ClprServiceStorage.sol";
import {ClprTypes, ChannelStatusChanged} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {MockClprVerifier} from "@test/mocks/MockClprVerifier.sol";
import {ReentrantConfigVerifier} from "@test/mocks/ReentrantConfigVerifier.sol";
import {ClprServiceTestBase} from "@test/helpers/ClprServiceTestBase.sol";

contract ClprService_Channel is ClprServiceTestBase {
    // ── createChannel ─────────────────────────────────────────────────────

    function test_createChannel() public {
        // Channel already opened in setUp().
        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.channelId, channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(channel.nextMessageId, 1);
        assertEq(channel.ackedMessageId, 0);
        assertEq(channel.receivedMessageId, 0);
        assertEq(channel.verifier, address(verifier));
        assertEq(keccak256(bytes(channel.chainId)), keccak256(bytes(MOCK_PEER_CHAIN_ID)));
        assertEq(channel.peerServiceAddress, MOCK_PEER_SERVICE_ADDRESS);
    }

    function test_createChannel_storesSalt() public {
        assertEq(service.getChannel(channelId).salt, testingSalt);
    }

    function test_createChannel_emitsChannelCompletedAndActive() public {
        bytes32 salt = bytes32(uint256(7));
        bytes32 id = _deriveTestChannelId(salt);

        vm.expectEmit(true, false, false, true, address(service));
        emit ClprServiceStorage.ChannelCompleted(
            id, MOCK_PEER_CHAIN_ID, MOCK_PEER_SERVICE_ADDRESS, address(verifier), keccak256(address(verifier).code)
        );
        vm.expectEmit(true, false, false, true, address(service));
        emit ChannelStatusChanged(id, ClprTypes.ChannelStatus.ACTIVE);
        service.createChannel(id, salt, address(verifier), TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_createChannel_isPermissionless() public {
        bytes32 salt = bytes32(uint256(8));
        bytes32 id = _deriveTestChannelId(salt);

        vm.prank(address(0xBEEF01));
        service.createChannel(id, salt, address(verifier), TEST_PEER_VERIFIER, hex"0001", "");

        assertEq(uint8(service.getChannel(id).status), uint8(ClprTypes.ChannelStatus.ACTIVE));
    }

    function test_createChannel_revert_alreadyExists() public {
        vm.expectRevert(ClprTypes.ClprChannelAlreadyExists.selector);
        service.createChannel(channelId, testingSalt, address(verifier), TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_createChannel_revert_invalidVerifier() public {
        address eoa = address(0xDEAD);
        bytes32 id = _deriveTestChannelId(eoa, bytes32(uint256(4)));

        vm.expectRevert(ClprTypes.ClprInvalidVerifierContract.selector);
        service.createChannel(id, bytes32(uint256(4)), eoa, TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_createChannel_revert_nonVerifierContract() public {
        bytes32 id = _deriveTestChannelId(address(this), bytes32(uint256(5)));

        // A deployed contract without verifyConfig and without a fallback reverts with empty data.
        vm.expectRevert(ClprTypes.ClprInvalidVerifierContract.selector);
        service.createChannel(id, bytes32(uint256(5)), address(this), TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_createChannel_revert_invalidChannelId_saltMismatch() public {
        bytes32 id = _deriveTestChannelId(bytes32(0));

        vm.expectRevert(ClprTypes.ClprInvalidChannelId.selector);
        service.createChannel(id, bytes32(uint256(1)), address(verifier), TEST_PEER_VERIFIER, hex"0001", "");
    }

    /// @dev The id pins the local verifier: an id derived for one verifier cannot be opened with
    ///      another, even one returning the same peer configuration.
    function test_createChannel_revert_invalidChannelId_otherLocalVerifier() public {
        MockClprVerifier other = _mockVerifier(MOCK_PEER_CHAIN_ID, MOCK_PEER_SERVICE_ADDRESS);
        bytes32 salt = bytes32(uint256(9));
        bytes32 id = _deriveTestChannelId(salt);

        vm.expectRevert(ClprTypes.ClprInvalidChannelId.selector);
        service.createChannel(id, salt, address(other), TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_createChannel_revert_invalidChannelId_otherPeerVerifier() public {
        bytes32 salt = bytes32(uint256(10));
        bytes32 id = _deriveTestChannelId(salt);

        vm.expectRevert(ClprTypes.ClprInvalidChannelId.selector);
        service.createChannel(id, salt, address(verifier), abi.encodePacked(address(0xFEE02)), hex"0001", "");
    }

    /// @dev The peer chain id and service address come from verifyConfig, not from the caller.
    function test_createChannel_revert_invalidChannelId_provenPeerServiceDiffers() public {
        bytes32 salt = bytes32(uint256(11));
        bytes32 id = _deriveTestChannelId(salt);
        verifier.setVerifyConfigResult(MOCK_PEER_CHAIN_ID, hex"CCDD", 1000);

        vm.expectRevert(ClprTypes.ClprInvalidChannelId.selector);
        service.createChannel(id, salt, address(verifier), TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_createChannel_revert_emptyProvenPeerChainId() public {
        verifier.setVerifyConfigResult("", MOCK_PEER_SERVICE_ADDRESS, 1000);

        vm.expectRevert(ClprTypes.ClprInvalidChainId.selector);
        service.createChannel(keccak256("any"), bytes32(0), address(verifier), TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_createChannel_revert_tooManyChannels() public {
        service.updateEconomicConfiguration(_econWithMaxChannels(1));
        bytes32 salt = bytes32(uint256(12));
        bytes32 id = _deriveTestChannelId(salt);

        vm.expectRevert(ClprTypes.ClprTooManyChannels.selector);
        service.createChannel(id, salt, address(verifier), TEST_PEER_VERIFIER, hex"0001", "");
    }

    /// @dev peerThrottles is populated at createChannel from the verifier's verifyConfig return value.
    function test_createChannel_populatesPeerThrottles() public {
        uint64 expectedPeerPayload = 512;
        defaultThrottles.maxMessagesPerBundle = 50;
        defaultThrottles.maxMessagePayloadBytes = expectedPeerPayload;
        verifier.setPeerThrottles(defaultThrottles);

        bytes32 freshId = _openExtraChannel(bytes32(uint256(300)));

        ClprTypes.Channel memory channel = service.getChannel(freshId);
        assertEq(
            channel.peerThrottles.maxMessagePayloadBytes,
            expectedPeerPayload,
            "peerThrottles.maxMessagePayloadBytes must equal verifier-supplied value"
        );
        assertEq(
            channel.peerThrottles.maxMessagesPerBundle,
            50,
            "peerThrottles.maxMessagesPerBundle must equal verifier-supplied value"
        );
    }

    /// @dev Trust anchor is sourced from the verifier, not the caller.
    function test_createChannel_initialTrustAnchorFromVerifier() public {
        bytes memory verifierAnchor = hex"DEADBEEF1234";
        verifier.setInitialTrustAnchor(verifierAnchor);

        bytes32 freshId = _openExtraChannel(bytes32(uint256(201)));

        ClprTypes.Channel memory channel = service.getChannel(freshId);
        assertEq(channel.trustAnchor, verifierAnchor, "trustAnchor must equal the value returned by the verifier");
    }

    function test_createChannel_revert_peerThrottles_zeroGasPerMessage() public {
        defaultThrottles.maxGasPerMessage = 0;
        verifier.setPeerThrottles(defaultThrottles);
        bytes32 salt = bytes32(uint256(300));
        bytes32 id = _deriveTestChannelId(salt);

        vm.expectRevert(ClprTypes.ClprInvalidConfiguration.selector);
        service.createChannel(id, salt, address(verifier), TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_createChannel_revert_peerThrottles_zeroSyncBytes() public {
        defaultThrottles.maxSyncBytes = 0;
        verifier.setPeerThrottles(defaultThrottles);
        bytes32 salt = bytes32(uint256(301));
        bytes32 id = _deriveTestChannelId(salt);

        vm.expectRevert(ClprTypes.ClprInvalidConfiguration.selector);
        service.createChannel(id, salt, address(verifier), TEST_PEER_VERIFIER, hex"0001", "");
    }

    function test_channelCount_incrementsOnOpen() public {
        assertEq(service.channelCount(), 1);
        _openExtraChannel(bytes32(uint256(13)));
        assertEq(service.channelCount(), 2);
    }

    // ── Both ledgers open the same id ───────────────────────────────────

    /// @dev Two services, each verifying the other with its own verifier, derive and open the same id.
    function test_createChannel_sameIdOnBothLedgers() public {
        (ClprService peer, MockClprVerifier localVerifier, MockClprVerifier peerVerifier) = _peerPair("eip155:1");
        bytes32 salt = bytes32(uint256(14));

        bytes32 localId = service.deriveChannelId(
            "eip155:1",
            abi.encodePacked(address(peer)),
            address(localVerifier),
            abi.encodePacked(address(peerVerifier)),
            salt
        );
        bytes32 peerId = peer.deriveChannelId(
            "eip155:1337",
            abi.encodePacked(address(service)),
            address(peerVerifier),
            abi.encodePacked(address(localVerifier)),
            salt
        );
        assertEq(localId, peerId, "both ledgers must derive the same channel id");

        service.createChannel(
            localId, salt, address(localVerifier), abi.encodePacked(address(peerVerifier)), hex"0001", ""
        );
        peer.createChannel(peerId, salt, address(peerVerifier), abi.encodePacked(address(localVerifier)), hex"0001", "");

        assertEq(uint8(service.getChannel(localId).status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(uint8(peer.getChannel(peerId).status), uint8(ClprTypes.ChannelStatus.ACTIVE));
    }

    /// @dev Both services on one chain: the order falls through to the service address.
    function test_deriveChannelId_symmetric_sameChain() public {
        (ClprService peer, MockClprVerifier localVerifier, MockClprVerifier peerVerifier) = _peerPair("eip155:1337");

        assertEq(
            service.deriveChannelId(
                "eip155:1337",
                abi.encodePacked(address(peer)),
                address(localVerifier),
                abi.encodePacked(address(peerVerifier)),
                bytes32(0)
            ),
            peer.deriveChannelId(
                "eip155:1337",
                abi.encodePacked(address(service)),
                address(peerVerifier),
                abi.encodePacked(address(localVerifier)),
                bytes32(0)
            )
        );
    }

    // ── deriveChannelId: exact preimage ─────────────────────────────────

    function test_deriveChannelId_matchesFormula() public {
        bytes32 salt = bytes32(uint256(42));
        bytes32[3] memory local = [
            keccak256(bytes("eip155:1337")),
            keccak256(abi.encodePacked(address(service))),
            keccak256(abi.encodePacked(address(verifier)))
        ];
        bytes32[3] memory peer =
            [keccak256(bytes(MOCK_PEER_CHAIN_ID)), keccak256(MOCK_PEER_SERVICE_ADDRESS), keccak256(TEST_PEER_VERIFIER)];

        assertEq(_deriveTestChannelId(salt), _expectedChannelId(local, peer, salt));
    }

    /// @dev Equal chain ids: the service address decides the order.
    function test_deriveChannelId_matchesFormula_tieOnChain() public {
        bytes memory peerService = abi.encodePacked(address(0x1234));
        bytes32[3] memory local = [
            keccak256(bytes("eip155:1337")),
            keccak256(abi.encodePacked(address(service))),
            keccak256(abi.encodePacked(address(verifier)))
        ];
        bytes32[3] memory peer =
            [keccak256(bytes("eip155:1337")), keccak256(peerService), keccak256(TEST_PEER_VERIFIER)];

        assertEq(
            service.deriveChannelId("eip155:1337", peerService, address(verifier), TEST_PEER_VERIFIER, bytes32(0)),
            _expectedChannelId(local, peer, bytes32(0))
        );
    }

    /// @dev A service talking to itself through two verifiers: the verifier decides the order.
    function test_deriveChannelId_matchesFormula_tieOnChainAndService() public {
        bytes memory self = abi.encodePacked(address(service));
        bytes32[3] memory local =
            [keccak256(bytes("eip155:1337")), keccak256(self), keccak256(abi.encodePacked(address(verifier)))];
        bytes32[3] memory peer = [keccak256(bytes("eip155:1337")), keccak256(self), keccak256(TEST_PEER_VERIFIER)];

        assertEq(
            service.deriveChannelId("eip155:1337", self, address(verifier), TEST_PEER_VERIFIER, bytes32(0)),
            _expectedChannelId(local, peer, bytes32(0))
        );
    }

    /// @dev Identical triples on both sides: either order gives the same preimage.
    function test_deriveChannelId_matchesFormula_identicalSides() public {
        bytes memory self = abi.encodePacked(address(service));
        bytes memory selfVerifier = abi.encodePacked(address(verifier));
        bytes32[3] memory side = [keccak256(bytes("eip155:1337")), keccak256(self), keccak256(selfVerifier)];

        assertEq(
            service.deriveChannelId("eip155:1337", self, address(verifier), selfVerifier, bytes32(0)),
            keccak256(abi.encodePacked(side, side, bytes32(0)))
        );
    }

    function test_deriveChannelId_emptyPeerChain_reverts() public {
        vm.expectRevert(ClprTypes.ClprInvalidChainId.selector);
        service.deriveChannelId("", MOCK_PEER_SERVICE_ADDRESS, address(verifier), TEST_PEER_VERIFIER, bytes32(0));
    }

    function test_deriveChannelId_emptyLocalChain_reverts() public {
        ClprService svc = _deployClprService(1, "");
        vm.expectRevert(ClprTypes.ClprInvalidChainId.selector);
        svc.deriveChannelId(
            MOCK_PEER_CHAIN_ID, MOCK_PEER_SERVICE_ADDRESS, address(verifier), TEST_PEER_VERIFIER, bytes32(0)
        );
    }

    // ── deleteChannel ────────────────────────────────────────────────

    function test_deleteChannel_revert_notOwner() public {
        vm.prank(address(0x99));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0x99)));
        service.deleteChannel(channelId);
    }

    function test_deleteChannel_revert_invalidStatus() public {
        service.deleteChannel(channelId); // ACTIVE -> DRAINED (no Data Messages were ever sent)
        service.deleteChannel(channelId); // DRAINED -> CLOSED (vacuously fully acked)

        vm.expectRevert(ClprTypes.ClprInvalidChannelStatus.selector);
        service.deleteChannel(channelId); // CLOSED: neither ACTIVE/PAUSED nor DRAINED
    }

    // Admin recovery path: deleteChannel on a DRAINED channel transitions directly to
    // CLOSED once every outbound message has been acknowledged.
    function test_deleteChannel_fromDrained_transitionsToClosed() public {
        // No Data Messages were ever sent, so the first admin close advances straight
        // through CLOSING to DRAINED in the same call.
        service.deleteChannel(channelId);
        assertEq(uint8(service.getChannel(channelId).status), uint8(ClprTypes.ChannelStatus.DRAINED));

        // Admin recovery: deleteChannel from DRAINED → CLOSED directly.
        vm.expectEmit(true, false, false, true);
        emit ChannelStatusChanged(channelId, ClprTypes.ChannelStatus.CLOSED);
        service.deleteChannel(channelId);

        assertEq(uint8(service.getChannel(channelId).status), uint8(ClprTypes.ChannelStatus.CLOSED));
    }

    function test_deleteChannel_revert_unknownChannel() public {
        bytes32 unknownId = keccak256("cl.unknown-conn");
        vm.expectRevert(ClprTypes.ClprChannelNotFound.selector);
        service.deleteChannel(unknownId);
    }

    /// @notice deleteChannel on an ACTIVE channel with no Data Messages outstanding
    ///         advances straight to DRAINED in the same call.
    function test_deleteChannel_transitionsActiveDirectlyToDrained_whenQueueEmpty() public {
        ClprTypes.Channel memory beforeClose = service.getChannel(channelId);
        assertEq(uint8(beforeClose.status), uint8(ClprTypes.ChannelStatus.ACTIVE));

        service.deleteChannel(channelId);

        ClprTypes.Channel memory afterClose = service.getChannel(channelId);
        assertEq(uint8(afterClose.status), uint8(ClprTypes.ChannelStatus.DRAINED));
    }

    /// @notice deleteChannel on an ACTIVE channel stays at CLOSING while an unacked
    ///         Data Message remains in the outbound queue.
    function test_deleteChannel_stopsAtClosing_whenDataMessageOutstanding() public {
        _registerTestConnector();
        service.sendMessage(channelId, connectorId, hex"11223344", hex"01");

        service.deleteChannel(channelId);

        assertEq(
            uint8(service.getChannel(channelId).status),
            uint8(ClprTypes.ChannelStatus.CLOSING),
            "must stay at CLOSING while an unacked Data Message remains outstanding"
        );
    }

    // ── maxChannels counts non-CLOSED channels ────────────────────────────

    function test_maxChannels_ownerCloseFreesSlot() public {
        service.updateEconomicConfiguration(_econWithMaxChannels(1));

        vm.expectRevert(ClprTypes.ClprTooManyChannels.selector);
        this.openExtra(bytes32(uint256(1)));

        service.deleteChannel(channelId); // ACTIVE -> DRAINED
        assertEq(service.channelCount(), 1, "DRAINED still holds its slot");
        vm.expectRevert(ClprTypes.ClprTooManyChannels.selector);
        this.openExtra(bytes32(uint256(1)));

        service.deleteChannel(channelId); // DRAINED -> CLOSED
        assertEq(service.channelCount(), 0, "CLOSED releases its slot");

        bytes32 second = _openExtraChannel(bytes32(uint256(1)));
        assertEq(uint8(service.getChannel(second).status), uint8(ClprTypes.ChannelStatus.ACTIVE));
        assertEq(service.channelCount(), 1);

        vm.expectRevert(ClprTypes.ClprTooManyChannels.selector);
        this.openExtra(bytes32(uint256(2)));
    }

    function test_maxChannels_closingChannelKeepsSlot() public {
        service.updateEconomicConfiguration(_econWithMaxChannels(1));
        _registerTestConnector();
        service.sendMessage(channelId, connectorId, hex"11223344", hex"01");

        service.deleteChannel(channelId);
        assertEq(uint8(service.getChannel(channelId).status), uint8(ClprTypes.ChannelStatus.CLOSING));
        assertEq(service.channelCount(), 1);

        vm.expectRevert(ClprTypes.ClprTooManyChannels.selector);
        this.openExtra(bytes32(uint256(1)));
    }

    function test_maxChannels_closedChannelRecordIsKept() public {
        service.deleteChannel(channelId);
        service.deleteChannel(channelId);
        assertEq(service.channelCount(), 0);
        assertEq(uint8(service.getChannel(channelId).status), uint8(ClprTypes.ChannelStatus.CLOSED));
        vm.expectRevert(ClprTypes.ClprInvalidChannelStatus.selector);
        service.deleteChannel(channelId);
        assertEq(service.channelCount(), 0, "a rejected re-close must not release a second slot");
    }

    /// @dev External wrapper so `vm.expectRevert` binds to the createChannel call, not the helper's cheatcodes.
    function openExtra(bytes32 salt) external {
        _openExtraChannel(salt);
    }

    // ── createChannel is not re-enterable through the verifier ──────────────

    /// @dev Outer channel's verifier calls `createChannel` for a second channel before returning.
    function _reentrantSetup(bool swallow) internal returns (bytes32 outerId, bytes32 innerId, address rv) {
        ReentrantConfigVerifier reentrant = new ReentrantConfigVerifier(IClprVerifier(address(verifier)));
        rv = address(reentrant);
        outerId = _deriveTestChannelId(rv, bytes32(uint256(1)));
        innerId = _deriveTestChannelId(bytes32(uint256(2)));
        reentrant.configure(
            address(service),
            abi.encodeCall(
                service.createChannel,
                (innerId, bytes32(uint256(2)), address(verifier), TEST_PEER_VERIFIER, hex"0001", "")
            ),
            swallow
        );
    }

    function test_createChannel_verifierCannotReenter_revertsWhenCallbackFails() public {
        (bytes32 outerId,, address rv) = _reentrantSetup(false);

        vm.expectRevert();
        service.createChannel(outerId, bytes32(uint256(1)), rv, TEST_PEER_VERIFIER, hex"0001", "");

        assertEq(service.channelCount(), 1, "no channel may be created");
    }

    function test_createChannel_verifierCannotReenter_callbackCreatesNothing() public {
        (bytes32 outerId, bytes32 innerId, address rv) = _reentrantSetup(true);

        service.createChannel(outerId, bytes32(uint256(1)), rv, TEST_PEER_VERIFIER, hex"0001", "");

        assertEq(service.channelCount(), 2, "exactly the outer channel is added");
        vm.expectRevert(ClprTypes.ClprChannelNotFound.selector);
        service.getChannel(innerId);
    }

    // ── Peer endpoint roster ────────────────────────────────────────────

    /// @notice After createChannel the peer roster contains the verifier's seed endpoint.
    ///         Verified indirectly: the derived signer address is non-zero and deterministic.
    function test_rosterPopulatedAtCreateChannel() public {
        address peerSigner = _peerEndpointSignerAddr();
        assertFalse(peerSigner == address(0), "peerSigner must be non-zero");
        Vm.Wallet memory w = vm.createWallet(PEER_EP_PK);
        bytes memory pubKey = abi.encodePacked(w.publicKeyX, w.publicKeyY);
        address expected = address(uint160(uint256(keccak256(pubKey))));
        assertEq(peerSigner, expected, "signer address mismatch");
    }

    /// @notice After createChannel the getter returns exactly the verifier's seed endpoint:
    ///         ipAddress, port, signing key, and registered=true.
    function test_getPeerEndpointRoster_populatedAtCreateChannel() public {
        ClprTypes.PeerEndpoint[] memory roster = service.getPeerEndpointRoster(channelId);
        assertEq(roster.length, 1, "roster must contain exactly the one seed endpoint");
        assertEq(roster[0].ipAddress, bytes("127.0.0.1"), "ipAddress mismatch");
        assertEq(uint256(roster[0].port), uint256(50211), "port mismatch");
        assertTrue(roster[0].registered, "endpoint must be registered");
    }

    /// @notice An unknown channel id yields an empty roster (no revert).
    function test_getPeerEndpointRoster_emptyForUnknownChannel() public {
        bytes32 unknown = keccak256("clpr.test.no.such.channel");
        ClprTypes.PeerEndpoint[] memory roster = service.getPeerEndpointRoster(unknown);
        assertEq(roster.length, 0, "unknown channel must have an empty roster");
    }

    function test_roster_silentlySkipsDuplicateSigners_inBatch() public {
        ClprTypes.Endpoint[] memory seeds = new ClprTypes.Endpoint[](2);
        seeds[0] = ClprTypes.Endpoint({ipAddress: "192.168.1.10", port: 50211, tlsCertificate: hex"", accountId: hex""});
        seeds[1] = ClprTypes.Endpoint({ipAddress: "192.168.1.10", port: 50211, tlsCertificate: hex"", accountId: hex""});
        verifier.setSeedEndpoints(seeds);

        channelId = _openExtraChannel(bytes32(0));

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE), "channel should be active");
    }

    // ── Helpers ─────────────────────────────────────────────────────────

    /// @dev Channel id over two hashed `(chainId, serviceAddress, verifier)` triples, lower triple first.
    function _expectedChannelId(bytes32[3] memory x, bytes32[3] memory y, bytes32 salt)
        internal
        pure
        returns (bytes32)
    {
        bool xFirst;
        if (x[0] != y[0]) xFirst = uint256(x[0]) < uint256(y[0]);
        else if (x[1] != y[1]) xFirst = uint256(x[1]) < uint256(y[1]);
        else xFirst = uint256(x[2]) <= uint256(y[2]);
        return xFirst
            ? keccak256(abi.encodePacked(x[0], x[1], x[2], y[0], y[1], y[2], salt))
            : keccak256(abi.encodePacked(y[0], y[1], y[2], x[0], x[1], x[2], salt));
    }

    function _mockVerifier(string memory peerChainId, bytes memory peerServiceAddress)
        internal
        returns (MockClprVerifier v)
    {
        v = MockClprVerifier(deployCode("MockClprVerifier.sol:MockClprVerifier"));
        v.setVerifyConfigResult(peerChainId, peerServiceAddress, 1000);
        v.setPeerThrottles(defaultThrottles);
    }

    /// @dev A second enabled service on `peerChainId`, plus a verifier on each side pointing at the other.
    function _peerPair(string memory peerChainId)
        internal
        returns (ClprService peer, MockClprVerifier localVerifier, MockClprVerifier peerVerifier)
    {
        peer = _deployClprService(1, peerChainId);
        peer.initialize(hex"1234", defaultThrottles, "", "", _defaultEconomicConfig());
        peer.setClprEnabled(true);
        localVerifier = _mockVerifier(peerChainId, abi.encodePacked(address(peer)));
        peerVerifier = _mockVerifier("eip155:1337", abi.encodePacked(address(service)));
    }

    function _peerEndpointSignerAddr() internal returns (address) {
        bytes memory pubKey = _peerEndpointPubKey();
        return address(uint160(uint256(keccak256(pubKey))));
    }

    function _econWithMaxChannels(uint256 maxConn) internal pure returns (ClprTypes.EconomicConfig memory) {
        return ClprTypes.EconomicConfig({
            messageExecutionCost: 0.001 ether,
            endpointMarginPercent: 10,
            minLockedStake: 0.1 ether,
            minEndpointBond: 0,
            basePenalty: 0.01 ether,
            penaltyMultiplier: 2,
            slashBanThreshold: 5,
            connectorQueueQuotaPct: 50,
            connectorInboundGasStipend: 500_000,
            // forge-lint: disable-next-line(unsafe-typecast)
            maxChannels: uint32(maxConn),
            maxConnectors: 0,
            connectorPaymentGasLimit: 200_000
        });
    }
}
