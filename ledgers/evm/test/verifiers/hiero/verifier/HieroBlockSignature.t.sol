// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {console} from "forge-std/console.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ClprHieroProofCodec} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofCodec.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";

/// @dev Exposes `HieroVerifier._verifyBlockSignature` for direct framing tests.
contract HieroVerifierHarness is HieroVerifier {
    constructor(HintsVerifier hintsVerifier) HieroVerifier(hintsVerifier) {}

    function verifyBlockSignature(bytes memory blockSignature, bytes memory blockRoot, bytes32 trustedVkHash)
        external
        view
    {
        // casting to 'bytes32' is safe because the callers pass a 32-byte block root.
        // forge-lint: disable-next-line(unsafe-typecast)
        _verifyBlockSignature(blockSignature, bytes32(blockRoot), trustedVkHash);
    }
}

contract HieroVerifierBlockSignatureTest is Test {
    HieroVerifierHarness internal harness;
    HieroProofHarness internal proofs = new HieroProofHarness();
    bytes internal pinnedKey;
    uint256 internal constant BLOCK_SIGNATURE_LEN = 2344;
    bytes internal constant BLOCK_ROOT = new bytes(32);

    function setUp() public {
        pinnedKey = vm.readFileBinary("test/verifiers/hiero/fixtures/hintsVk.bin");
        HintsVerifier hintsVerifier = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        harness = new HieroVerifierHarness(hintsVerifier);
    }

    function _fixture() internal view returns (bytes memory sig, bytes memory root) {
        bytes memory proof = vm.readFileBinary("test/verifiers/hiero/fixtures/stateProof.bin");
        return (proofs.signature(proof), abi.encodePacked(proofs.root(proof, 0)));
    }

    function test_realFixture_succeeds() public view {
        (bytes memory sig, bytes memory root) = _fixture();
        harness.verifyBlockSignature(sig, root, keccak256(pinnedKey));
    }

    function test_wrongSigLength_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(HieroVerifier.ClprHieroSignatureLength.selector, uint256(100)));
        harness.verifyBlockSignature(new bytes(100), BLOCK_ROOT, keccak256(pinnedKey));
    }

    /// @dev The V1 WRAPS-settled length is rejected.
    function test_v1WrapsLength_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(HieroVerifier.ClprHieroSignatureLength.selector, uint256(3432)));
        harness.verifyBlockSignature(new bytes(3432), BLOCK_ROOT, keccak256(pinnedKey));
    }

    /// @dev The native signature with its 11,368-byte WRAPS proof appended is rejected; the proof carries
    ///      only hintVk || hintSig.
    function test_withWrapsSuffix_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(HieroVerifier.ClprHieroSignatureLength.selector, uint256(13712)));
        harness.verifyBlockSignature(new bytes(13712), BLOCK_ROOT, keccak256(pinnedKey));
    }

    function test_untrustedVk_reverts() public {
        vm.expectRevert(HieroVerifier.ClprHieroHintsUntrustedVk.selector);
        harness.verifyBlockSignature(new bytes(BLOCK_SIGNATURE_LEN), BLOCK_ROOT, keccak256("another key"));
    }

    /// @dev The split hands `HintsVerifier` the exact aggregate bytes: one flipped evaluation byte fails it.
    function test_tamperedAggregate_reverts() public {
        (bytes memory sig, bytes memory root) = _fixture();
        sig[1096 + 1216] ^= 0x01;
        vm.expectRevert(HintsVerifier.HieroHintsMergedRelationFailed.selector);
        harness.verifyBlockSignature(sig, root, keccak256(pinnedKey));
    }
}
