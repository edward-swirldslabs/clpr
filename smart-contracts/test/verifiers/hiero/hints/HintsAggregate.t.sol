// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/libraries/proof/beacon/ClprBls12381.sol";
import {HintsNativeFixture} from "./HintsNativeFixture.sol";

/// @dev Tests for HintsVerifier input-validation paths that are unreachable
///      from the happy path (test_verifyAggregate_realFixture_succeeds) but exercisable via crafted inputs.
contract HintsAggregateTest is Test {
    HintsVerifier internal hintsVerifier;
    HieroProofHarness internal proofs = new HieroProofHarness();

    /// @dev hintVk (1096) || hintSig (1248)
    uint256 internal constant BLOCK_SIGNATURE_LEN = 2344;
    uint256 internal constant HINTS_VK_LEN = 1096;
    /// @dev Absolute offset of hintSig's aggWeight (hintSig offset 96).
    uint256 internal constant AGG_WEIGHT = HINTS_VK_LEN + 96;
    /// @dev Absolute offset of hintSig's aggPk x coordinate (hintSig offset 0).
    uint256 internal constant AGG_PK = HINTS_VK_LEN;
    /// @dev Absolute offset of hintSig's aggSig (hintSig offset 128).
    uint256 internal constant AGG_SIG = HINTS_VK_LEN + 128;

    /// @dev Standard 32-byte block root (SHA-256 length)
    bytes internal constant GOOD_BLOCK_ROOT = new bytes(32);

    function setUp() public {
        hintsVerifier = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
    }

    /// @dev Splits a compact block signature `sig` (hintVk || hintSig) and verifies its aggregate over `root`.
    function _verify(bytes memory sig, bytes memory root) internal view {
        bytes memory vk = new bytes(HINTS_VK_LEN);
        bytes memory hintSig = new bytes(sig.length - HINTS_VK_LEN);
        for (uint256 i = 0; i < sig.length; i++) {
            if (i < HINTS_VK_LEN) vk[i] = sig[i];
            else hintSig[i - HINTS_VK_LEN] = sig[i];
        }
        hintsVerifier.verifyAggregate(vk, hintSig, root);
    }

    function _fixture() internal view returns (bytes memory sig, bytes memory root) {
        bytes memory proof = vm.readFileBinary("test/verifiers/hiero/fixtures/stateProof.bin");
        return (proofs.signature(proof), abi.encodePacked(proofs.root(proof, 0)));
    }

    // ── real fixture

    function test_verifyAggregate_realFixture_succeeds() public view {
        (bytes memory sig, bytes memory root) = _fixture();
        _verify(sig, root);
    }

    function test_verifyAggregate_realFixture_wrongRoot_reverts() public {
        (bytes memory sig, bytes memory root) = _fixture();
        root[0] ^= 0x01;
        vm.expectRevert(HintsVerifier.HieroHintsFinalPairingFailed.selector);
        _verify(sig, root);
    }

    /// @dev Qmrg(r) at hintSig offset 1216: the merged quotient relation no longer holds.
    function test_verifyAggregate_realFixture_tamperedEvaluation_reverts() public {
        (bytes memory sig, bytes memory root) = _fixture();
        sig[HINTS_VK_LEN + 1216] ^= 0x01;
        vm.expectRevert(HintsVerifier.HieroHintsMergedRelationFailed.selector);
        _verify(sig, root);
    }

    /// @dev The opening proof at r (hintSig offset 896), moved to another point on the curve.
    function test_verifyAggregate_realFixture_tamperedOpening_reverts() public {
        (bytes memory sig, bytes memory root) = _fixture();
        for (uint256 i = 0; i < 96; i++) {
            sig[HINTS_VK_LEN + 896 + i] = sig[HINTS_VK_LEN + 992 + i];
        }
        vm.expectRevert(HintsVerifier.HieroHintsKzgMergedFailed.selector);
        _verify(sig, root);
    }

    // ── _checkThreshold → HieroHintsBelowThreshold

    /// @dev All-zero sig: totalWeight = 0, aggWeight = 0 → 0 > 0 = false → HieroHintsBelowThreshold.
    function test_verifyAggregate_belowThreshold_allZeroSig() public {
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        _verify(new bytes(BLOCK_SIGNATURE_LEN), GOOD_BLOCK_ROOT);
    }

    /// @dev Sig with totalWeight=1 and aggWeight=0 → below 1/3 threshold.
    function test_verifyAggregate_belowThreshold_aggWeightZero() public {
        bytes memory sig = new bytes(BLOCK_SIGNATURE_LEN);
        sig[8] = 0x01; // totalWeight = 1 (LE) at VK offset 8
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        _verify(sig, GOOD_BLOCK_ROOT);
    }

    /// @dev aggWeight = r (LE) is not a canonical Fr element.
    function test_verifyAggregate_nonCanonicalAggWeight_reverts() public {
        bytes memory sig = new bytes(BLOCK_SIGNATURE_LEN);
        bytes32 r = bytes32(uint256(0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001));
        for (uint256 i = 0; i < 32; i++) {
            sig[AGG_WEIGHT + i] = r[31 - i];
        }
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalScalar.selector);
        _verify(sig, GOOD_BLOCK_ROOT);
    }

    // ── _checkAggregatesNotInfinity

    /// @dev aggPk and aggSig both infinity would satisfy the BLS pairing for any message.
    function test_verifyAggregate_infinityAggregate_reverts() public {
        bytes memory sig = new bytes(BLOCK_SIGNATURE_LEN);
        sig[0] = 0x04; // n = 4
        sig[8] = 0x01; // totalWeight = 1
        sig[AGG_WEIGHT] = 0x01; // aggWeight = 1 → threshold passes
        sig[HINTS_VK_LEN] = 0x40; // aggPk → G1_inf in ArkWorks
        vm.expectRevert(HintsVerifier.HieroHintsInfinityAggregate.selector);
        _verify(sig, GOOD_BLOCK_ROOT);
    }

    // ── _verifyHintsAggregate — n validity check

    /// @dev Threshold passes (totalWeight = 1, aggWeight = 1) and neither aggregate is infinity, so the n check
    ///      is reached.
    function _sigWithN(uint8 n) internal pure returns (bytes memory sig) {
        sig = new bytes(BLOCK_SIGNATURE_LEN);
        sig[0] = bytes1(n); // n (LE u64)
        sig[8] = 0x01;
        sig[AGG_WEIGHT] = 0x01;
        sig[AGG_PK] = 0x01;
        sig[AGG_SIG] = 0x01;
    }

    /// @dev n=0 → n < 2 → HieroHintsBadN(0).
    function test_verifyAggregate_badN_zero() public {
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadN.selector, uint64(0)));
        _verify(_sigWithN(0), GOOD_BLOCK_ROOT);
    }

    /// @dev n=3 (not a power of 2) → HieroHintsBadN(3).
    function test_verifyAggregate_badN_three() public {
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadN.selector, uint64(3)));
        _verify(_sigWithN(3), GOOD_BLOCK_ROOT);
    }

    /// @dev n=1 (1 < 2) → HieroHintsBadN(1).
    function test_verifyAggregate_badN_one() public {
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadN.selector, uint64(1)));
        _verify(_sigWithN(1), GOOD_BLOCK_ROOT);
    }

    // ── _checkThreshold overflow branch

    /// @dev aggWeight = totalWeight = 0x6000..0000 (LE, canonical) > type(uint256).max / 3 → overflow branch.
    ///      After that, the all-zero points revert deeper.
    function test_verifyAggregate_bigAggWeight_coversOverflowBranch() public {
        bytes memory sig = new bytes(BLOCK_SIGNATURE_LEN);
        sig[0] = 0x04; // n = 4
        sig[8 + 31] = 0x60;
        sig[AGG_WEIGHT + 31] = 0x60;
        sig[HINTS_VK_LEN] = 0x40; // aggPk → G1_inf in ArkWorks
        vm.expectRevert(HintsVerifier.HieroHintsInfinityAggregate.selector);
        _verify(sig, GOOD_BLOCK_ROOT);
    }
}

