// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";

import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {HintsNativeFixture} from "./HintsNativeFixture.sol";

/// @dev `HintsVerifier.validateKey` rejections on mutated native keys.
contract HintsValidateKeyTest is HintsNativeFixture {
    // ── validateKey rejections

    function test_validateKey_badLength_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadVkLen.selector, uint256(1095)));
        hints.validateKey(new bytes(1095));
    }

    function test_validateKey_badDomainSize_reverts() public {
        bytes memory key = _fixture("key0");
        key[VK_N] = 0x03;
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadN.selector, uint64(3)));
        hints.validateKey(key);
    }

    function test_validateKey_nonCanonicalTotalWeight_reverts() public {
        bytes memory key = _fixture("key0");
        for (uint256 i = VK_TOTAL_WEIGHT; i < VK_TOTAL_WEIGHT + 32; ++i) {
            key[i] = 0xff;
        }
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalScalar.selector);
        hints.validateKey(key);
    }

    function test_validateKey_zeroTotalWeight_reverts() public {
        bytes memory key = _fixture("key0");
        key[VK_TOTAL_WEIGHT] = 0;
        vm.expectRevert(HintsVerifier.HieroHintsZeroTotalWeight.selector);
        hints.validateKey(key);
    }

    function test_validateKey_unflaggedZeroG0_reverts() public {
        bytes memory key = _zeroed(_fixture("key0"), VK_G0, 96);
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalPoint.selector);
        hints.validateKey(key);
    }

    function test_validateKey_flaggedInfinityTau2_reverts() public {
        bytes memory key = _zeroed(_fixture("key0"), VK_H1, 192);
        key[VK_H1] = 0x40;
        vm.expectRevert(HintsVerifier.HieroHintsInfinityGenerator.selector);
        hints.validateKey(key);
    }

    function test_validateKey_g1OffCurve_reverts() public {
        bytes memory key = _fixture("key0");
        key[VK_W + 95] ^= 0x01;
        vm.expectRevert(ClprBls12381.BlsPrecompileCallFailed.selector);
        hints.validateKey(key);
    }

    function test_validateKey_g2OffCurve_reverts() public {
        bytes memory key = _fixture("key0");
        key[VK_Z + 191] ^= 0x01;
        vm.expectRevert(ClprBls12381.BlsPrecompileCallFailed.selector);
        hints.validateKey(key);
    }

    /// @dev [L_{n-1}(τ)]₁ is never paired, so only `validateKey` checks its subgroup. G1ADD skips
    ///      subgroup checks, which shows the point is on the curve and only the subgroup check rejects it.
    function test_validateKey_lnMinus1OutsideSubgroup_reverts() public {
        bytes memory eip = _arkG1ToEip(G1_OFF_SUBGROUP);
        (bool onCurve,) = ClprBls12381.BLS12_G1ADD.staticcall(abi.encodePacked(eip, eip));
        assertTrue(onCurve);

        bytes memory key = _fixture("key0");
        for (uint256 i; i < 96; ++i) {
            key[VK_LN_MINUS_1 + i] = G1_OFF_SUBGROUP[i];
        }
        vm.expectRevert(ClprBls12381.BlsPrecompileCallFailed.selector);
        hints.validateKey(key);
    }

    function test_validateKey_flaggedInfinityG0_reverts() public {
        bytes memory key = _zeroed(_fixture("key0"), VK_G0, 96);
        key[VK_G0] = 0x40;
        vm.expectRevert(HintsVerifier.HieroHintsInfinityGenerator.selector);
        hints.validateKey(key);
    }
}
