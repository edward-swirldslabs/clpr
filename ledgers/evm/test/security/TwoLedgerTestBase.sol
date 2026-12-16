// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprTestBase} from "@test/helpers/ClprTestBase.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {MockClprConnector} from "@test/mocks/MockClprConnector.sol";
import {MockClprVerifier} from "@test/mocks/MockClprVerifier.sol";

/// @notice Two `ClprService` ledgers joined by one channel, and a relay that carries each side's
///         queued messages to the other.
/// @dev `service` is ledger A (`eip155:1337`) and `peer` is ledger B (`eip155:1`); both run the
///      default throttles, and the channel has the same id on both sides. Each side's mock
///      verifier is armed with what a real verifier would prove from the other side's state: its
///      `Channel` fields as `QueueMetadata`, its stored payloads, and the running hash it stored
///      for the bundle's last message. Every check after the verifier call runs unmodified, so a
///      payload one side queues meets the other side's real inbound validation.
abstract contract TwoLedgerTestBase is ClprTestBase {
    ClprService internal peer;
    MockClprVerifier internal peerVerifier;
    MockClprConnector internal peerConnector;

    /// @dev Opaque to the mock verifiers.
    bytes internal constant PROOF = hex"00FF";

    function setUp() public virtual override {
        super.setUp();
        _registerTestConnector();
        _deployPeer();
    }

    /// @dev Ledger B, with the channel created on its side and the same connector id registered,
    ///      so A's DATA resolves to a funded connector on B.
    function _deployPeer() internal {
        peer = _deployClprService(1, "eip155:1");
        peer.initialize(hex"1234", defaultThrottles, "", "", defaultEcon);
        peer.setClprEnabled(true);

        peerVerifier = MockClprVerifier(deployCode("MockClprVerifier.sol:MockClprVerifier"));
        peerVerifier.setVerifyConfigResult("eip155:1337", hex"AABB", 1000);
        peerVerifier.setPeerThrottles(defaultThrottles);
        ClprTypes.Endpoint[] memory seeds = new ClprTypes.Endpoint[](1);
        seeds[0] = _peerEndpointSeedEntry();
        peerVerifier.setSeedEndpoints(seeds);

        // The mock verifiers report placeholder peer addresses, so B could not derive A's id itself.
        deployCodeTo("FixedChannelIdLogic.sol:FixedChannelIdLogic", abi.encode(channelId), deployedModules.channelLogic);
        peer.createChannel(channelId, testingSalt, address(peerVerifier), TEST_PEER_VERIFIER, hex"0001", "");

        peerConnector = MockClprConnector(payable(deployCode("MockClprConnector.sol:MockClprConnector")));
        bytes32 peerConnectorId = ConnectorRegistrar.register(
            IClprService(address(peer)),
            channelId,
            keccak256(abi.encodePacked("svc-test-connector")),
            address(peerConnector),
            owner,
            0.5 ether
        );
        assertEq(peerConnectorId, connectorId, "precondition: the connector id must match on both ledgers");
        (bool ok,) = address(peerConnector).call{value: 0.5 ether}("");
        require(ok, "fund peer connector failed");
    }

    /// @dev Arms `toVerifier` with `from`'s queued messages from `to`'s next expected id through
    ///      `lastId`. A `lastId` below that id arms a payload-free bundle, which still carries
    ///      `from`'s ack.
    function _armRelay(ClprService from, ClprService to, MockClprVerifier toVerifier, uint64 lastId) internal {
        uint64 firstId = to.getChannel(channelId).receivedMessageId + 1;
        bytes[] memory payloads = new bytes[](lastId >= firstId ? lastId - firstId + 1 : 0);
        bytes32 lastHash;
        for (uint256 i = 0; i < payloads.length; i++) {
            // forge-lint: disable-next-line(unsafe-typecast) — i is bounded by a uint64 id range.
            ClprTypes.MessageValue memory m = from.getMessage(channelId, firstId + uint64(i));
            payloads[i] = m.payload;
            lastHash = m.runningHashAfterProcessing;
        }
        _armBundle(from, toVerifier, payloads, payloads.length > 0 ? lastId : 0, lastHash);
    }

    /// @dev Arms `toVerifier` with an arbitrary payload list over `from`'s proven channel state, for
    ///      a relay that omits or reorders what `from` actually queued.
    function _armBundle(
        ClprService from,
        MockClprVerifier toVerifier,
        bytes[] memory payloads,
        uint64 lastId,
        bytes32 lastHash
    ) internal {
        ClprTypes.Channel memory src = from.getChannel(channelId);
        toVerifier.setVerifyBundleResult(
            ClprTypes.QueueMetadata({
                nextMessageId: src.nextMessageId,
                sentRunningHash: src.sentRunningHash,
                receivedMessageId: src.receivedMessageId,
                receivedRunningHash: src.receivedRunningHash,
                state: src.status,
                endpointManifestVersion: 0,
                lastMessageId: lastId,
                lastMessageRunningHash: lastHash
            }),
            payloads
        );
    }

    /// @dev Delivers everything A has queued that B has not received.
    function _relayAToB() internal {
        _armRelay(service, peer, peerVerifier, service.getChannel(channelId).nextMessageId - 1);
        peer.submitBundle(channelId, PROOF);
    }

    /// @dev Arms A's verifier with everything B has queued that A has not received.
    function _armRelayBToA() internal {
        _armRelay(peer, service, verifier, peer.getChannel(channelId).nextMessageId - 1);
    }
}