/// @dev `HintsVerifier.verifyAggregate` against the native hiero-cryptography fixtures: provenance links, block
///      signatures, larger and weighted domains, the exact-one-third boundary, and malformed aggregates.
contract HintsAggregateNativeTest is HintsNativeFixture {
    // ── Native fixtures: interoperability with hiero-cryptography

    function test_nativeEightLinkChain() public view {
        for (uint256 i; i < 8; ++i) {
            bytes memory key = _fixture(string.concat("key", vm.toString(i)));
            hints.validateKey(key);
            hints.verifyAggregate(
                key, _fixture(string.concat("link", vm.toString(i))), _fixture(string.concat("key", vm.toString(i + 1)))
            );
        }
        hints.validateKey(_fixture("key8"));
    }

    function test_nativeBlockSignature() public view {
        hints.verifyAggregate(_fixture("key5"), _fixture("block-signature"), _fixture("block-root"));
    }

    function test_nativeLargerDomain() public view {
        bytes memory key = _fixture("key-wide");
        hints.validateKey(key);
        hints.verifyAggregate(key, _fixture("wide-signature"), _fixture("block-root"));
    }

    function test_nativeWeightedDomain16() public {
        _weightedThresholds("16");
    }

    function test_nativeWeightedDomain64With63Parties() public {
        _weightedThresholds("64");
    }

    function test_exactlyOneThirdRejected() public {
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        hints.verifyAggregate(_fixture("key0"), _fixture("threshold-equal"), _fixture("key1"));
    }

    // ── verifyAggregate rejections

    function test_verifyAggregate_emptyMessage_reverts() public {
        vm.expectRevert(HintsVerifier.HieroHintsEmptyMessage.selector);
        hints.verifyAggregate(_fixture("key0"), _fixture("link0"), "");
    }

    function test_verifyAggregate_wrongMessage_reverts() public {
        vm.expectRevert(HintsVerifier.HieroHintsFinalPairingFailed.selector);
        hints.verifyAggregate(_fixture("key0"), _fixture("link0"), _fixture("key2"));
    }

    function test_verifyAggregate_wrongKey_reverts() public {
        vm.expectRevert();
        hints.verifyAggregate(_fixture("key2"), _fixture("link0"), _fixture("key1"));
    }

    function testFuzz_verifyAggregate_corruptedSignature_reverts(uint16 offset) public {
        bytes memory sig = _fixture("link0");
        sig[bound(offset, 0, sig.length - 1)] ^= 0x01;
        vm.expectRevert();
        hints.verifyAggregate(_fixture("key0"), sig, _fixture("key1"));
    }

    /// @dev Two of key0's three weight units signed link0; claiming all three breaks the merged relation.
    function test_verifyAggregate_inflatedWeight_reverts() public {
        bytes memory sig = _fixture("link0");
        sig[SIG_AGG_WEIGHT] = 0x03;
        vm.expectRevert(HintsVerifier.HieroHintsMergedRelationFailed.selector);
        hints.verifyAggregate(_fixture("key0"), sig, _fixture("key1"));
    }

    function test_verifyAggregate_weightAboveTotal_reverts() public {
        bytes memory sig = _fixture("link0");
        sig[SIG_AGG_WEIGHT] = 0x04;
        vm.expectRevert(HintsVerifier.HieroHintsWeightAboveTotal.selector);
        hints.verifyAggregate(_fixture("key0"), sig, _fixture("key1"));
    }

    function test_verifyAggregate_nonCanonicalEvaluation_reverts() public {
        bytes memory sig = _fixture("link0");
        for (uint256 i = SIG_PARSUM_OF_R; i < SIG_PARSUM_OF_R + 32; ++i) {
            sig[i] = 0xff;
        }
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalScalar.selector);
        hints.verifyAggregate(_fixture("key0"), sig, _fixture("key1"));
    }

    function test_verifyAggregate_unflaggedZeroAggregateKey_reverts() public {
        bytes memory sig = _fixture("link0");
        for (uint256 i = SIG_AGG_PK; i < SIG_AGG_PK + 96; ++i) {
            sig[i] = 0;
        }
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalPoint.selector);
        hints.verifyAggregate(_fixture("key0"), sig, _fixture("key1"));
    }

    /// @dev This verifier reads infinity as all-zero bytes; an ArkWorks infinity flag leaves a
    ///      non-canonical coordinate, which the precompiles reject.
    function test_verifyAggregate_flaggedInfinityAggregateKey_reverts() public {
        bytes memory sig = _fixture("link0");
        for (uint256 i = SIG_AGG_PK; i < SIG_AGG_PK + 96; ++i) {
            sig[i] = 0;
        }
        sig[SIG_AGG_PK] = 0x40;
        vm.expectRevert(HintsVerifier.HieroHintsInfinityAggregate.selector);
        hints.verifyAggregate(_fixture("key0"), sig, _fixture("key1"));
    }
}
