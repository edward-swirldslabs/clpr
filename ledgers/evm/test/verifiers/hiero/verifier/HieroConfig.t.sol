// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroProofCodec} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofCodec.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";
import {HieroSyntheticProof} from "./HieroSyntheticProof.sol";

/// @notice `HieroVerifier.verifyConfig` over synthetic state proofs: config and manifest leaves, envelope shape, signer key.
contract HieroConfigTest is HieroSyntheticProof {
    /// @dev Happy path: the config-time manifest proof is hinTS-verified against the key that signed the config
    ///      proof (the trust anchor verifyConfig establishes), then bound and returned.
    function test_verifyConfig_manifestStateProof_verifiedAndReturned() public view {
        (,,,,,,, ClprTypes.ClprEndpointManifest memory manifest) = verifier.verifyConfig(
            _configProof(),
            bytes32(0),
            HieroProofEnvelope.wrap(_manifestOnlyStateProof(_manifest(2, PEER_SERVICE_ADDRESS)))
        );
        assertEq(manifest.version, 2, "manifest version");
        assertEq(manifest.endpoints.length, 1, "manifest endpoints");
    }

    /// @dev Cryptographic binding: when the aggregate signature check fails, verifyConfig MUST revert.
    function test_verifyConfig_manifestStateProof_signatureInvalid_reverts() public {
        vm.mockCallRevert(
            hints,
            abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector),
            abi.encodeWithSelector(HintsVerifier.HieroHintsFinalPairingFailed.selector)
        );

        bytes memory proof = _manifestOnlyStateProof(_manifest(2, PEER_SERVICE_ADDRESS));
        bytes memory configProof = _configProof();

        vm.expectRevert(HintsVerifier.HieroHintsFinalPairingFailed.selector);
        verifier.verifyConfig(configProof, bytes32(0), HieroProofEnvelope.wrap(proof));
    }

    /// @dev A StateProof that authenticates fine but carries no manifest leaf MUST revert.
    function test_verifyConfig_manifestStateProof_missingLeaf_reverts() public {
        // Channel leaf only (tag 482), no manifest leaf.
        bytes memory leaf = _stateItemLeaf(60, _channelWire(0));
        bytes memory path = _merklePath(leaf, _sibling(false, ""));
        bytes memory proof = abi.encodePacked(
            PB.encodeBytesField(1, path), PB.encodeBytesField(2, PB.encodeBytesField(1, _signature()))
        );
        bytes memory configProof = _configProof();

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.VerifyFailed.selector, "manifest leaf missing"));
        verifier.verifyConfig(configProof, bytes32(0), HieroProofEnvelope.wrap(proof));
    }

    function test_verifyConfig_pendingConnectorCommitmentLeaf_reverts() public {
        ClprTypes.ClprEndpointManifest memory m = _manifest(2, PEER_SERVICE_ADDRESS);
        bytes memory leaf =
            _stateItemLeaf(SV_PENDING_CONNECTOR_COMMITMENTS_FIELD, ClprProtobuf.encodeEndpointManifest(m));
        bytes memory path = _merklePath(leaf, _sibling(false, ""));
        bytes memory proof = abi.encodePacked(
            PB.encodeBytesField(1, path), PB.encodeBytesField(2, PB.encodeBytesField(1, _signature()))
        );
        bytes memory configProof = _configProof();

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.VerifyFailed.selector, "manifest leaf missing"));
        verifier.verifyConfig(configProof, bytes32(0), HieroProofEnvelope.wrap(proof));
    }

    /// @dev A manifest leaf whose path does not converge on the signed root is rejected, even when a genuine leaf
    ///      without a value (a timestamp carried in `state_item_leaf`) precedes it and yields the signed root.
    function test_verifyConfig_manifestLeafNotOnSignedRoot_behindValuelessLeaf_reverts() public {
        bytes memory manifestLeaf = _stateItemLeaf(
            SV_ENDPOINT_MANIFEST_FIELD, ClprProtobuf.encodeEndpointManifest(_manifest(2, PEER_SERVICE_ADDRESS))
        );
        bytes[] memory paths = new bytes[](2);
        paths[0] = _merklePath(_timestampLeaf(), _sibling(false, abi.encodePacked(sha256("rest of the tree"))));
        paths[1] = _merklePath(manifestLeaf, _sibling(false, abi.encodePacked(sha256("elsewhere"))));
        bytes memory configProof = _configProof();

        vm.expectRevert(ClprHieroStateProof.StateProofPathInvalid.selector);
        verifier.verifyConfig(configProof, bytes32(0), HieroProofEnvelope.wrap(_signedProof(paths)));
    }

    /// @dev The config-time manifest envelope must not carry a provenance chain.
    function test_verifyConfig_manifestEnvelopeWithChain_reverts() public {
        bytes memory envelope = HieroProofEnvelope.wrapWithChain(
            _manifestOnlyStateProof(_manifest(2, PEER_SERVICE_ADDRESS)), PB.encodeBytesField(1, hex"aa")
        );

        vm.expectRevert(HieroVerifier.ClprHieroUnexpectedProvenanceChain.selector);
        verifier.verifyConfig(_configProof(), bytes32(0), envelope);
    }

    // ── verifyConfig: the config proof itself ─────────────────────────────────

    function test_verifyConfig_returnsProvenConfigAndSignerKeyAsAnchor() public view {
        (
            bytes memory channelContext,
            string memory chainId,
            bytes memory serviceAddress,
            uint96 peerConfigNanos,
            ClprTypes.Throttles memory throttles,
            bytes memory initialTrustAnchor,
            bytes memory initialTrustAnchorId,
            ClprTypes.ClprEndpointManifest memory manifest
        ) = verifier.verifyConfig(_configProof(), bytes32(uint256(1)), "");

        assertEq(chainId, "hiero:localnet", "chainId");
        assertEq(serviceAddress, PEER_SERVICE_ADDRESS, "serviceAddress");
        assertEq(peerConfigNanos, uint96(1_790_000_000) * 1_000_000_000 + 7, "peerConfigNanos");
        assertEq(throttles.maxMessagesPerBundle, 10, "maxMessagesPerBundle");
        assertEq(throttles.maxSyncBytes, 65_536, "maxSyncBytes");
        assertEq(HieroAnchor.keyPart(initialTrustAnchor), abi.encodePacked(keyHash), "anchor = keccak256(signer key)");
        assertEq(initialTrustAnchorId, abi.encodePacked(hex"01", keyHash), "tagged anchor id");
        assertEq(manifest.version, 0, "no manifest proof -> uninitialized manifest");
        assertEq(channelContext, _ctx(), "channel context binds channelId and service address");
    }

    /// @dev The endpoint-limit throttles (fields 6/7) survive the proven config, not just the core five.
    function test_verifyConfig_carriesEndpointLimits() public view {
        bytes memory throttles = abi.encodePacked(
            PB.encodeVarintField(1, 10),
            PB.encodeVarintField(2, 4096),
            PB.encodeVarintField(3, 500_000),
            PB.encodeVarintField(4, 1000),
            PB.encodeVarintField(5, 65_536),
            PB.encodeVarintField(6, 7),
            PB.encodeVarintField(7, 13)
        );
        bytes memory configWire = abi.encodePacked(
            PB.encodeVarintField(1, 1),
            PB.encodeBytesField(2, bytes("hiero:localnet")),
            PB.encodeBytesField(3, PEER_SERVICE_ADDRESS),
            PB.encodeBytesField(5, throttles)
        );
        bytes memory proof =
            _singleLeafStateProof(_stateItemLeaf(SV_LEDGER_CONFIGURATION_FIELD, configWire), _signerKey());

        (,,,, ClprTypes.Throttles memory t,,,) = verifier.verifyConfig(HieroProofEnvelope.wrap(proof), bytes32(0), "");
        assertEq(t.maxLocalEndpoints, 7, "maxLocalEndpoints");
        assertEq(t.maxPeerEndpoints, 13, "maxPeerEndpoints");
    }

    function test_verifyConfig_embeddedManifest_returned() public view {
        bytes memory proof = _stateProof(_configLeaf(), _manifestLeaf(_manifest(4, PEER_SERVICE_ADDRESS)));

        (,,,,,,, ClprTypes.ClprEndpointManifest memory manifest) =
            verifier.verifyConfig(HieroProofEnvelope.wrap(proof), bytes32(0), "");

        assertEq(manifest.version, 4, "manifest from the config proof");
        assertEq(manifest.endpoints.length, 1, "manifest endpoints");
    }

    function test_verifyConfig_embeddedAndSeparateManifest_reverts() public {
        bytes memory proof = _stateProof(_configLeaf(), _manifestLeaf(_manifest(4, PEER_SERVICE_ADDRESS)));
        bytes memory separate = HieroProofEnvelope.wrap(_manifestOnlyStateProof(_manifest(2, PEER_SERVICE_ADDRESS)));

        vm.expectRevert(HieroVerifier.ClprHieroManifestProvidedTwice.selector);
        verifier.verifyConfig(HieroProofEnvelope.wrap(proof), bytes32(0), separate);
    }

    function test_verifyConfig_embeddedManifestServiceAddressMismatch_reverts() public {
        bytes memory proof = _stateProof(_configLeaf(), _manifestLeaf(_manifest(4, hex"BEEF")));

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.VerifyFailed.selector, "manifest service_address mismatch"));
        verifier.verifyConfig(HieroProofEnvelope.wrap(proof), bytes32(0), "");
    }

    function test_verifyConfig_separateManifestSignedByOtherKey_reverts() public {
        bytes memory separate = HieroProofEnvelope.wrap(
            _singleLeafStateProof(_manifestLeaf(_manifest(2, PEER_SERVICE_ADDRESS)), _key(0x05))
        );

        vm.expectRevert(HieroVerifier.ClprHieroHintsUntrustedVk.selector);
        verifier.verifyConfig(_configProof(), bytes32(0), separate);
    }

    function test_verifyConfig_missingConfigLeaf_reverts() public {
        bytes memory proof = _manifestOnlyStateProof(_manifest(2, PEER_SERVICE_ADDRESS));

        vm.expectRevert(ClprHieroStateProof.StateProofMissingConfiguration.selector);
        verifier.verifyConfig(HieroProofEnvelope.wrap(proof), bytes32(0), "");
    }

    function test_verifyConfig_duplicateConfigLeaf_reverts() public {
        bytes memory proof = _stateProof(_configLeaf(), _configLeaf());

        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofDuplicateLeaf.selector, uint64(474)));
        verifier.verifyConfig(HieroProofEnvelope.wrap(proof), bytes32(0), "");
    }

    function test_extractDecodedQueueData_duplicateChannelLeaf_reverts() public {
        bytes memory leaf = _stateItemLeaf(60, _channelWire(0));
        HieroProofHarness harness = new HieroProofHarness();
        bytes memory proof = _stateProof(leaf, leaf);
        bytes32 root = harness.blockRoot(proof);
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofDuplicateLeaf.selector, uint64(482)));
        harness.extractDecodedQueueData(proof, root);
    }

    function test_extractDecodedQueueData_duplicateManifestLeaf_reverts() public {
        bytes memory leaf = _manifestLeaf(_manifest(2, PEER_SERVICE_ADDRESS));
        HieroProofHarness harness = new HieroProofHarness();
        bytes memory proof = _stateProof(leaf, leaf);
        bytes32 root = harness.blockRoot(proof);
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofDuplicateLeaf.selector, uint64(530)));
        harness.extractDecodedQueueData(proof, root);
    }

    function test_extractManifestWire_duplicateManifestLeaf_reverts() public {
        bytes memory leaf = _manifestLeaf(_manifest(2, PEER_SERVICE_ADDRESS));
        HieroProofHarness harness = new HieroProofHarness();
        bytes memory proof = _stateProof(leaf, leaf);
        bytes32 root = harness.blockRoot(proof);
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofDuplicateLeaf.selector, uint64(530)));
        harness.extractManifestWire(proof, root);
    }

    function _expectDuplicateField(bytes memory channelLeaf, bytes memory otherLeaf, uint64 field) internal {
        HieroProofHarness harness = new HieroProofHarness();
        bytes memory proof = _stateProof(channelLeaf, otherLeaf);
        bytes32 root = harness.blockRoot(proof);
        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprDuplicateWireField.selector, field));
        harness.extractDecodedQueueData(proof, root);
    }

    function _messageLeaf(bytes memory key, bytes memory value) internal pure returns (bytes memory) {
        return abi.encodePacked(
            PB.encodeBytesField(ClprHieroStateProof.STATE_ITEM_KEY_FIELD, PB.encodeBytesField(62, key)),
            PB.encodeBytesField(ClprHieroStateProof.STATE_ITEM_VALUE_FIELD, value)
        );
    }

    function test_extractDecodedQueueData_duplicateStateItemValue_reverts() public {
        bytes memory value = PB.encodeBytesField(60, _channelWire(0));
        bytes memory leaf = abi.encodePacked(
            PB.encodeBytesField(ClprHieroStateProof.STATE_ITEM_VALUE_FIELD, value),
            PB.encodeBytesField(ClprHieroStateProof.STATE_ITEM_VALUE_FIELD, value)
        );
        _expectDuplicateField(
            leaf, _manifestLeaf(_manifest(2, PEER_SERVICE_ADDRESS)), ClprHieroStateProof.STATE_ITEM_VALUE_FIELD
        );
    }

    function test_extractDecodedQueueData_stateValueWithTwoMembers_reverts() public {
        bytes memory value =
            abi.encodePacked(PB.encodeBytesField(60, _channelWire(0)), PB.encodeBytesField(62, hex"01"));
        bytes memory leaf = PB.encodeBytesField(ClprHieroStateProof.STATE_ITEM_VALUE_FIELD, value);
        _expectDuplicateField(leaf, _manifestLeaf(_manifest(2, PEER_SERVICE_ADDRESS)), 62);
    }

    function test_extractDecodedQueueData_duplicateMessageId_reverts() public {
        bytes memory key = abi.encodePacked(PB.encodeVarintField(2, 1), PB.encodeVarintField(2, 2));
        bytes memory messageLeaf = _messageLeaf(key, PB.encodeBytesField(62, PB.encodeBytesField(1, hex"aa")));
        _expectDuplicateField(
            _stateItemLeaf(60, _channelWire(0)), messageLeaf, ClprHieroStateProof.MESSAGE_KEY_MESSAGE_ID_FIELD
        );
    }

    function _expectMalformedField(bytes memory channelLeaf, bytes memory otherLeaf, uint64 field) internal {
        HieroProofHarness harness = new HieroProofHarness();
        bytes memory proof = _stateProof(channelLeaf, otherLeaf);
        bytes32 root = harness.blockRoot(proof);
        vm.expectRevert(abi.encodeWithSelector(ClprTypes.ClprMalformedWireField.selector, field));
        harness.extractDecodedQueueData(proof, root);
    }

    function test_extractDecodedQueueData_stateItemValueAsVarint_reverts() public {
        bytes memory leaf = abi.encodePacked(
            PB.encodeVarintField(ClprHieroStateProof.STATE_ITEM_VALUE_FIELD, 1),
            PB.encodeBytesField(ClprHieroStateProof.STATE_ITEM_VALUE_FIELD, PB.encodeBytesField(60, _channelWire(0)))
        );
        _expectMalformedField(
            leaf, _manifestLeaf(_manifest(2, PEER_SERVICE_ADDRESS)), ClprHieroStateProof.STATE_ITEM_VALUE_FIELD
        );
    }

    function test_extractDecodedQueueData_messageIdAsLen_reverts() public {
        bytes memory messageLeaf =
            _messageLeaf(PB.encodeBytesField(2, hex"01"), PB.encodeBytesField(62, PB.encodeBytesField(1, hex"aa")));
        _expectMalformedField(
            _stateItemLeaf(60, _channelWire(0)), messageLeaf, ClprHieroStateProof.MESSAGE_KEY_MESSAGE_ID_FIELD
        );
    }

    function test_extractDecodedQueueData_messageRunningHashWrongLength_reverts() public {
        bytes memory inner = abi.encodePacked(PB.encodeBytesField(1, hex"aa"), PB.encodeBytesField(2, new bytes(31)));
        bytes memory messageLeaf = _messageLeaf(PB.encodeVarintField(2, 1), PB.encodeBytesField(62, inner));
        _expectMalformedField(_stateItemLeaf(60, _channelWire(0)), messageLeaf, 2);
    }

    function test_extractDecodedQueueData_duplicateMessagePayload_reverts() public {
        bytes memory inner = abi.encodePacked(PB.encodeBytesField(1, hex"aa"), PB.encodeBytesField(1, hex"bb"));
        bytes memory messageLeaf = _messageLeaf(PB.encodeVarintField(2, 1), PB.encodeBytesField(62, inner));
        _expectDuplicateField(_stateItemLeaf(60, _channelWire(0)), messageLeaf, 1);
    }

    function test_verifyConfig_configLeafBadPath_reverts() public {
        bytes memory connLeaf = _stateItemLeaf(60, _channelWire(0));
        bytes memory h0 = abi.encodePacked(sha256(abi.encodePacked(bytes1(0x00), connLeaf)));
        bytes memory path0 = _merklePath(connLeaf, _sibling(false, h0));
        bytes memory path1 = _merklePath(_configLeaf(), _sibling(true, abi.encodePacked(sha256(hex"BAD0"))));
        bytes memory proof = abi.encodePacked(
            PB.encodeBytesField(1, path0),
            PB.encodeBytesField(1, path1),
            PB.encodeBytesField(2, PB.encodeBytesField(1, _signature()))
        );

        vm.expectRevert(ClprHieroStateProofPathInvalid());
        verifier.verifyConfig(HieroProofEnvelope.wrap(proof), bytes32(0), "");
    }

    function test_verifyConfig_configEnvelopeWithChain_reverts() public {
        bytes memory envelope =
            HieroProofEnvelope.wrapWithChain(_singleLeafStateProof(_configLeaf(), _signerKey()), hex"0a01aa");

        vm.expectRevert(HieroVerifier.ClprHieroUnexpectedProvenanceChain.selector);
        verifier.verifyConfig(envelope, bytes32(0), "");
    }

    function test_verifyConfig_invalidSignerKey_reverts() public {
        vm.mockCallRevert(
            hints,
            abi.encodeWithSelector(HintsVerifier.validateKey.selector),
            abi.encodeWithSelector(HintsVerifier.HieroHintsBadVkLen.selector, uint256(0))
        );

        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadVkLen.selector, uint256(0)));
        verifier.verifyConfig(_configProof(), bytes32(0), "");
    }

    function test_verifyConfig_rawControlMessage_reverts() public {
        ClprTypes.LedgerConfiguration memory cfg;
        cfg.chainId = "hiero:localnet";
        cfg.serviceAddress = PEER_SERVICE_ADDRESS;

        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        verifier.verifyConfig(ClprProtobuf.encodeControlMessage(cfg), bytes32(0), "");
    }
}

