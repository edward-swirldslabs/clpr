// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {console2} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {CalldataGas} from "@test/helpers/CalldataGas.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {MinimalMockApplication} from "@test/mocks/MinimalMockApplication.sol";
import {MinimalMockConnector} from "@test/mocks/MinimalMockConnector.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {HieroSubmitGasReportTest, HieroGasProof} from "./HieroTxGasReport.t.sol";

/// @notice Behind `verifiers/hiero/GAS_REPORT.md` §1.2: the whole `submitBundle` transaction for N inbound DATA
///         messages as the number of siblings per `MerklePath` varies.
/// @dev Each row is a real `ClprService.submitBundle` over the real `HieroVerifier`. Only the hinTS aggregate is
///      mocked, so its real cost (`HieroTxGasReportTest.test_txReport`, "hinTS aggregate, standalone frame") has to
///      be added to `verifyBundle` and to the execution; it verifies a 32-byte root, so it does not depend on the
///      sibling count or on N. The log prints, per row: proof bytes, `verifyBundle` and `submitBundle` gas with
///      the aggregate mocked, and the EIP-2028 gas of the `submitBundle(channelId, proof)` payload. Execution is
///      `submitBundle` + aggregate, service overhead is `submitBundle` - `verifyBundle`, and the total adds the
///      calldata and the 21,000 transaction base. One test per sibling count, because the proofs of one test
///      share its memory and a single test over every depth runs out of it.
contract HieroTxSiblingsGasReportTest is HieroSubmitGasReportTest {
    /// @dev One `MerklePath` with `depth` siblings, 32-byte hashes, ending its chain.
    function _depthPath(bytes memory leaf, bytes memory bottom, uint256 depth) internal pure returns (bytes memory) {
        bytes memory body = PB.encodeBytesField(1, bottom);
        for (uint256 k = 2; k <= depth; k++) {
            body = bytes.concat(
                body, PB.encodeBytesField(1, HieroGasProof.node(k % 2 == 0, abi.encodePacked(keccak256(abi.encode(k)))))
            );
        }
        return PB.encodeBytesField(
            1, abi.encodePacked(body, PB.encodeVarintField(2, uint64(type(uint32).max)), PB.encodeBytesField(4, leaf))
        );
    }

    /// @dev Channel path first (its root is the block root), then the `n` message paths; the last converges to it.
    function _depthBundle(uint64 n, uint256 depth, address app, bytes32 cid) internal returns (bytes memory) {
        bytes[] memory leaves = new bytes[](n);
        bytes32 running;
        for (uint64 i = 1; i <= n; i++) {
            bytes memory payload =
                ClprProtobuf.encodeDataMessage(cid, abi.encodePacked(app), abi.encodePacked(owner), hex"ab");
            running = sha256(abi.encodePacked(running, sha256(payload)));
            leaves[i - 1] = HieroGasProof.messageLeaf(i, payload, running);
        }
        bytes memory channelLeaf = _patchedChannel(n, running);
        bytes memory channelBottom = HieroGasProof.node(true, HieroGasProof.leafHash(channelLeaf));
        bytes memory wire =
            _depthPath(channelLeaf, HieroGasProof.node(false, HieroGasProof.leafHash(leaves[n - 1])), depth);
        for (uint64 i = 0; i + 1 < n; i++) {
            wire = bytes.concat(wire, _depthPath(leaves[i], channelBottom, depth));
        }
        wire = bytes.concat(wire, _depthPath(leaves[n - 1], channelBottom, depth));
        bytes memory signature = new HieroProofHarness().signature(_loadProof());
        return
            HieroProofEnvelope.wrap(abi.encodePacked(wire, PB.encodeBytesField(2, PB.encodeBytesField(1, signature))));
    }

    function _runDepth(uint256 depth) internal {
        MinimalMockApplication app = new MinimalMockApplication();
        app.setResponse(hex"504F4E47");
        vm.mockCall(address(hintsVerifier), abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector), "");
        MinimalMockConnector minimal = new MinimalMockConnector();
        bytes32 cid = ConnectorRegistrar.registerWithSalt(
            IClprService(address(service)),
            channelId,
            keccak256("hiero-gas-minimal-connector"),
            bytes32(uint256(1)),
            address(minimal),
            owner,
            0
        );
        vm.deal(address(minimal), 100 ether);
        bytes memory ctx = ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({
                channelId: 0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84,
                remoteServiceAddress: PEER_SERVICE_ADDRESS
            })
        );

        uint64[3] memory ns = [uint64(1), 10, 20];
        for (uint256 j = 0; j < ns.length; j++) {
            uint256 snap = vm.snapshotState();
            bytes memory envelope = _depthBundle(ns[j], depth, address(app), cid);

            hieroVerifier.verifyBundle(envelope, HieroAnchor.uncached(_loadTrustAnchor()), ctx);
            uint256 gVerify = vm.lastCallGas().gasTotalUsed;
            service.submitBundle(channelId, envelope);
            uint256 gSubmit = vm.lastCallGas().gasTotalUsed;
            assertEq(service.getChannel(channelId).receivedMessageId, ns[j], "all messages delivered");

            console2.log("siblings / N", depth, ns[j]);
            console2.log("  proof bytes", envelope.length);
            console2.log("  verifyBundle (hinTS mocked)", gVerify);
            console2.log("  submitBundle (hinTS mocked)", gSubmit);
            console2.log(
                "  submitBundle tx calldata gas",
                CalldataGas.eip2028(abi.encodeCall(service.submitBundle, (channelId, envelope)))
            );
            vm.revertToState(snap);
        }
    }

    function test_gas_txBySiblings_30() public {
        _runDepth(30);
    }

    function test_gas_txBySiblings_31() public {
        _runDepth(31);
    }

    function test_gas_txBySiblings_32() public {
        _runDepth(32);
    }

    function test_gas_txBySiblings_35() public {
        _runDepth(35);
    }

    function test_gas_txBySiblings_40() public {
        _runDepth(40);
    }
}
