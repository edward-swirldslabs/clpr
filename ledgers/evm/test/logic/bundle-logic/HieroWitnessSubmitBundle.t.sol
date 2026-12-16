// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {BundleLib} from "@hiero-ledger/clpr/service/libraries/service/BundleLib.sol";
import {MockClprConnector} from "@test/mocks/MockClprConnector.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {ClprTestBase} from "@test/helpers/ClprTestBase.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";

/// @dev Real ClprService + real HieroVerifier: catching a channel's trust anchor up across several bundles
///      (hiero-consensus-node #28083). Witness-form bundles (a provenance chain plus a block witness signed by its
///      last key) move only the anchor; a state-form bundle then delivers messages under the final key.
///      The channel is anchored at K0 and the network has moved to K4: K0 -> K1 -> K2 (`fixtures/rotation/`) ->
///      K3 -> K4 (`fixtures/witness/`), with witnesses for K1, K2 and K3, and `bundle-k4` signed by K4.
contract HieroWitnessSubmitBundleTest is ClprTestBase {
    string internal constant ROTATION = "test/verifiers/hiero/fixtures/rotation/";
    string internal constant WITNESS = "test/verifiers/hiero/fixtures/witness/";
    bytes32 internal constant FIXTURE_CHANNEL_ID = 0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84;
    bytes internal constant PEER_SERVICE_ADDRESS = hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d";

    HieroVerifier internal hieroVerifier;

    function setUp() public override {
        service = _deployClprService(1, "eip155:1337");
        connector = MockClprConnector(payable(deployCode("MockClprConnector.sol:MockClprConnector")));
        HintsVerifier hints = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        hieroVerifier = HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hints))));

        bytes memory keyHash = abi.encodePacked(keccak256(_key("key0")));
        vm.mockCall(
            address(hieroVerifier),
            abi.encodeWithSelector(IClprVerifier.verifyConfig.selector),
            abi.encode(
                ClprTypes.encodeChannelContext(
                    ClprTypes.ChannelContext({
                        channelId: FIXTURE_CHANNEL_ID, remoteServiceAddress: PEER_SERVICE_ADDRESS
                    })
                ),
                "hiero:localnet",
                PEER_SERVICE_ADDRESS,
                uint96(0),
                defaultThrottles,
                HieroAnchor.uncached(keyHash),
                abi.encodePacked(hex"01", keyHash),
                ClprTypes.ClprEndpointManifest({
                    version: 1, serviceAddress: PEER_SERVICE_ADDRESS, endpoints: new ClprTypes.Endpoint[](0)
                })
            )
        );

        // Same economics as HieroSubmitBundle.t.sol: no locked stake, so the connector below needs no deposit.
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

        channelId = service.deriveChannelId(
            "hiero:localnet", PEER_SERVICE_ADDRESS, address(hieroVerifier), TEST_PEER_VERIFIER, bytes32(0)
        );
        service.createChannel(channelId, bytes32(0), address(hieroVerifier), TEST_PEER_VERIFIER, hex"", "");

        // bundle-k4 acks our message 1, so one outbound message must be queued (the config CONTROL at slot 1,
        // then this DATA message at slot 2).
        connectorId = ConnectorRegistrar.register(
            IClprService(address(service)),
            channelId,
            keccak256("hiero-witness-connector"),
            address(connector),
            owner,
            0
        );
        service.sendMessage(channelId, connectorId, abi.encodePacked(owner), hex"deadbeef");
    }

    // ── Fixtures ──────────────────────────────────────────────────────────────

    function _key(string memory name) internal view returns (bytes memory) {
        bytes32 h = keccak256(bytes(name));
        string memory dir = h == keccak256("key3") || h == keccak256("key4") ? WITNESS : ROTATION;
        return vm.readFileBinary(string.concat(dir, name, ".bin"));
    }

    function _link(string memory name) internal view returns (bytes memory) {
        bytes32 h = keccak256(bytes(name));
        string memory dir = h == keccak256("link23") || h == keccak256("link34") ? WITNESS : ROTATION;
        return vm.readFileBinary(string.concat(dir, name, ".bin"));
    }

    function _anchor(string memory key) internal view returns (bytes memory) {
        return abi.encodePacked(keccak256(_key(key)));
    }

    function _witness(string memory name) internal view returns (bytes memory) {
        string memory base = string.concat(WITNESS, name);
        return HieroProofEnvelope.encodeWitness(
            vm.readFileBinary(string.concat(base, "-timestamp.bin")),
            vm.readFileBinary(string.concat(base, "-sibling.bin")),
            vm.readFileBinary(string.concat(base, "-signature.bin"))
        );
    }

    /// @dev Chain `names[0] -> ... -> names[n]` over the links `links[0..n-1]`.
    function _chain(string[] memory names, string[] memory links) internal view returns (bytes memory) {
        bytes[] memory keys = new bytes[](links.length);
        bytes[] memory sigs = new bytes[](links.length);
        for (uint256 i; i < links.length; ++i) {
            keys[i] = _key(names[i + 1]);
            sigs[i] = _link(links[i]);
        }
        return HieroProofEnvelope.encodeChain(_key(names[0]), keys, sigs);
    }

    function _chain1(string memory a, string memory b, string memory link) internal view returns (bytes memory) {
        string[] memory names = new string[](2);
        string[] memory links = new string[](1);
        (names[0], names[1], links[0]) = (a, b, link);
        return _chain(names, links);
    }

    /// @dev Batch 1: K0 -> K1 -> K2, K1 carried as a middle link without a witness, ending at K2's witness.
    function _batchK0ToK2() internal view returns (bytes memory) {
        string[] memory names = new string[](3);
        string[] memory links = new string[](2);
        (names[0], names[1], names[2]) = ("key0", "key1", "key2");
        (links[0], links[1]) = ("link01", "link12");
        return HieroProofEnvelope.wrapWitness(_chain(names, links), _witness("w2"));
    }

    /// @dev Batch 2: K2 -> K3 under K3's witness.
    function _batchK2ToK3() internal view returns (bytes memory) {
        return HieroProofEnvelope.wrapWitness(_chain1("key2", "key3", "link23"), _witness("w3"));
    }

    /// @dev Batch 3: K3 -> K4 on a state proof signed by K4, carrying one message.
    function _batchK3ToK4() internal view returns (bytes memory) {
        return HieroProofEnvelope.wrapWithChain(
            vm.readFileBinary(string.concat(WITNESS, "bundle-k4.bin")), _chain1("key3", "key4", "link34")
        );
    }

    function _assertOnlyAnchorChanged(ClprTypes.Channel memory before, string memory key) internal {
        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(HieroAnchor.keyPart(channel.trustAnchor), _anchor(key), "anchor moved");
        assertEq(channel.trustAnchorId, abi.encodePacked(hex"01", _anchor(key)), "anchor id moved");
        before.trustAnchor = channel.trustAnchor;
        before.trustAnchorId = channel.trustAnchorId;
        assertEq(abi.encode(channel), abi.encode(before), "nothing but the anchor changed");
    }

    // ── Catch-up ──────────────────────────────────────────────────────────────

    function test_witnessBundle_rotatesAnchorOnly() public {
        ClprTypes.Channel memory before = service.getChannel(channelId);
        service.submitBundle(channelId, _batchK0ToK2());
        _assertOnlyAnchorChanged(before, "key2");
    }

    function test_witnessBundle_emitsBundleProcessedWithUnchangedCounters() public {
        ClprTypes.Channel memory before = service.getChannel(channelId);
        vm.expectEmit(true, false, false, true, address(service));
        emit BundleLib.BundleProcessed(channelId, before.receivedMessageId, before.ackedMessageId, 0);
        service.submitBundle(channelId, _batchK0ToK2());
    }

    /// @dev K0 -> K2 and K2 -> K3 as witness bundles, then K3 -> K4 as a state proof that delivers a message.
    function test_catchUp_twoWitnessBundlesThenStateBundle_delivers() public {
        service.submitBundle(channelId, _batchK0ToK2());
        assertEq(HieroAnchor.keyPart(service.getChannel(channelId).trustAnchor), _anchor("key2"));
        assertEq(service.getChannel(channelId).trustAnchorId, abi.encodePacked(hex"01", _anchor("key2")));

        service.submitBundle(channelId, _batchK2ToK3());
        assertEq(HieroAnchor.keyPart(service.getChannel(channelId).trustAnchor), _anchor("key3"));
        assertEq(service.getChannel(channelId).trustAnchorId, abi.encodePacked(hex"01", _anchor("key3")));

        service.submitBundle(channelId, _batchK3ToK4());
        ClprTypes.Channel memory channel = service.getChannel(channelId);
        assertEq(HieroAnchor.keyPart(channel.trustAnchor), _anchor("key4"));
        assertEq(channel.trustAnchorId, abi.encodePacked(hex"01", _anchor("key4")));
        assertEq(channel.receivedMessageId, 1, "message delivered under K4");
        assertEq(channel.ackedMessageId, 1);
    }

    /// @dev The state bundle can't skip the catch-up: its chain starts at K3, not at the channel's K0.
    function test_catchUp_stateBundleBeforeWitnessBundles_reverts() public {
        vm.expectRevert(HieroVerifier.ClprHieroAnchorMismatch.selector);
        service.submitBundle(channelId, _batchK3ToK4());
    }

    /// @dev The witness checkpoint rejects the replay before its chain is checked.
    function test_witnessBundle_replayed_reverts() public {
        service.submitBundle(channelId, _batchK0ToK2());
        uint256 checkpoint = HieroAnchor.checkpoint(service.getChannel(channelId).trustAnchor);
        assertGt(checkpoint, 0, "the witness set the checkpoint");
        vm.expectRevert(abi.encodeWithSelector(HieroVerifier.ClprHieroStaleWitness.selector, checkpoint, checkpoint));
        service.submitBundle(channelId, _batchK0ToK2());
    }

    /// @dev K0 certified the candidate K1c, which never signed a block: K1's witness does not adopt it, and the
    ///      channel stays on K0, from where the real catch-up still works.
    function test_witnessBundle_abandonedCandidate_reverts_anchorUnchanged() public {
        // The witness form itself must work first, or the revert below would prove nothing.
        uint256 snapshot = vm.snapshotState();
        service.submitBundle(channelId, _batchK0ToK2());
        vm.revertToState(snapshot);

        bytes memory before = abi.encode(service.getChannel(channelId));
        vm.expectRevert(HintsVerifier.HieroHintsWeightAboveTotal.selector);
        service.submitBundle(
            channelId, HieroProofEnvelope.wrapWitness(_chain1("key0", "keyCandidate", "link0c"), _witness("w1"))
        );
        assertEq(abi.encode(service.getChannel(channelId)), before);

        service.submitBundle(channelId, _batchK0ToK2());
        assertEq(HieroAnchor.keyPart(service.getChannel(channelId).trustAnchor), _anchor("key2"));
        assertEq(service.getChannel(channelId).trustAnchorId, abi.encodePacked(hex"01", _anchor("key2")));
    }

    /// @dev Only the anchor moves, in every status a bundle is accepted in.
    function test_witnessBundle_everyLiveStatus_onlyAnchorChanges() public {
        bytes32 packedSlot = bytes32(uint256(keccak256(abi.encode(channelId, uint256(11)))) + 1);
        uint256 packed = uint256(vm.load(address(service), packedSlot));
        for (
            uint256 status = uint256(ClprTypes.ChannelStatus.ACTIVE);
            status <= uint256(ClprTypes.ChannelStatus.DRAINED);
            ++status
        ) {
            uint256 snapshot = vm.snapshotState();
            vm.store(address(service), packedSlot, bytes32((packed & ~(uint256(0xFF) << 160)) | (status << 160)));
            ClprTypes.Channel memory before = service.getChannel(channelId);
            assertEq(uint256(before.status), status);

            service.submitBundle(channelId, _batchK0ToK2());
            _assertOnlyAnchorChanged(before, "key2");
            vm.revertToState(snapshot);
        }
    }

    receive() external payable {}
}