/// @notice `HieroVerifier.verifyConfig` over real hinTS-signed config proofs (fixtures/rotation, generate_rotation.py).
contract HieroConfigRotationFixtureTest is Test {
    HintsVerifier internal hintsVerifier;
    HieroVerifier internal hieroVerifier;

    bytes32 internal constant EXPECTED_CHANNEL_ID = 0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84;

    function setUp() public {
        hintsVerifier = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        hieroVerifier = HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hintsVerifier))));
    }

    string internal constant ROTATION = "test/verifiers/hiero/fixtures/rotation/";
    bytes internal constant CONFIG_SERVICE_ADDRESS = hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d";

    function _rotationFixture(string memory name) internal view returns (bytes memory) {
        return vm.readFileBinary(string.concat(ROTATION, name, ".bin"));
    }

    function test_verifyConfig_emptyInput_reverts() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        hieroVerifier.verifyConfig(new bytes(0), bytes32(0), "");
    }

    function test_verifyConfig_realConfigProof_decodesProvenConfig() public view {
        (
            bytes memory channelContext,
            string memory chainId,
            bytes memory serviceAddress,
            uint96 peerConfigNanos,
            ClprTypes.Throttles memory throttles,
            bytes memory initialTrustAnchor,
            bytes memory initialTrustAnchorId,
            ClprTypes.ClprEndpointManifest memory endpointManifest
        ) = hieroVerifier.verifyConfig(
            HieroProofEnvelope.wrap(_rotationFixture("config-k2-nomanifest")), EXPECTED_CHANNEL_ID, ""
        );

        assertEq(chainId, "hiero:localnet");
        assertEq(serviceAddress, CONFIG_SERVICE_ADDRESS);
        assertEq(peerConfigNanos, uint96(1_790_000_000) * 1_000_000_000 + 7);
        assertEq(throttles.maxMessagesPerBundle, 10);
        assertEq(throttles.maxMessagePayloadBytes, 4096);
        assertEq(throttles.maxGasPerMessage, 500_000);
        assertEq(throttles.maxQueueDepth, 1000);
        assertEq(throttles.maxSyncBytes, 65_536);
        assertEq(
            HieroAnchor.keyPart(initialTrustAnchor),
            abi.encodePacked(keccak256(_rotationFixture("key2"))),
            "anchor = signer key"
        );
        assertEq(initialTrustAnchorId, abi.encodePacked(hex"01", keccak256(_rotationFixture("key2"))));
        assertEq(endpointManifest.version, 0);

        ClprTypes.ChannelContext memory ctx = ClprTypes.decodeChannelContext(channelContext);
        assertEq(ctx.channelId, EXPECTED_CHANNEL_ID);
        assertEq(ctx.remoteServiceAddress, CONFIG_SERVICE_ADDRESS);
    }

    function test_verifyConfig_realEmbeddedManifest_returned() public view {
        (,,,,,,, ClprTypes.ClprEndpointManifest memory manifest) =
            hieroVerifier.verifyConfig(HieroProofEnvelope.wrap(_rotationFixture("config-k2")), bytes32(0), "");

        assertEq(manifest.version, 1);
        assertEq(manifest.serviceAddress, CONFIG_SERVICE_ADDRESS);
        assertEq(manifest.endpoints.length, 1);
        assertEq(manifest.endpoints[0].ipAddress, "10.0.0.1");
        assertEq(manifest.endpoints[0].port, 50211);
    }

    function test_verifyConfig_realSeparateManifestSameKey_returned() public view {
        (,,,,,,, ClprTypes.ClprEndpointManifest memory manifest) = hieroVerifier.verifyConfig(
            HieroProofEnvelope.wrap(_rotationFixture("config-k2-nomanifest")),
            bytes32(0),
            HieroProofEnvelope.wrap(_rotationFixture("manifest-k2"))
        );
        assertEq(manifest.version, 1);
    }

    function test_verifyConfig_realSeparateManifestOtherKey_reverts() public {
        bytes memory configProof = HieroProofEnvelope.wrap(_rotationFixture("config-k2-nomanifest"));
        bytes memory manifestProof = HieroProofEnvelope.wrap(_rotationFixture("manifest-k1"));

        vm.expectRevert(HieroVerifier.ClprHieroHintsUntrustedVk.selector);
        hieroVerifier.verifyConfig(configProof, bytes32(0), manifestProof);
    }

    /// @dev A bundle proof is signed by a valid key but carries no `ClprLedgerConfiguration` leaf.
    function test_verifyConfig_realBundleProofAsConfig_reverts() public {
        vm.expectRevert(ClprHieroStateProof.StateProofMissingConfiguration.selector);
        hieroVerifier.verifyConfig(HieroProofEnvelope.wrap(_rotationFixture("bundle-k2")), bytes32(0), "");
    }

    function test_verifyConfig_realConfigTamperedSignature_reverts() public {
        bytes memory proof = _rotationFixture("config-k2-nomanifest");
        proof[proof.length - 10] ^= 0x01; // inside the trailing hinTS aggregate

        vm.expectRevert();
        hieroVerifier.verifyConfig(HieroProofEnvelope.wrap(proof), bytes32(0), "");
    }

    /// @dev A valid witness-form envelope (K0 -> K1 under K1's witness, see `HieroWitness.t.sol`).
    function _witnessForm() internal view returns (bytes memory) {
        bytes[] memory keys = new bytes[](1);
        bytes[] memory sigs = new bytes[](1);
        (keys[0], sigs[0]) = (_rotationFixture("key1"), _rotationFixture("link01"));
        string memory w = "test/verifiers/hiero/fixtures/witness/w1";
        return HieroProofEnvelope.wrapWitness(
            HieroProofEnvelope.encodeChain(_rotationFixture("key0"), keys, sigs),
            HieroProofEnvelope.encodeWitness(
                vm.readFileBinary(string.concat(w, "-timestamp.bin")),
                vm.readFileBinary(string.concat(w, "-sibling.bin")),
                vm.readFileBinary(string.concat(w, "-signature.bin"))
            )
        );
    }

    /// @dev The witness form proves a key hand-off, not a configuration: both of `verifyConfig`'s proofs reject it.
    function test_verifyConfig_witnessForm_reverts() public {
        vm.expectRevert(HieroVerifier.ClprHieroUnexpectedProvenanceChain.selector);
        hieroVerifier.verifyConfig(_witnessForm(), bytes32(0), "");

        vm.expectRevert(HieroVerifier.ClprHieroUnexpectedProvenanceChain.selector);
        hieroVerifier.verifyConfig(
            HieroProofEnvelope.wrap(_rotationFixture("config-k2-nomanifest")), bytes32(0), _witnessForm()
        );
    }
}
