// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroProofIndex} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofIndex.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {HintsVerifierHarness} from "@test/helpers/HintsVerifierHarness.sol";
import {CalldataGas} from "@test/helpers/CalldataGas.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";

/// @notice Component entry points so each `HieroVerifier.verifyBundle` step runs as its own call frame.
contract HieroParts {
    function decode(bytes calldata proof) external pure returns (uint256 paths, uint256 sigLen) {
        ClprHieroProofIndex.StateProofIndex memory sp = ClprHieroStateProof.index(proof);
        return (ClprHieroStateProof.pathCount(sp), sp.sigLength);
    }

    function decodeAndRoot(bytes calldata proof) external view returns (bytes memory root, bytes memory sig) {
        ClprHieroProofIndex.StateProofIndex memory sp = ClprHieroStateProof.index(proof);
        uint256 baseIdx = ClprHieroStateProof.firstStateItemPath(sp);
        return
            (
                abi.encodePacked(ClprHieroMerkleProof.computeChainedRoot(sp, baseIdx)),
                ClprHieroStateProof.copySignature(sp)
            );
    }

    function decodeAndExtract(bytes calldata proof, bytes32 root)
        external
        view
        returns (uint256 nMsgs, uint256 leafPaths)
    {
        ClprHieroProofIndex.StateProofIndex memory sp = ClprHieroStateProof.index(proof);
        (, bytes[] memory payloads,,,) = ClprHieroStateProof.extractDecodedQueueData(sp, root);
        for (uint256 i = 0; i < ClprHieroStateProof.pathCount(sp); i++) {
            if (ClprHieroStateProof.hasStateItemLeaf(sp, i)) leafPaths++;
        }
        return (payloads.length, leafPaths);
    }
}

