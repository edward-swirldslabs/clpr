// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroProofIndex} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofIndex.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";
import {HintsVerifierHarness} from "@test/helpers/HintsVerifierHarness.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";

/// @dev Times the index scan and the two Merkle folds inside one frame: the index reads calldata, so the proof has
///      to arrive as calldata.
contract HieroStepsProbe {
    function steps(bytes calldata rawProof)
        external
        view
        returns (uint256 gasIndex, uint256 gasMerkle1, uint256 gasMerkle2, bytes32 blockRoot, bytes memory signature)
    {
        uint256 g0 = gasleft();
        ClprHieroProofIndex.StateProofIndex memory sp = ClprHieroStateProof.index(rawProof);
        gasIndex = g0 - gasleft();

        g0 = gasleft();
        uint256 baseIdx = ClprHieroStateProof.firstStateItemPath(sp);
        blockRoot = ClprHieroMerkleProof.computeChainedRoot(sp, baseIdx);
        gasMerkle1 = g0 - gasleft();

        g0 = gasleft();
        for (uint256 i = 0; i < ClprHieroStateProof.pathCount(sp); i++) {
            if (!ClprHieroStateProof.hasStateItemLeaf(sp, i) || baseIdx == i) continue;
            ClprHieroMerkleProof.computeChainedRoot(sp, i);
        }
        gasMerkle2 = g0 - gasleft();

        signature = ClprHieroStateProof.copySignature(sp);
    }
}

/// @dev Exposes `HieroVerifier._advance`, the provenance-chain walk, for gas measurement.
contract HieroAdvanceHarness is HieroVerifier {
    constructor(HintsVerifier hintsVerifier_) HieroVerifier(hintsVerifier_) {}

    function advance(bytes32 anchorKeyHash, bytes calldata chain) external view returns (bytes32, bytes memory) {
        return _advance(anchorKeyHash, chain);
    }
}

