// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {
    HintsVerifier,
    HINTS_VK_LEN,
    HINTS_SIG_LEN,
    HINTS_AGG_COMMITMENT_LEN
} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";

/// @dev `HintsVerifier.verifyCachedAggregate` on the real `stateProof.bin` signature.
contract HintsCachedAggregateTest is Test {
    HintsVerifier internal hints;
    HieroProofHarness internal proofs;
    bytes internal vk;
    bytes internal sig;
    bytes internal root;
    bytes32 internal commitment;

    function setUp() public {
        hints = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        proofs = new HieroProofHarness();
        (vk, sig, root) = _load("test/verifiers/hiero/fixtures/stateProof.bin");
        commitment = _commitment(sig);
    }

    function test_matchingCommitment_succeeds() public view {
        hints.verifyCachedAggregate(vk, sig, root, commitment);
    }

    function test_emptyMessage_reverts() public {
        vm.expectRevert(HintsVerifier.HieroHintsEmptyMessage.selector);
        hints.verifyCachedAggregate(vk, sig, "", commitment);
    }

    function test_badVkLength_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadVkLen.selector, HINTS_VK_LEN - 1));
        hints.verifyCachedAggregate(_slice(vk, 0, HINTS_VK_LEN - 1), sig, root, commitment);
    }

    function test_badSigLength_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadSigLen.selector, HINTS_SIG_LEN - 1));
        hints.verifyCachedAggregate(vk, _slice(sig, 0, HINTS_SIG_LEN - 1), root, commitment);
    }

    /// @dev A different aggregate weight changes the commitment, so a proven key cannot be paired with another weight.
    function test_weightOutsideCommitment_reverts() public {
        bytes memory tampered = bytes.concat(sig);
        tampered[96] = bytes1(uint8(tampered[96]) - 1);
        vm.expectRevert(HintsVerifier.HieroHintsAggregateCommitmentMismatch.selector);
        hints.verifyCachedAggregate(vk, tampered, root, commitment);
    }

    /// @dev stateProof-belowThreshold.bin is signed by 1 of 4 equal-weight nodes; its own commitment still fails the
    ///      threshold.
    function test_belowThreshold_reverts() public {
        (bytes memory lowVk, bytes memory lowSig, bytes memory lowRoot) =
            _load("test/verifiers/hiero/fixtures/stateProof-belowThreshold.bin");
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        hints.verifyCachedAggregate(lowVk, lowSig, lowRoot, _commitment(lowSig));
    }

    function test_wrongMessage_failsPairing() public {
        vm.expectRevert(HintsVerifier.HieroHintsFinalPairingFailed.selector);
        hints.verifyCachedAggregate(vk, sig, abi.encodePacked(bytes32(uint256(1))), commitment);
    }

    function _load(string memory path)
        internal
        view
        returns (bytes memory hintVk, bytes memory hintSig, bytes memory r)
    {
        bytes memory proof = vm.readFileBinary(path);
        bytes memory signature = proofs.signature(proof);
        hintVk = _slice(signature, 0, HINTS_VK_LEN);
        hintSig = _slice(signature, HINTS_VK_LEN, HINTS_SIG_LEN);
        r = abi.encodePacked(proofs.blockRoot(proof));
    }

    function _commitment(bytes memory hintSig) internal pure returns (bytes32) {
        return keccak256(_slice(hintSig, 0, HINTS_AGG_COMMITMENT_LEN));
    }

    function _slice(bytes memory d, uint256 o, uint256 l) internal pure returns (bytes memory out) {
        out = new bytes(l);
        for (uint256 i = 0; i < l; i++) {
            out[i] = d[o + i];
        }
    }
}
