// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {CalldataGas} from "@test/helpers/CalldataGas.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";
import {MinimalMockApplication} from "@test/mocks/MinimalMockApplication.sol";
import {MinimalMockConnector} from "@test/mocks/MinimalMockConnector.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {HieroSubmitBundleTest} from "@test/logic/bundle-logic/HieroSubmitBundle.t.sol";

/// @dev Synthetic Hiero state proofs for gas measurement: the channel path first (its root is the block root),
///      then the message paths, the last of which converges to that root. Every path has `DEPTH` siblings, the
///      real fixture's deeper (31-sibling) path, and the block signature is supplied by the caller.
library HieroGasProof {
    uint256 internal constant DEPTH = 31;

    function stateItemLeaf(uint64 svField, bytes memory inner) internal pure returns (bytes memory) {
        return PB.encodeBytesField(3, PB.encodeBytesField(svField, inner));
    }

    /// @dev A `ClprMessageValue` state-item leaf keyed by `id`.
    function messageLeaf(uint64 id, bytes memory payload, bytes32 runningHash) internal pure returns (bytes memory) {
        bytes memory msgWire =
            abi.encodePacked(PB.encodeBytesField(1, payload), PB.encodeBytesField(2, abi.encodePacked(runningHash)));
        bytes memory key = PB.encodeBytesField(2, PB.encodeBytesField(62, PB.encodeVarintField(2, id)));
        return bytes.concat(key, stateItemLeaf(62, msgWire));
    }

    function node(bool isLeft, bytes memory hash_) internal pure returns (bytes memory) {
        return abi.encodePacked(PB.encodeVarintField(1, isLeft ? 1 : 0), PB.encodeBytesField(2, hash_));
    }

    function leafHash(bytes memory leaf) internal pure returns (bytes memory) {
        return abi.encodePacked(sha256(abi.encodePacked(bytes1(0x00), leaf)));
    }

    function path(bytes memory leaf, bytes memory bottom) internal pure returns (bytes memory) {
        bytes memory body = PB.encodeBytesField(1, bottom);
        for (uint256 k = 2; k <= DEPTH; k++) {
            body = bytes.concat(
                body, PB.encodeBytesField(1, node(k % 2 == 0, abi.encodePacked(keccak256(abi.encode(k)))))
            );
        }
        return PB.encodeBytesField(
            1, abi.encodePacked(body, PB.encodeVarintField(2, uint64(type(uint32).max)), PB.encodeBytesField(4, leaf))
        );
    }

    /// @param leaves Message leaves in id order; must be non-empty.
    function stateProof(bytes memory channelLeaf, bytes[] memory leaves, bytes memory signature)
        internal
        pure
        returns (bytes memory)
    {
        uint256 n = leaves.length;
        bytes memory wire = path(channelLeaf, node(false, leafHash(leaves[n - 1])));
        for (uint256 i = 0; i + 1 < n; i++) {
            wire = bytes.concat(wire, path(leaves[i], node(true, leafHash(channelLeaf))));
        }
        wire = bytes.concat(wire, path(leaves[n - 1], node(true, leafHash(channelLeaf))));
        return abi.encodePacked(wire, PB.encodeBytesField(2, PB.encodeBytesField(1, signature)));
    }
}

/// @notice The two real-proof anchors of `verifiers/hiero/GAS_REPORT.md` §1: the real hinTS aggregate in its own
///         frame, and the real N = 1 `verifyBundle` with its calldata.
contract HieroTxGasReportTest is Test {
    string internal constant STATE_PROOF_PATH = "test/verifiers/hiero/fixtures/stateProof.bin";
    string internal constant TRUST_ANCHOR_PATH = "test/verifiers/hiero/fixtures/trustAnchor.bin";

    function test_txReport() public {
        bytes memory realProof = vm.readFileBinary(STATE_PROOF_PATH);
        bytes memory anchor = HieroAnchor.uncached(vm.readFileBinary(TRUST_ANCHOR_PATH));
        bytes memory ctx = abi.encodePacked(
            bytes32(0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84),
            hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d"
        );
        HintsVerifier hints = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        HieroVerifier verifier =
            HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hints))));

        // Real hinTS aggregate: the fixture's own key, signature and root, in a standalone frame.
        HieroProofHarness proofs = new HieroProofHarness();
        bytes memory signature = proofs.signature(realProof);
        hints.verifyAggregate(
            _slice(signature, 0, 1096), _slice(signature, 1096, 1248), abi.encodePacked(proofs.blockRoot(realProof))
        );
        console2.log("hinTS aggregate, standalone frame", vm.lastCallGas().gasTotalUsed);

        bytes memory envelope = HieroProofEnvelope.wrap(realProof);
        verifier.verifyBundle(envelope, anchor, ctx);
        console2.log("REAL verifyBundle N=1 (fixture), no cache hit", vm.lastCallGas().gasTotalUsed);
        console2.log("  real proof bytes", envelope.length);
        bytes32 channelId = bytes32(0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84);
        console2.log(
            "  real submitBundle tx calldata gas",
            CalldataGas.eip2028(abi.encodeWithSignature("submitBundle(bytes32,bytes)", channelId, envelope))
        );
    }

    function _slice(bytes memory d, uint256 o, uint256 l) internal pure returns (bytes memory out) {
        out = new bytes(l);
        for (uint256 i = 0; i < l; i++) {
            out[i] = d[o + i];
        }
    }
}

