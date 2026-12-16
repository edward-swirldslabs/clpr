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

/// @notice HieroVerifier endpoint-manifest leaf support: a `ClprEndpointManifest` state-item leaf
///         (StateValue field 66, tag 530) in the StateProof is authenticated against the signed
///         block root, decoded, bound to ctx.remoteServiceAddress, and returned as
///         `newEndpointManifest`; the proven `ClprChannel` leaf's field 20 populates
///         `QueueMetadata.endpointManifestVersion`.
/// @dev    The signature check is mocked (always-valid) — these tests exercise the Merkle-path and
///         decode/bind layers with synthetic two-leaf StateProofs; the real hinTS pipeline is
///         covered by the captured-fixture tests in HieroBundle.t.sol.
abstract contract HieroSyntheticProof is Test {
    bytes internal constant PEER_SERVICE_ADDRESS = hex"00000000000000000000000000000000000000000000AA";
    /// @dev `StateValue` fields in hiero-consensus-node `virtual_map_state.proto`.
    uint64 internal constant SV_ENDPOINT_MANIFEST_FIELD = 66;
    uint64 internal constant SV_PENDING_CONNECTOR_COMMITMENTS_FIELD = 64;
    uint64 internal constant SV_LEDGER_CONFIGURATION_FIELD = 59;

    HieroVerifier internal verifier;
    address internal hints;
    bytes32 internal keyHash;

    uint32 internal constant PATH_TERMINATOR = type(uint32).max;

    function setUp() public {
        hints = makeAddr("mock-hints");
        vm.etch(hints, hex"01"); // give the mock target code so calls do not revert pre-mock
        vm.mockCall(hints, abi.encodeWithSelector(HintsVerifier.validateKey.selector), "");
        vm.mockCall(hints, abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector), "");
        keyHash = keccak256(_signerKey());
        verifier = new HieroVerifier(HintsVerifier(hints));
    }

    /// @dev Stand-in 1,096-byte hinTS key; `validateKey` and `verifyAggregate` are mocked.
    function _signerKey() internal pure returns (bytes memory) {
        return _key(0x04);
    }

    function _key(bytes1 tag) internal pure returns (bytes memory key) {
        key = new bytes(1096);
        key[0] = tag;
    }

    /// @dev A compact block signature under `_signerKey()`: valid framing, mocked aggregate.
    function _signature() internal pure returns (bytes memory) {
        return _signatureBy(_signerKey());
    }

    function _signatureBy(bytes memory key) internal pure returns (bytes memory) {
        return abi.encodePacked(key, new bytes(1248));
    }

    // ── Protobuf builders (mirror block/stream/state_proof.proto shapes) ────────

    /// @dev ClprChannel wire: status=7, next=8, received=11 (varints); running hashes 10/12
    ///      (32-byte LEN); endpoint_manifest_version=20 (varint).
    function _channelWire(uint64 manifestVersion) internal pure returns (bytes memory) {
        return abi.encodePacked(
            PB.encodeBytesField(1, abi.encodePacked(bytes32(uint256(1)))), // channel_id
            PB.encodeVarintField(7, uint64(uint8(ClprTypes.ChannelStatus.ACTIVE))),
            PB.encodeVarintField(8, uint64(2)), // nextMessageId
            PB.encodeBytesField(10, abi.encodePacked(bytes32(uint256(1)))), // sentRunningHash
            PB.encodeVarintField(11, uint64(1)), // receivedMessageId
            PB.encodeBytesField(12, abi.encodePacked(bytes32(uint256(2)))), // receivedRunningHash
            PB.encodeVarintField(20, manifestVersion)
        );
    }

    function _manifest(uint64 version, bytes memory serviceAddress)
        internal
        pure
        returns (ClprTypes.ClprEndpointManifest memory m)
    {
        m.version = version;
        m.serviceAddress = serviceAddress;
        m.endpoints = new ClprTypes.Endpoint[](1);
        m.endpoints[0] =
            ClprTypes.Endpoint({ipAddress: "10.1.1.1", port: 50211, tlsCertificate: hex"AA", accountId: hex"07"});
    }

    /// @dev Wrap `inner` as a StateItem leaf: StateItem.value(3) = StateValue{ svField (LEN) = inner }.
    function _stateItemLeaf(uint64 svField, bytes memory inner) internal pure returns (bytes memory) {
        bytes memory stateValue = PB.encodeBytesField(svField, inner);
        return PB.encodeBytesField(3, stateValue);
    }

    function _sibling(bool isLeft, bytes memory hash_) internal pure returns (bytes memory) {
        return abi.encodePacked(PB.encodeVarintField(1, isLeft ? 1 : 0), PB.encodeBytesField(2, hash_));
    }

    /// @dev MerklePath: siblings(1, repeated), next_path_index(2), state_item_leaf(4).
    function _merklePath(bytes memory leaf, bytes memory siblingNode) internal pure returns (bytes memory) {
        return abi.encodePacked(
            PB.encodeBytesField(1, siblingNode),
            PB.encodeVarintField(2, uint64(PATH_TERMINATOR)),
            PB.encodeBytesField(4, leaf)
        );
    }

    /// @dev Two-leaf StateProof: root = sha384(0x02 || h(channel) || h(manifest)); both paths converge.
    function _stateProof(bytes memory connLeaf, bytes memory manifestLeaf) internal pure returns (bytes memory) {
        bytes memory h0 = abi.encodePacked(sha256(abi.encodePacked(bytes1(0x00), connLeaf)));
        bytes memory h1 = abi.encodePacked(sha256(abi.encodePacked(bytes1(0x00), manifestLeaf)));

        bytes memory path0 = _merklePath(connLeaf, _sibling(false, h1));
        bytes memory path1 = _merklePath(manifestLeaf, _sibling(true, h0));

        bytes memory signedBlockProof = PB.encodeBytesField(1, _signature()); // TssSignedBlockProof.block_signature
        return abi.encodePacked(
            PB.encodeBytesField(1, path0), PB.encodeBytesField(1, path1), PB.encodeBytesField(2, signedBlockProof)
        );
    }

    function _ctx() internal pure returns (bytes memory) {
        return ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({channelId: bytes32(uint256(1)), remoteServiceAddress: PEER_SERVICE_ADDRESS})
        );
    }

    /// @dev `ClprLedgerConfiguration` wire, as the `StateValue` field 59 singleton carries it.
    function _configWire() internal pure returns (bytes memory) {
        bytes memory throttles = abi.encodePacked(
            PB.encodeVarintField(1, 10),
            PB.encodeVarintField(2, 4096),
            PB.encodeVarintField(3, 500_000),
            PB.encodeVarintField(4, 1000),
            PB.encodeVarintField(5, 65_536)
        );
        bytes memory timestamp = abi.encodePacked(PB.encodeVarintField(1, 1_790_000_000), PB.encodeVarintField(2, 7));
        return abi.encodePacked(
            PB.encodeVarintField(1, 1),
            PB.encodeBytesField(2, bytes("hiero:localnet")),
            PB.encodeBytesField(3, PEER_SERVICE_ADDRESS),
            PB.encodeBytesField(4, timestamp),
            PB.encodeBytesField(5, throttles)
        );
    }

    function _configLeaf() internal pure returns (bytes memory) {
        return _stateItemLeaf(SV_LEDGER_CONFIGURATION_FIELD, _configWire());
    }

    function _manifestLeaf(ClprTypes.ClprEndpointManifest memory m) internal pure returns (bytes memory) {
        return _stateItemLeaf(SV_ENDPOINT_MANIFEST_FIELD, ClprProtobuf.encodeEndpointManifest(m));
    }

    /// @dev Single-leaf StateProof signed under `key`.
    function _singleLeafStateProof(bytes memory leaf, bytes memory key) internal pure returns (bytes memory) {
        bytes memory path = _merklePath(leaf, _sibling(false, ""));
        bytes memory signedBlockProof = PB.encodeBytesField(1, _signatureBy(key));
        return abi.encodePacked(PB.encodeBytesField(1, path), PB.encodeBytesField(2, signedBlockProof));
    }

    /// @dev A config proof envelope carrying only the `ClprLedgerConfiguration` leaf.
    function _configProof() internal pure returns (bytes memory) {
        return HieroProofEnvelope.wrap(_singleLeafStateProof(_configLeaf(), _signerKey()));
    }

    /// @dev Manifest-only StateProof
    function _manifestOnlyStateProof(ClprTypes.ClprEndpointManifest memory m) internal pure returns (bytes memory) {
        return _singleLeafStateProof(_manifestLeaf(m), _signerKey());
    }

    /// @dev Selector helper: ClprHieroStateProof.StateProofPathInvalid is a library error.
    function ClprHieroStateProofPathInvalid() internal pure returns (bytes4) {
        return bytes4(keccak256("StateProofPathInvalid()"));
    }

    /// @dev `MerklePath` with a `state_item_leaf` that hops to path `next`.
    function _hopPath(bytes memory leaf, bytes memory siblingNode, uint64 next) internal pure returns (bytes memory) {
        return abi.encodePacked(
            PB.encodeBytesField(1, siblingNode), PB.encodeVarintField(2, next), PB.encodeBytesField(4, leaf)
        );
    }

    /// @dev Content-free `MerklePath` (a spine path) that ends the chain.
    function _spinePath(bytes memory siblingNode) internal pure returns (bytes memory) {
        return abi.encodePacked(PB.encodeBytesField(1, siblingNode), PB.encodeVarintField(2, uint64(PATH_TERMINATOR)));
    }

    function _node(bytes memory left, bytes memory right) internal pure returns (bytes memory) {
        return abi.encodePacked(sha256(abi.encodePacked(bytes1(0x02), left, right)));
    }

    /// @dev A protobuf `Timestamp` (seconds = 1, nanos = 2): a genuine block-tree leaf with no `StateItem.value`.
    function _timestampLeaf() internal pure returns (bytes memory) {
        return abi.encodePacked(PB.encodeVarintField(1, 1_700_000_000), PB.encodeVarintField(2, 5));
    }

    function _leafHash(bytes memory leaf) internal pure returns (bytes memory) {
        return abi.encodePacked(sha256(abi.encodePacked(bytes1(0x00), leaf)));
    }

    /// @dev A `StateProof` over `paths` (each already a `MerklePath` body), signed with `_signature()`.
    function _signedProof(bytes[] memory paths) internal pure returns (bytes memory out) {
        for (uint256 i = 0; i < paths.length; i++) {
            out = bytes.concat(out, PB.encodeBytesField(1, paths[i]));
        }
        out = bytes.concat(out, PB.encodeBytesField(2, PB.encodeBytesField(1, _signature())));
    }
}