/// @notice Measurement suite behind `verifiers/hiero/GAS_REPORT.md`, over the real `stateProof.bin`.
contract HieroGasReportTest is Test {
    string internal constant STATE_PROOF_PATH = "test/verifiers/hiero/fixtures/stateProof.bin";
    string internal constant TRUST_ANCHOR_PATH = "test/verifiers/hiero/fixtures/trustAnchor.bin";

    HieroVerifier internal hiero;
    HintsVerifier internal hints;
    HieroParts internal parts;
    HintsVerifierHarness internal hintsH;
    bytes internal proof;
    bytes internal anchor;
    /// @dev channelId(32) || remoteServiceAddress of the fixture's proven ClprChannel leaf; the verifier
    ///      binds that leaf to this channel id.
    bytes internal channelContext;

    function setUp() public {
        proof = vm.readFileBinary(STATE_PROOF_PATH);
        anchor = HieroAnchor.uncached(vm.readFileBinary(TRUST_ANCHOR_PATH));
        channelContext = abi.encodePacked(
            bytes32(0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84),
            hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d"
        );
        hints = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        hiero = HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hints))));
        parts = new HieroParts();
        hintsH = HintsVerifierHarness(deployCode("HintsVerifierHarness.sol:HintsVerifierHarness"));
    }

    function test_report() public view {
        bytes memory p = proof;
        bytes memory envelope = HieroProofEnvelope.wrap(p);
        bytes memory a = anchor;

        console2.log("proof bytes", envelope.length);
        console2.log("calldata gas proof", CalldataGas.eip2028(envelope));
        console2.log("calldata gas anchor(keccak vk)", CalldataGas.eip2028(a));

        (ClprTypes.QueueMetadata memory md, bytes[] memory msgs,,,) = hiero.verifyBundle(envelope, a, channelContext);
        console2.log("verifyBundle", vm.lastCallGas().gasTotalUsed);
        console2.log("  messages", msgs.length);
        console2.log("  state", uint256(md.state));
        hiero.verifyBundle(envelope, a, channelContext);
        console2.log("verifyBundle repeat (warm)", vm.lastCallGas().gasTotalUsed);

        // Components, each its own call frame.
        (uint256 nPaths, uint256 sigLen) = parts.decode(p);
        uint256 gDecode = vm.lastCallGas().gasTotalUsed;
        console2.log("decode", gDecode);
        console2.log("  paths", nPaths);
        console2.log("  sigLen", sigLen);

        (bytes memory root, bytes memory sig) = parts.decodeAndRoot(p);
        uint256 gRoot = vm.lastCallGas().gasTotalUsed;
        console2.log("decode + block root", gRoot);

        // casting to 'bytes32' is safe because `root` is a 32-byte SHA-256 block root.
        // forge-lint: disable-next-line(unsafe-typecast)
        (uint256 nMsgs, uint256 leafPaths) = parts.decodeAndExtract(p, bytes32(root));
        uint256 gExtract = vm.lastCallGas().gasTotalUsed;
        console2.log("decode + extract", gExtract);
        console2.log("  msgs", nMsgs);
        console2.log("  leafPaths", leafPaths);

        bytes memory vk = _slice(sig, 0, 1096);
        bytes memory hsig = _slice(sig, 1096, 1248);
        hints.verifyAggregate(vk, hsig, root);
        console2.log("HintsVerifier.verifyAggregate", vm.lastCallGas().gasTotalUsed);

        hintsH.verifyHintsAggregate(vk, hsig, root);
        console2.log("hinTS aggregate (real proof)", vm.lastCallGas().gasTotalUsed);
    }

    function test_steadyCold() public view {
        bytes memory p = HieroProofEnvelope.wrap(proof);
        hiero.verifyBundle(p, anchor, channelContext);
        console2.log("verifyBundle cold", vm.lastCallGas().gasTotalUsed);
    }

    /// @dev Cold `verifyBundle` whose anchor already records the proof's aggPk || aggWeight: only the threshold check
    ///      and the BLS pairing run.
    function test_steadyCold_cacheHit() public {
        bytes memory signature = new HieroProofHarness().signature(proof);
        bytes memory hitAnchor = abi.encodePacked(
            bytes32(vm.readFileBinary(TRUST_ANCHOR_PATH)), uint256(0), keccak256(_slice(signature, 1096, 128))
        );
        hiero.verifyBundle(HieroProofEnvelope.wrap(proof), hitAnchor, channelContext);
        console2.log("verifyBundle cold, cache hit", vm.lastCallGas().gasTotalUsed);
    }

    /// @dev Rotation bundles from `fixtures/rotation`: the channel at K0, the block signed by K1 (one link) or K2 (two).
    function test_rotation() public view {
        string memory dir = "test/verifiers/hiero/fixtures/rotation/";
        bytes[] memory keys = new bytes[](2);
        bytes[] memory sigs = new bytes[](2);
        keys[0] = vm.readFileBinary(string.concat(dir, "key1.bin"));
        keys[1] = vm.readFileBinary(string.concat(dir, "key2.bin"));
        sigs[0] = vm.readFileBinary(string.concat(dir, "link01.bin"));
        sigs[1] = vm.readFileBinary(string.concat(dir, "link12.bin"));
        bytes memory head = vm.readFileBinary(string.concat(dir, "key0.bin"));
        bytes memory k0Anchor = HieroAnchor.uncached(keccak256(head));

        bytes[] memory oneKey = new bytes[](1);
        bytes[] memory oneSig = new bytes[](1);
        (oneKey[0], oneSig[0]) = (keys[0], sigs[0]);
        bytes memory oneLink = HieroProofEnvelope.wrapWithChain(
            vm.readFileBinary(string.concat(dir, "bundle-k1.bin")), HieroProofEnvelope.encodeChain(head, oneKey, oneSig)
        );
        hiero.verifyBundle(oneLink, k0Anchor, channelContext);
        console2.log("verifyBundle, 1-link rotation", vm.lastCallGas().gasTotalUsed);
        console2.log("  calldata gas proof", CalldataGas.eip2028(oneLink));

        bytes memory twoLinks = HieroProofEnvelope.wrapWithChain(
            vm.readFileBinary(string.concat(dir, "bundle-k2.bin")), HieroProofEnvelope.encodeChain(head, keys, sigs)
        );
        hiero.verifyBundle(twoLinks, k0Anchor, channelContext);
        console2.log("verifyBundle, 2-link rotation", vm.lastCallGas().gasTotalUsed);
        console2.log("  calldata gas proof", CalldataGas.eip2028(twoLinks));

        bytes memory config = HieroProofEnvelope.wrap(vm.readFileBinary(string.concat(dir, "config-k2.bin")));
        hiero.verifyConfig(config, bytes32(0), "");
        console2.log("verifyConfig, config + embedded manifest", vm.lastCallGas().gasTotalUsed);
        console2.log("  calldata gas proof", CalldataGas.eip2028(config));
    }

    function _slice(bytes memory d, uint256 o, uint256 l) internal pure returns (bytes memory out) {
        out = new bytes(l);
        for (uint256 i = 0; i < l; i++) {
            out[i] = d[o + i];
        }
    }
}
