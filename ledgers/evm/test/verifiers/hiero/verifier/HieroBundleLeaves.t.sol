// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroProofCodec} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofCodec.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";
import {HieroSyntheticProof} from "./HieroSyntheticProof.sol";

/// @notice `HieroVerifier.verifyBundle` over synthetic state proofs: endpoint-manifest, pending-connector and message leaves.
contract HieroBundleLeavesTest is HieroSyntheticProof {
    function test_verifyBundle_manifestLeaf_returnedAndBound() public view {
        ClprTypes.ClprEndpointManifest memory m = _manifest(3, PEER_SERVICE_ADDRESS);
        bytes memory proof = _stateProof(
            _stateItemLeaf(60, _channelWire(5)),
            _stateItemLeaf(SV_ENDPOINT_MANIFEST_FIELD, ClprProtobuf.encodeEndpointManifest(m))
        );

        (ClprTypes.QueueMetadata memory metadata,,,, ClprTypes.ClprEndpointManifest memory newManifest) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());

        assertEq(newManifest.version, 3, "manifest version");
        assertEq(newManifest.endpoints.length, 1, "manifest endpoints");
        assertEq(keccak256(newManifest.serviceAddress), keccak256(PEER_SERVICE_ADDRESS), "manifest service address");

        // ClprChannel proto field 20 → QueueMetadata.endpointManifestVersion (proto field 7).
        assertEq(metadata.endpointManifestVersion, 5, "proven channel manifest version");
    }

    /// @dev Field 64 holds pending connector commitments; manifest-shaped bytes there are not a manifest.
    function test_verifyBundle_pendingConnectorCommitmentLeaf_notAManifest() public view {
        ClprTypes.ClprEndpointManifest memory m = _manifest(3, PEER_SERVICE_ADDRESS);
        bytes memory proof = _stateProof(
            _stateItemLeaf(60, _channelWire(5)),
            _stateItemLeaf(SV_PENDING_CONNECTOR_COMMITMENTS_FIELD, ClprProtobuf.encodeEndpointManifest(m))
        );

        (,,,, ClprTypes.ClprEndpointManifest memory newManifest) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());

        assertEq(newManifest.version, 0, "field 64 leaf returned as a manifest");
    }

    function test_verifyBundle_noManifestLeaf_returnsAbsent() public view {
        // Second leaf is a message leaf (tag 498), not a manifest.
        bytes memory msgWire = PB.encodeBytesField(1, hex"010203"); // ClprMessageValue.payload
        // StateItem.key(2) = StateKey{62: ClprMessageKey{message_id(2) = 1}}; the verifier reads the id from it.
        bytes memory msgKey = PB.encodeBytesField(2, PB.encodeBytesField(62, PB.encodeVarintField(2, 1)));
        bytes memory proof =
            _stateProof(_stateItemLeaf(60, _channelWire(0)), bytes.concat(msgKey, _stateItemLeaf(62, msgWire)));

        (ClprTypes.QueueMetadata memory metadata,,,, ClprTypes.ClprEndpointManifest memory newManifest) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());

        assertEq(newManifest.version, 0, "absent manifest is version 0");
        assertEq(metadata.endpointManifestVersion, 0, "field 20 absent decodes to 0");
    }

    function test_verifyBundle_lastMessageId_readFromMessageKey() public view {
        bytes memory msgWire = abi.encodePacked(
            PB.encodeBytesField(1, hex"010203"), PB.encodeBytesField(2, abi.encodePacked(bytes32(uint256(0xAB))))
        );
        bytes memory msgKey = PB.encodeBytesField(2, PB.encodeBytesField(62, PB.encodeVarintField(2, 7)));
        bytes memory proof =
            _stateProof(_stateItemLeaf(60, _channelWire(0)), bytes.concat(msgKey, _stateItemLeaf(62, msgWire)));

        (ClprTypes.QueueMetadata memory metadata,,,,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());

        assertEq(metadata.lastMessageId, 7, "id from ClprMessageKey.message_id");
        assertEq(metadata.lastMessageRunningHash, bytes32(uint256(0xAB)), "last leaf's runningHashAfterProcessing");
    }

    function test_verifyBundle_messageLeafWithoutKey_reverts() public {
        bytes memory proof =
            _stateProof(_stateItemLeaf(60, _channelWire(0)), _stateItemLeaf(62, PB.encodeBytesField(1, hex"010203")));

        vm.expectRevert(ClprHieroStateProof.StateProofMissingMessageKey.selector);
        verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());
    }

    function test_verifyBundle_manifestServiceAddressMismatch_reverts() public {
        ClprTypes.ClprEndpointManifest memory m = _manifest(3, hex"BEEF"); // wrong service address
        bytes memory proof = _stateProof(
            _stateItemLeaf(60, _channelWire(0)),
            _stateItemLeaf(SV_ENDPOINT_MANIFEST_FIELD, ClprProtobuf.encodeEndpointManifest(m))
        );

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.VerifyFailed.selector, "manifest service_address mismatch"));
        verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());
    }

    function test_verifyBundle_manifestVersionZero_reverts() public {
        ClprTypes.ClprEndpointManifest memory m = _manifest(0, PEER_SERVICE_ADDRESS);
        bytes memory proof = _stateProof(
            _stateItemLeaf(60, _channelWire(0)),
            _stateItemLeaf(SV_ENDPOINT_MANIFEST_FIELD, ClprProtobuf.encodeEndpointManifest(m))
        );

        vm.expectRevert(abi.encodeWithSelector(ClprTypes.VerifyFailed.selector, "manifest version 0"));
        verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());
    }

    function test_verifyBundle_manifestLeaf_badPath_reverts() public {
        ClprTypes.ClprEndpointManifest memory m = _manifest(3, PEER_SERVICE_ADDRESS);
        bytes memory connLeaf = _stateItemLeaf(60, _channelWire(0));
        bytes memory manifestLeaf = _stateItemLeaf(SV_ENDPOINT_MANIFEST_FIELD, ClprProtobuf.encodeEndpointManifest(m));

        bytes memory h1 = abi.encodePacked(sha256(abi.encodePacked(bytes1(0x00), manifestLeaf)));
        bytes memory path0 = _merklePath(connLeaf, _sibling(false, h1));
        // Manifest path carries a WRONG sibling — its chain cannot converge on the block root.
        bytes memory badSibling = _sibling(true, abi.encodePacked(sha256(hex"BAD0")));
        bytes memory path1 = _merklePath(manifestLeaf, badSibling);

        bytes memory signedBlockProof = PB.encodeBytesField(1, _signature());
        bytes memory proof = abi.encodePacked(
            PB.encodeBytesField(1, path0), PB.encodeBytesField(1, path1), PB.encodeBytesField(2, signedBlockProof)
        );

        vm.expectRevert(ClprHieroStateProofPathInvalid());
        verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());
    }

    // ── Every consumed leaf must converge on the signed root ─────────────
    // The first path below is a genuine leaf with no `StateItem.value` (a timestamp carried in
    // `state_item_leaf`): it yields the signed root, but no channel, message or manifest.

    /// @dev A message leaf whose path does not converge on the signed root is rejected, even when it is the first
    ///      leaf that carries a value.
    function test_verifyBundle_messageLeafNotOnSignedRoot_behindValuelessLeaf_reverts() public {
        bytes memory valueless = _timestampLeaf();
        bytes memory channelLeaf = _stateItemLeaf(60, _channelWire(0));
        bytes memory msgKey = PB.encodeBytesField(2, PB.encodeBytesField(62, PB.encodeVarintField(2, 2)));
        bytes memory messageLeaf = bytes.concat(
            msgKey,
            _stateItemLeaf(
                62,
                abi.encodePacked(
                    PB.encodeBytesField(1, hex"0bad"), PB.encodeBytesField(2, abi.encodePacked(bytes32(uint256(0xEE))))
                )
            )
        );

        bytes[] memory paths = new bytes[](3);
        paths[0] = _merklePath(valueless, _sibling(false, _leafHash(channelLeaf)));
        paths[1] = _merklePath(messageLeaf, _sibling(false, abi.encodePacked(sha256("not on the tree"))));
        paths[2] = _merklePath(channelLeaf, _sibling(true, _leafHash(valueless)));

        vm.expectRevert(ClprHieroStateProof.StateProofPathInvalid.selector);
        verifier.verifyBundle(HieroProofEnvelope.wrap(_signedProof(paths)), HieroAnchor.uncached(keyHash), _ctx());
    }

    /// @dev A channel leaf whose path does not converge on the signed root is rejected, even when it is the first
    ///      leaf that carries a value.
    function test_verifyBundle_channelLeafNotOnSignedRoot_behindValuelessLeaf_reverts() public {
        bytes[] memory paths = new bytes[](2);
        paths[0] = _merklePath(_timestampLeaf(), _sibling(false, abi.encodePacked(sha256("rest of the tree"))));
        paths[1] =
            _merklePath(_stateItemLeaf(60, _channelWire(0)), _sibling(false, abi.encodePacked(sha256("elsewhere"))));

        vm.expectRevert(ClprHieroStateProof.StateProofPathInvalid.selector);
        verifier.verifyBundle(HieroProofEnvelope.wrap(_signedProof(paths)), HieroAnchor.uncached(keyHash), _ctx());
    }

    /// @dev A leaf without a value ahead of genuine leaves is skipped; the genuine leaves still verify.
    function test_verifyBundle_valuelessLeafFirst_genuineLeavesVerify() public view {
        bytes memory valueless = _timestampLeaf();
        bytes memory channelLeaf = _stateItemLeaf(60, _channelWire(5));

        bytes[] memory paths = new bytes[](2);
        paths[0] = _merklePath(valueless, _sibling(false, _leafHash(channelLeaf)));
        paths[1] = _merklePath(channelLeaf, _sibling(true, _leafHash(valueless)));

        (ClprTypes.QueueMetadata memory metadata,,,,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(_signedProof(paths)), HieroAnchor.uncached(keyHash), _ctx());
        assertEq(metadata.endpointManifestVersion, 5, "channel leaf decoded");
    }

    // ── Leaves that share a spine path ───────────────────────────────────
    // Channel and message leaves are siblings under one node; a content-free spine path climbs from that node to
    // the signed root.

    function _messageLeaf(bytes memory payload, uint64 id) internal pure returns (bytes memory) {
        bytes memory msgKey = PB.encodeBytesField(2, PB.encodeBytesField(62, PB.encodeVarintField(2, id)));
        return bytes.concat(
            msgKey,
            _stateItemLeaf(
                62,
                abi.encodePacked(
                    PB.encodeBytesField(1, payload), PB.encodeBytesField(2, abi.encodePacked(bytes32(uint256(0xAB))))
                )
            )
        );
    }

    /// @dev Both leaves verify when each climbs to the shared node and the spine takes them to the signed root.
    function test_verifyBundle_leavesSharingSpine_verify() public view {
        bytes memory channelLeaf = _stateItemLeaf(60, _channelWire(5));
        bytes memory messageLeaf = _messageLeaf(hex"010203", 1);
        bytes[] memory paths = new bytes[](3);
        paths[0] = _hopPath(channelLeaf, _sibling(false, _leafHash(messageLeaf)), 2);
        paths[1] = _hopPath(messageLeaf, _sibling(true, _leafHash(channelLeaf)), 2);
        paths[2] = _spinePath(_sibling(false, abi.encodePacked(sha256("rest of the tree"))));

        (ClprTypes.QueueMetadata memory metadata, bytes[] memory payloads,,,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(_signedProof(paths)), HieroAnchor.uncached(keyHash), _ctx());
        assertEq(payloads.length, 1, "message delivered");
        assertEq(metadata.lastMessageId, 1, "message id");
    }

    /// @dev A message leaf that is not the channel's sibling is rejected, although its path joins the same spine
    ///      path the channel leaf climbed through.
    function test_verifyBundle_messageLeafJoiningSharedSpine_notOnSignedRoot_reverts() public {
        bytes memory channelLeaf = _stateItemLeaf(60, _channelWire(5));
        bytes memory genuineMessage = _messageLeaf(hex"010203", 1);
        bytes memory otherMessage = _messageLeaf(hex"0bad", 1);
        bytes[] memory paths = new bytes[](3);
        paths[0] = _hopPath(channelLeaf, _sibling(false, _leafHash(genuineMessage)), 2);
        paths[1] = _hopPath(otherMessage, _sibling(true, _leafHash(channelLeaf)), 2);
        paths[2] = _spinePath(_sibling(false, abi.encodePacked(sha256("rest of the tree"))));

        vm.expectRevert(ClprHieroStateProof.StateProofPathInvalid.selector);
        verifier.verifyBundle(HieroProofEnvelope.wrap(_signedProof(paths)), HieroAnchor.uncached(keyHash), _ctx());
    }
}