/// @notice Real `submitBundle` through `ClprService`: the N = 1 execution total with the real fixture, and the
///         service overhead (`submitBundle` minus `verifyBundle`) for N inbound DATA messages through the real
///         `HieroVerifier` with only the hinTS aggregate mocked.
contract HieroSubmitGasReportTest is HieroSubmitBundleTest {
    /// @dev hintSig offset within the block signature, and the aggPk || aggWeight prefix the commitment hashes.
    uint256 internal constant HINTS_VK_LEN = 1096;
    uint256 internal constant HINTS_AGG_COMMITMENT_LEN = 128;

    /// @dev Cache hit: the channel's anchor already records the fixture signature's aggPk || aggWeight, so the
    ///      bundle runs only the threshold check and the BLS pairing and leaves the anchor as it is.
    function test_gas_submitBundle_n1_cacheHit() public {
        bytes memory proof = _loadProof();
        bytes memory signature = new HieroProofHarness().signature(proof);
        bytes memory anchor = abi.encodePacked(
            bytes32(_loadTrustAnchor()),
            uint256(0),
            keccak256(_slice(signature, HINTS_VK_LEN, HINTS_AGG_COMMITMENT_LEN))
        );
        _storeTrustAnchor(anchor);

        bytes memory envelope = HieroProofEnvelope.wrap(proof);
        vm.expectCall(address(hintsVerifier), abi.encodeWithSelector(HintsVerifier.verifyCachedAggregate.selector), 1);
        vm.expectCall(address(hintsVerifier), abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector), 0);
        service.submitBundle(channelId, envelope);
        console2.log("submitBundle execution, N=1 (real), cache hit", vm.lastCallGas().gasTotalUsed);
        assertEq(service.getChannel(channelId).trustAnchor, anchor, "a hit leaves the anchor as it is");
    }

    function test_gas_submitBundle_n1_real() public {
        bytes memory envelope = HieroProofEnvelope.wrap(_loadProof());
        service.submitBundle(channelId, envelope);
        uint256 gSubmit = vm.lastCallGas().gasTotalUsed;
        console2.log("submitBundle execution, N=1 (real), no cache hit", gSubmit);
        console2.log(
            "  submitBundle tx calldata gas",
            CalldataGas.eip2028(abi.encodeCall(service.submitBundle, (channelId, envelope)))
        );
    }

    /// @dev Fixture channel leaf where the peer has sent `n` messages and acknowledged none of ours, so the bundle is
    ///      pure inbound delivery.
    function _patchedChannel(uint64 n, bytes32 sentHash) internal returns (bytes memory) {
        HieroProofHarness proofs = new HieroProofHarness();
        bytes memory proof = _loadProof();
        bytes memory wire;
        for (uint256 i = 0; i < proofs.pathCount(proof); i++) {
            bytes memory sv = ClprHieroStateProof.extractStateItemValue(proofs.stateItemLeaf(proof, i));
            if (sv.length != 0 && ClprHieroStateProof.readFirstVarintTag(sv) == ClprHieroStateProof.SV_CHANNEL_TAG) {
                wire = ClprHieroStateProof.unwrapStateValueField(sv);
                break;
            }
        }
        require(wire.length != 0, "fixture has no channel leaf");
        bytes memory out;
        uint256 pos;
        while (pos < wire.length) {
            uint256 start = pos;
            uint64 field;
            uint8 wireType;
            (field, wireType, pos) = PB.decodeFieldKey(wire, pos);
            pos = PB.skipField(wire, pos, wireType);
            if (field == 8 || field == 10 || field == 11 || field == 12) continue;
            bytes memory raw = new bytes(pos - start);
            for (uint256 j = 0; j < raw.length; j++) {
                raw[j] = wire[start + j];
            }
            out = bytes.concat(out, raw);
        }
        out = abi.encodePacked(
            out,
            PB.encodeVarintField(8, n + 1),
            PB.encodeBytesField(10, abi.encodePacked(sentHash)),
            PB.encodeVarintField(11, 0),
            PB.encodeBytesField(12, abi.encodePacked(bytes32(0)))
        );
        return HieroGasProof.stateItemLeaf(60, out);
    }

    /// @dev Peer-to-us proof carrying `n` DATA messages for connector `cid` and a live application.
    function _dataBundle(uint64 n, address app, bytes32 cid) internal returns (bytes memory) {
        bytes[] memory leaves = new bytes[](n);
        bytes32 running;
        for (uint64 i = 1; i <= n; i++) {
            bytes memory payload =
                ClprProtobuf.encodeDataMessage(cid, abi.encodePacked(app), abi.encodePacked(owner), hex"ab");
            running = sha256(abi.encodePacked(running, sha256(payload)));
            leaves[i - 1] = HieroGasProof.messageLeaf(i, payload, running);
        }
        bytes memory signature = new HieroProofHarness().signature(_loadProof());
        return HieroProofEnvelope.wrap(HieroGasProof.stateProof(_patchedChannel(n, running), leaves, signature));
    }

    /// @dev Service overhead for N inbound DATA messages to connector `cid`, each from a pristine state.
    function _slope(string memory label, bytes32 cid, address app) internal {
        console2.log(label);
        uint64[5] memory ns = [uint64(1), 2, 5, 10, 20];
        for (uint256 i = 0; i < ns.length; i++) {
            uint256 snap = vm.snapshotState();
            bytes memory envelope = _dataBundle(ns[i], app, cid);
            bytes memory ctx = ClprTypes.encodeChannelContext(
                ClprTypes.ChannelContext({
                    channelId: 0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84,
                    remoteServiceAddress: PEER_SERVICE_ADDRESS
                })
            );

            hieroVerifier.verifyBundle(envelope, HieroAnchor.uncached(_loadTrustAnchor()), ctx);
            uint256 gVerify = vm.lastCallGas().gasTotalUsed;

            service.submitBundle(channelId, envelope);
            uint256 gSubmit = vm.lastCallGas().gasTotalUsed;
            assertEq(service.getChannel(channelId).receivedMessageId, ns[i], "all messages delivered");

            console2.log("  N", ns[i]);
            console2.log("    verifyBundle", gVerify);
            console2.log("    submitBundle", gSubmit);
            console2.log("    service overhead", gSubmit - gVerify);
            console2.log(
                "    submitBundle tx calldata gas",
                CalldataGas.eip2028(abi.encodeCall(service.submitBundle, (channelId, envelope)))
            );
            vm.revertToState(snap);
        }
    }

    /// @dev Both connectors deliver to the same application. `MinimalMockConnector` is the one the Ethereum report's
    ///      slope was measured with; `MockClprConnector` is the connector this suite's channel is set up with.
    function test_gas_serviceOverheadSlope() public {
        MinimalMockApplication app = new MinimalMockApplication();
        app.setResponse(hex"504F4E47");
        vm.mockCall(address(hintsVerifier), abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector), "");

        MinimalMockConnector minimal = new MinimalMockConnector();
        bytes32 minimalId = ConnectorRegistrar.registerWithSalt(
            IClprService(address(service)),
            channelId,
            keccak256("hiero-gas-minimal-connector"),
            bytes32(uint256(1)),
            address(minimal),
            owner,
            0
        );
        vm.deal(address(minimal), 100 ether);
        vm.deal(address(connector), 100 ether);

        _slope("MinimalMockConnector", minimalId, address(app));
        _slope("MockClprConnector", connectorId, address(app));
    }

    function _slice(bytes memory d, uint256 o, uint256 l) internal pure returns (bytes memory out) {
        out = new bytes(l);
        for (uint256 i = 0; i < l; i++) {
            out[i] = d[o + i];
        }
    }
}
