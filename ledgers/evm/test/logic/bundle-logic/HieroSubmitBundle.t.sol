// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {console} from "forge-std/console.sol";
import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {BundleLib} from "@hiero-ledger/clpr/service/libraries/service/BundleLib.sol";
import {MockClprConnector} from "@test/mocks/MockClprConnector.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {ClprTestBase} from "@test/helpers/ClprTestBase.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";

/// @dev E2E test: real ClprService + real HieroVerifier + real stateProof.bin fixture.
///      Calls submitBundle and asserts the channel state is correctly updated.
///
///      Setup preconditions for the real proof (stateProof.bin):
///        - proof carries 1 inbound REPLY for our outbound message #1
///        - metadata.receivedMessageId = 1  (peer acked our msg #1)
///        - metadata.nextMessageId     = 2  (peer has sent 1 message = our 1 inbound)
///        - metadata.sentRunningHash   = sha256(0 || sha256(inboundPayload))
///        - metadata.state             = ACTIVE
///
///      For the ack-check to pass (receivedMessageId=1 < channel.nextMessageId), we must
///      have at least one outbound message queued before submitBundle.  setUp sends
///      one DATA message (slot 2 after the auto-queued config-update CONTROL at slot 1),
///      leaving channel.nextMessageId = 3 so the peer's ack of slot 1 is valid.
contract HieroSubmitBundleTest is ClprTestBase {
    HintsVerifier internal hintsVerifier;
    HieroVerifier internal hieroVerifier;

    // Expected post-verification values decoded from the fixture's ClprChannel proto.
    bytes32 internal constant EXPECTED_SENT_RUNNING_HASH =
        0x81144f98abe92e6b4f00346caf2a08d157e42024e3d8032aa5e568ffc4123a5f;

    bytes32 internal constant EXPECTED_RECV_RUNNING_HASH =
        0xfafa3f38458c8b54b86d393432de11d60420705a627f5183d26f18b5f03c6a28;

    // The peer (Besu) ClprService address proven in the fixture's ClprChannel
    // (field 3). createChannel stores this as channel.peerServiceAddress; submitBundle
    // then requires the proof's proven service_address to match it.
    bytes internal constant PEER_SERVICE_ADDRESS = hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d";

    // ── Fixtures ─────────────────────────────────────────────────────────────

    function _loadProof() internal view returns (bytes memory) {
        return vm.readFileBinary("test/verifiers/hiero/fixtures/stateProof.bin");
    }

    function _loadTrustAnchor() internal view returns (bytes memory) {
        return vm.readFileBinary("test/verifiers/hiero/fixtures/trustAnchor.bin");
    }

    // ── setUp ─────────────────────────────────────────────────────────────────

    function setUp() public override {
        // ── 1. Deploy service and verifier stack ─────────────────────────────
        service = _deployClprService(1, "eip155:1337");
        connector = MockClprConnector(payable(deployCode("MockClprConnector.sol:MockClprConnector")));
        hintsVerifier = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        hieroVerifier = HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hintsVerifier))));

        // ── 2. Mock verifyConfig ──────────────────────────────────────────────
        // Stub HieroVerifier.verifyConfig to return a controlled peer config so
        // createChannel can derive and validate the channelId.
        // peerChainId="hiero:localnet" must match what service.deriveChannelId expects.
        {
            ClprTypes.Endpoint[] memory seeds = new ClprTypes.Endpoint[](0);
            bytes memory peerServiceAddress = PEER_SERVICE_ADDRESS;
            vm.mockCall(
                address(hieroVerifier),
                abi.encodeWithSelector(IClprVerifier.verifyConfig.selector),
                abi.encode(
                    // channelId must match the fixture's proven ClprChannel leaf (field 1).
                    ClprTypes.encodeChannelContext(
                        ClprTypes.ChannelContext({
                            channelId: 0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84,
                            remoteServiceAddress: peerServiceAddress
                        })
                    ),
                    "hiero:localnet",
                    peerServiceAddress,
                    uint96(0),
                    defaultThrottles,
                    HieroAnchor.uncached(_loadTrustAnchor()),
                    abi.encodePacked(hex"01", _loadTrustAnchor()), // initialTrustAnchorId: the tagged key hash
                    ClprTypes.ClprEndpointManifest({version: 1, serviceAddress: peerServiceAddress, endpoints: seeds})
                )
            );
        }

        // ── 3. Configure service ──────────────────────────────────────────────
        service.initialize(
            hex"",
            defaultThrottles,
            hex"",
            hex"",
            ClprTypes.EconomicConfig({
                messageExecutionCost: 0.001 ether,
                endpointMarginPercent: 10,
                minLockedStake: 0,
                minEndpointBond: 0,
                basePenalty: 0.01 ether,
                penaltyMultiplier: 2,
                slashBanThreshold: 5,
                connectorQueueQuotaPct: 50,
                connectorInboundGasStipend: 500_000,
                maxChannels: 0,
                maxConnectors: 0,
                connectorPaymentGasLimit: 200_000
            })
        );
        service.setClprEnabled(true);

        // ── 4. Create channel with HieroVerifier ───────────────────────────
        channelId = service.deriveChannelId(
            "hiero:localnet", PEER_SERVICE_ADDRESS, address(hieroVerifier), TEST_PEER_VERIFIER, bytes32(0)
        );
        service.createChannel(channelId, bytes32(0), address(hieroVerifier), TEST_PEER_VERIFIER, hex"", "");

        // ── 5. Register endpoint (submitBundle requires the caller to be registered) ─

        // ── 6. Register connector + send one outbound DATA message ─────────────
        // The proof's metadata carries receivedMessageId=1 (peer acked our msg #1).
        // To pass the ack-validity check we need channel.nextMessageId > 1.
        // updateLedgerConfiguration above sets nanosSinceEpoch = block.timestamp*1e9 > 0,
        // so the first sendMessage auto-queues a config CONTROL at slot 1 (nextMessageId→2)
        // and our DATA lands at slot 2 (nextMessageId→3).  The peer's ack of slot 1 (≤3-1)
        // is therefore valid.
        connectorId = ConnectorRegistrar.register(
            IClprService(address(service)), channelId, keccak256("hiero-e2e-connector"), address(connector), owner, 0
        );
        service.sendMessage(channelId, connectorId, abi.encodePacked(owner), hex"deadbeef");
    }

    // ── E2E test ──────────────────────────────────────────────────────────────

    /// @notice Full pipeline: real HieroVerifier verifies the stateProof.bin fixture
    ///         and the channel state is updated correctly.
    ///
    /// @dev The stateProof.bin fixture was regenerated from a live CLPR localnet
    ///      round trip after the running-hash fold changed to `sha256(prev || sha256(payload))`.
    ///      Its proven `sentRunningHash` (0x81144f98…) is therefore the new-formula value, so
    ///      `BundleLib`'s inbound re-fold matches and submitBundle succeeds. The proof's crypto
    ///      path is also covered by
    ///      `test/verifiers/hiero/verifier/HieroBundle.t.sol::test_verifyBundle_fullPipeline`.
    function test_submitBundle_realStateProof() public {
        bytes memory proof = _loadProof();

        service.submitBundle(channelId, HieroProofEnvelope.wrap(proof));

        ClprTypes.Channel memory channel = service.getChannel(channelId);

        assertEq(channel.receivedMessageId, 1, "receivedMessageId must advance to 1");
        assertEq(channel.receivedRunningHash, EXPECTED_SENT_RUNNING_HASH, "receivedRunningHash mismatch");
        assertEq(channel.ackedMessageId, 1, "ackedMessageId must be 1 (peer acked our slot 1)");
        assertEq(uint8(channel.status), uint8(ClprTypes.ChannelStatus.ACTIVE), "channel must remain ACTIVE");
        // submitBundle only reaches here if the proven peer service address matched the
        // stored one — i.e. HieroVerifier surfaced channel.service_address.
        assertEq(channel.peerServiceAddress, PEER_SERVICE_ADDRESS, "peer service address invariant satisfied");

        console.log("receivedMessageId :", channel.receivedMessageId);
        console.log("ackedMessageId    :", channel.ackedMessageId);
        console.logBytes32(channel.receivedRunningHash);
    }

    // ── hinTS key rotation (fixtures/rotation; K0 is the key behind trustAnchor.bin) ──

    string internal constant ROTATION = "test/verifiers/hiero/fixtures/rotation/";

    function _rotationFixture(string memory name) internal view returns (bytes memory) {
        return vm.readFileBinary(string.concat(ROTATION, name, ".bin"));
    }

    /// @dev Bundle envelope: `proofName` signed by K2, preceded by the chain K0 -> K1 -> K2.
    function _rotationBundle(string memory proofName) internal view returns (bytes memory) {
        bytes[] memory keys = new bytes[](2);
        bytes[] memory sigs = new bytes[](2);
        (keys[0], keys[1]) = (_rotationFixture("key1"), _rotationFixture("key2"));
        (sigs[0], sigs[1]) = (_rotationFixture("link01"), _rotationFixture("link12"));
        return HieroProofEnvelope.wrapWithChain(
            _rotationFixture(proofName), HieroProofEnvelope.encodeChain(_rotationFixture("key0"), keys, sigs)
        );
    }

    function test_submitBundle_rotation_updatesChannelAnchorAndDelivers() public {
        service.submitBundle(channelId, _rotationBundle("bundle-k2"));

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        bytes memory k2Anchor = abi.encodePacked(keccak256(_rotationFixture("key2")));
        assertEq(HieroAnchor.keyPart(channel.trustAnchor), k2Anchor, "anchor rotated to K2");
        assertEq(channel.trustAnchorId, abi.encodePacked(hex"01", k2Anchor), "tagged anchor id rotated to K2");
        assertEq(channel.receivedMessageId, 1, "message delivered in the same bundle");
    }

    function test_submitBundle_rotationWithoutMessages_updatesChannelAnchor() public {
        service.submitBundle(channelId, _rotationBundle("bundle-k2-nomsg"));

        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(
            HieroAnchor.keyPart(channel.trustAnchor),
            abi.encodePacked(keccak256(_rotationFixture("key2"))),
            "anchor rotated to K2"
        );
        assertEq(channel.receivedMessageId, 0, "no message delivered");
    }

    function test_submitBundle_afterRotation_oldKeyProofRejected() public {
        service.submitBundle(channelId, _rotationBundle("bundle-k2-nomsg"));

        vm.expectRevert(HieroVerifier.ClprHieroHintsUntrustedVk.selector);
        service.submitBundle(channelId, HieroProofEnvelope.wrap(_loadProof()));
    }

    receive() external payable {}

    // ── Cached hinTS aggregates ──────────────────────────────────────────────

    /// @dev A bundle whose signer set differs from the cached one under the same key rewrites only the anchor's
    ///      commitment; with nothing else new that is not progress.
    function test_submitBundle_sameKeyCacheRefreshOnly_revertsNoProgress() public {
        bytes memory envelope = HieroProofEnvelope.wrap(_loadProof());
        service.submitBundle(channelId, envelope);
        bytes32 keyHash = bytes32(_loadTrustAnchor());

        _storeTrustAnchor(HieroAnchor.uncached(keyHash));
        ClprTypes.Channel memory before = service.getChannel(channelId);
        assertEq(before.trustAnchor, HieroAnchor.uncached(keyHash), "anchor written to the channel's slots");
        vm.expectRevert(BundleLib.NoProgress.selector);
        service.submitBundle(channelId, envelope);
        assertEq(abi.encode(service.getChannel(channelId)), abi.encode(before), "channel untouched");
    }

    /// @dev The same refresh alongside a delivered message is stored: the anchor gains the bundle's commitment while
    ///      its ID stays the key hash.
    function test_submitBundle_cacheRefreshWithProgress_storesCommitment() public {
        bytes memory before = service.getChannel(channelId).trustAnchor;
        service.submitBundle(channelId, HieroProofEnvelope.wrap(_loadProof()));
        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(channel.receivedMessageId, 1, "message delivered");
        assertEq(HieroAnchor.keyPart(channel.trustAnchor), _loadTrustAnchor(), "same key");
        assertTrue(keccak256(channel.trustAnchor) != keccak256(before), "commitment rewritten");
        assertEq(channel.trustAnchorId, abi.encodePacked(hex"01", _loadTrustAnchor()), "id stays the tagged key hash");
    }

    /// @dev `_channels` mapping slot and `Channel.trustAnchor` member offset, from `storage-layout.json`.
    uint256 internal constant CHANNELS_SLOT = 11;
    uint256 internal constant TRUST_ANCHOR_MEMBER = 11;

    /// @dev Writes a whole-word `anchor` into `_channels[channelId].trustAnchor` using the long-form `bytes` encoding:
    ///      length * 2 + 1 at the member slot, data from keccak256(memberSlot).
    function _storeTrustAnchor(bytes memory anchor) internal {
        require(anchor.length > 31 && anchor.length % 32 == 0, "whole-word anchors only");
        uint256 member = uint256(keccak256(abi.encode(channelId, CHANNELS_SLOT))) + TRUST_ANCHOR_MEMBER;
        uint256 data = uint256(keccak256(abi.encode(member)));
        vm.store(address(service), bytes32(member), bytes32(anchor.length * 2 + 1));
        for (uint256 i; i < anchor.length / 32; ++i) {
            bytes32 word;
            assembly ("memory-safe") {
                word := mload(add(add(anchor, 0x20), shl(5, i)))
            }
            vm.store(address(service), bytes32(data + i), word);
        }
    }
}