/// @notice Gas usage benchmark for Hiero verifier components.
contract HieroGasBenchmarkTest is Test {
    string internal constant STATE_PROOF_PATH = "test/verifiers/hiero/fixtures/stateProof.bin";
    string internal constant TRUST_ANCHOR_PATH = "test/verifiers/hiero/fixtures/trustAnchor.bin";

    uint256 internal constant HINTS_VK_LEN = 1096;
    uint256 internal constant HINTS_SIG_LEN = 1248;
    /// @dev aggPk (96) || aggWeight (32): the signature prefix the cached-aggregate commitment hashes.
    uint256 internal constant HINTS_AGG_COMMITMENT_LEN = 128;

    HintsVerifierHarness internal hintsHarness;

    function setUp() public {
        hintsHarness = HintsVerifierHarness(deployCode("HintsVerifierHarness.sol:HintsVerifierHarness"));
    }

    function test_hiero_verifier_gas_breakdown() public {
        bytes memory rawProof = vm.readFileBinary(STATE_PROOF_PATH);

        // The "Protobuf decode" row is the index scan: it replaces the struct decode.
        (uint256 gasDecode, uint256 gasMerkle1, uint256 gasMerkle2, bytes32 blockRootHash, bytes memory signature) =
            new HieroStepsProbe().steps(rawProof);
        bytes memory blockRoot = abi.encodePacked(blockRootHash);

        // ── hinTS BLS12-381 (the proof's own block signature) ───────────────
        bytes memory hintsVk = _slice(signature, 0, HINTS_VK_LEN);
        bytes memory hintsSig = _slice(signature, HINTS_VK_LEN, HINTS_SIG_LEN);
        uint256 g0 = gasleft();
        hintsHarness.verifyHintsAggregate(hintsVk, hintsSig, blockRoot);
        uint256 gasHints = g0 - gasleft();

        // ── hinTS on a cache hit: the anchor already records this aggPk || aggWeight as fully verified ──
        bytes32 commitment = keccak256(_slice(hintsSig, 0, HINTS_AGG_COMMITMENT_LEN));
        g0 = gasleft();
        hintsHarness.verifyCachedAggregate(hintsVk, hintsSig, blockRoot, commitment);
        uint256 gasHintsCached = g0 - gasleft();

        uint256 gasTotal = gasDecode + gasMerkle1 + gasMerkle2 + gasHints;
        uint256 gasTotalCached = gasDecode + gasMerkle1 + gasMerkle2 + gasHintsCached;

        console.log("=== Hiero Gas Usage Breakdown ===");
        console.log("Protobuf decode  :", gasDecode);
        console.log("Merkle path 1    :", gasMerkle1);
        console.log("Merkle path 2    :", gasMerkle2);
        console.log("hinTS BLS12-381  :", gasHints);
        console.log("TOTAL            :", gasTotal);
        console.log("=== Cache hit ===");
        console.log("hinTS cached aggregate :", gasHintsCached);
        console.log("TOTAL cache hit        :", gasTotalCached);
    }

    /// @dev No cache hit: the anchor's commitment matches no signature, so the aggregate is fully verified.
    function test_gas_verifyBundle_success() public {
        (HieroVerifier hieroVerifier, bytes memory proof, bytes memory channelContext, bytes32 keyHash) =
            _verifyBundleSetup();
        hieroVerifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), channelContext);
    }

    /// @dev Cache hit: the anchor records the proof's own aggPk || aggWeight, so only the threshold check and the BLS
    ///      pairing run.
    function test_gas_verifyBundle_cacheHit() public {
        (HieroVerifier hieroVerifier, bytes memory proof, bytes memory channelContext, bytes32 keyHash) =
            _verifyBundleSetup();
        bytes memory hintsSig = _slice(proof, proof.length - HINTS_SIG_LEN, HINTS_SIG_LEN);
        bytes memory anchor =
            abi.encodePacked(keyHash, uint256(0), keccak256(_slice(hintsSig, 0, HINTS_AGG_COMMITMENT_LEN)));
        hieroVerifier.verifyBundle(HieroProofEnvelope.wrap(proof), anchor, channelContext);
    }

    /// @dev The real fixture: the block signature closes `stateProof.bin`, which the cache-hit anchor relies on.
    function _verifyBundleSetup()
        internal
        returns (HieroVerifier hieroVerifier, bytes memory proof, bytes memory channelContext, bytes32 keyHash)
    {
        keyHash = bytes32(vm.readFileBinary(TRUST_ANCHOR_PATH));
        proof = vm.readFileBinary(STATE_PROOF_PATH);
        assertEq(keccak256(_slice(proof, proof.length - HINTS_SIG_LEN - HINTS_VK_LEN, HINTS_VK_LEN)), keyHash);
        HintsVerifier hintsVerifier = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        hieroVerifier = HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hintsVerifier))));
        // channelContext = channelId(32) || remoteServiceAddress: the verifier binds the proven
        // ClprChannel leaf to this channel id.
        channelContext = abi.encodePacked(
            bytes32(0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84),
            hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d"
        );
    }

    /// @dev The provenance-chain walk alone (`_advance`), over the native hiero-cryptography chain key0 -> ... -> key8
    ///      in `fixtures/provenance/`, at one link and at `ClprHieroProofCodec.MAX_LINKS`; and a full `verifyBundle`
    ///      that rotates K0 -> K1 -> K2 (`fixtures/rotation/`).
    function test_gas_provenanceChain() public {
        HintsVerifier hintsVerifier = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        HieroAdvanceHarness harness = new HieroAdvanceHarness(hintsVerifier);
        string memory dir = "test/verifiers/hiero/fixtures/provenance/";
        bytes memory head = vm.readFileBinary(string.concat(dir, "key0.bin"));
        bytes32 anchorKeyHash = keccak256(head);

        uint256[2] memory lengths = [uint256(1), 8];
        string[2] memory labels = ["Provenance chain, 1 link   :", "Provenance chain, 8 links  :"];
        for (uint256 n; n < lengths.length; ++n) {
            bytes[] memory keys = new bytes[](lengths[n]);
            bytes[] memory sigs = new bytes[](lengths[n]);
            for (uint256 i; i < lengths[n]; ++i) {
                keys[i] = vm.readFileBinary(string.concat(dir, "key", vm.toString(i + 1), ".bin"));
                sigs[i] = vm.readFileBinary(string.concat(dir, "link", vm.toString(i), ".bin"));
            }
            bytes memory chain = HieroProofEnvelope.encodeChain(head, keys, sigs);
            uint256 g0 = gasleft();
            (bytes32 lastKeyHash,) = harness.advance(anchorKeyHash, chain);
            uint256 gasAdvance = g0 - gasleft();
            assertEq(lastKeyHash, keccak256(keys[lengths[n] - 1]));
            console.log(labels[n], gasAdvance);
        }

        string memory rot = "test/verifiers/hiero/fixtures/rotation/";
        bytes[] memory rotKeys = new bytes[](2);
        bytes[] memory rotSigs = new bytes[](2);
        rotKeys[0] = vm.readFileBinary(string.concat(rot, "key1.bin"));
        rotKeys[1] = vm.readFileBinary(string.concat(rot, "key2.bin"));
        rotSigs[0] = vm.readFileBinary(string.concat(rot, "link01.bin"));
        rotSigs[1] = vm.readFileBinary(string.concat(rot, "link12.bin"));
        bytes memory rotHead = vm.readFileBinary(string.concat(rot, "key0.bin"));
        bytes memory bundle = HieroProofEnvelope.wrapWithChain(
            vm.readFileBinary(string.concat(rot, "bundle-k2.bin")),
            HieroProofEnvelope.encodeChain(rotHead, rotKeys, rotSigs)
        );
        bytes memory channelContext = abi.encodePacked(
            bytes32(0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84),
            hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d"
        );
        uint256 g1 = gasleft();
        harness.verifyBundle(bundle, HieroAnchor.uncached(keccak256(rotHead)), channelContext);
        console.log("verifyBundle, 2-link chain :", g1 - gasleft());
    }

    function _slice(bytes memory data, uint256 offset, uint256 length) internal pure returns (bytes memory out) {
        out = new bytes(length);
        for (uint256 i = 0; i < length; i++) {
            out[i] = data[offset + i];
        }
    }
}
