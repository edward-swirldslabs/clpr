// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";
// ── HintsVerifierHarness — exposes internal functions for line-coverage

contract HintsVerifierHarness is HintsVerifier {
    function callNegG1Eip(bytes memory g1Eip) external pure returns (bytes memory) {
        return _negG1Eip(g1Eip);
    }

    function callIsFpAboveHalf(bytes calldata src, uint256 fpOffset) external pure returns (bool) {
        return _isFpAboveHalf(src, fpOffset);
    }

    function callCompressG2Ark(bytes calldata src, uint256 offset) external pure returns (bytes memory) {
        return _compressG2Ark(src, offset);
    }

    /// @dev Expose converter so tests can build valid EIP-2537 G2 points.
    function callArkG2ToEip2537(bytes calldata src, uint256 offset) external pure returns (bytes memory) {
        return _arkG2ToEip2537(src, offset);
    }

    function callVerifyDegreeBound(bytes calldata hintSig, bytes calldata h0, bytes calldata h1) external view {
        bytes memory h0m = h0;
        bytes memory h1m = h1;
        _verifyDegreeBound(hintSig, h0m, h1m);
    }

    function callVerifyBskIdentity(bytes calldata hintVk, bytes calldata hintSig, bytes calldata h0, bytes calldata h1)
        external
        view
    {
        bytes memory h0m = h0;
        bytes memory h1m = h1;
        _verifyBskIdentity(hintVk, hintSig, h0m, h1m);
    }

    function callVerifyOpeningAtRDivOmega(
        bytes calldata hintSig,
        uint256 rDivOmega,
        bytes calldata g0,
        bytes calldata h0,
        bytes calldata h1
    ) external view {
        bytes memory g0m = g0;
        bytes memory h0m = h0;
        bytes memory h1m = h1;
        _verifyOpeningAtRDivOmega(hintSig, rDivOmega, g0m, h0m, h1m);
    }

    function callVerifyHintsAggregate(bytes calldata hintVk, bytes calldata hintSig, bytes calldata blockHash)
        external
        view
    {
        _verifyHintsAggregate(hintVk, hintSig, blockHash);
    }
}

/// @dev Separate harness for G1/G2 compression helpers.
contract HintsVerifierHarness2 is HintsVerifier {
    function callCompressG1Ark(bytes calldata src, uint256 offset) external pure returns (bytes memory) {
        return _compressG1Ark(src, offset);
    }

    function callCompressG2ArkYImZero(bytes calldata src, uint256 offset) external pure returns (bytes memory) {
        return _compressG2Ark(src, offset);
    }
}

/// @dev Tests for HintsVerifier internal functions via HintsVerifierHarness.
contract HintsVerifierHarnessTest is Test {
    HintsVerifierHarness internal harness;
    HintsVerifierHarness2 internal harness2;

    // BLS12-381 G1 generator in ArkWorks format (96 bytes: x_BE(48) || y_BE(48))
    bytes internal constant G1_GEN_ARK = hex"17f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb"
        hex"08b3f481e3aaa0f1a09e30ed741d8ae4fcf5e095d5d00af600db18cb2c04b3edd03cc744a2888ae40caa232946c5e7e1";

    // BLS12-381 G2 generator in ArkWorks format (192 bytes: xIm(48)||xRe(48)||yIm(48)||yRe(48))
    bytes internal constant G2_GEN_ARK = hex"13e02b6052719f607dacd3a088274f65596bd0d09920b61ab5da61bbdc7f5049334cf11213945d57e5ac7d055d042b7e"
        hex"024aa2b2f08f0a91260805272dc51051c6e47ad4fa403b02b4510b647ae3d1770bac0326a805bbefd48056c8c121bdb8"
        hex"0606c4a02ea734cc32acd2b02bc28b99cb3e287e85a763af267492ab572e99ab3f370d275cec1da1aaa9075ff05f79be"
        hex"0ce5d527727d6e118cc9cdc6da2e351aadfd9baa8cbdd3a76d429a695160d12c923ac9cc3baca289e193548608b82801";

    uint256 internal constant HINTS_VK_LEN = 1096;
    uint256 internal constant HINTS_SIG_LEN = 1248;

    function setUp() public {
        harness = HintsVerifierHarness(deployCode("HintsInternals.t.sol:HintsVerifierHarness"));
        harness2 = HintsVerifierHarness2(deployCode("HintsInternals.t.sol:HintsVerifierHarness2"));
    }

    // ── _negG1Eip ──────────────────────────────────────────────────────────

    /// @dev BLS12-381 base-field modulus p, 48 bytes big-endian.
    bytes internal constant P_BE =
        hex"1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab";

    /// @dev EIP-2537 G1 encoding of (0, y), y given as 48 big-endian bytes.
    function _g1WithY(bytes memory y) internal pure returns (bytes memory point) {
        point = new bytes(128);
        for (uint256 i = 0; i < 48; i++) {
            point[80 + i] = y[i];
        }
    }

    function test_negG1Eip_yAtModulus_reverts() public {
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalPoint.selector);
        harness.callNegG1Eip(_g1WithY(P_BE));
    }

    function test_negG1Eip_yAboveModulus_reverts() public {
        bytes memory y = bytes.concat(P_BE);
        y[47] = bytes1(uint8(y[47]) + 1);
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalPoint.selector);
        harness.callNegG1Eip(_g1WithY(y));
        y = bytes.concat(P_BE);
        y[0] = 0xff;
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalPoint.selector);
        harness.callNegG1Eip(_g1WithY(y));
    }

    function test_negG1Eip_yBelowModulus_negates() public view {
        bytes memory y = bytes.concat(P_BE);
        y[47] = bytes1(uint8(y[47]) - 1);
        bytes memory one = new bytes(48);
        one[47] = 0x01;
        assertEq(harness.callNegG1Eip(_g1WithY(y)), _g1WithY(one), "-(p - 1) = 1");
        assertEq(harness.callNegG1Eip(new bytes(128)), new bytes(128), "infinity maps to itself");
    }

    /// @dev Copy `src` bytes into `dest` starting at `offset`.
    function _copyAt(bytes memory dest, uint256 offset, bytes memory src) internal pure {
        for (uint256 i = 0; i < src.length; i++) {
            dest[offset + i] = src[i];
        }
    }

    // ── _isFpAboveHalf — hi == ClprBls12381.P_HALF_HI (line 552)

    /// @dev hi exactly equals ClprBls12381.P_HALF_HI → falls through to line 552 compare.
    ///      lo32 = 0xFF..FF > ClprBls12381.P_HALF_LO → returns true.
    function test_isFpAboveHalf_hiEquals_coversLine552() public view {
        // 48-byte Fp value: top 16 bytes = ClprBls12381.P_HALF_HI, bottom 32 = 0xFF..FF
        bytes memory src = abi.encodePacked(
            bytes16(0x0d0088f51cbff34d258dd3db21a5d66b), // hi == ClprBls12381.P_HALF_HI
            bytes32(type(uint256).max) // lo32 = 0xFFFF..FF > ClprBls12381.P_HALF_LO
        );
        bool result = harness.callIsFpAboveHalf(src, 0);
        assertTrue(result, "hi==ClprBls12381.P_HALF_HI and lo32>ClprBls12381.P_HALF_LO should be true");
    }

    // ── _compressG2Ark — ySign = true (line 621)

    /// @dev yIm = 0xFF..FF > (p-1)/2 → ySign = true → line 621 sets flag |= 0x20.
    function test_compressG2Ark_ySignTrue_coversLine621() public view {
        // 192-byte ArkWorks G2 point: xIm(48)||xRe(48)||yIm(48)||yRe(48)
        // Set yIm (offset 96..144) to 0xFF — not zero, and > half → ySign=true.
        // xIm=xRe=0, yRe=0. Not all-zero (yIm≠0) → not infinity branch.
        bytes memory src = new bytes(192);
        for (uint256 i = 96; i < 144; i++) {
            src[i] = 0xFF;
        }
        bytes memory out = harness.callCompressG2Ark(src, 0);
        assertEq(out.length, 96);
        // Expected: compressed bit (0x80) | y-sign bit (0x20) = 0xa0 in first byte
        assertEq(uint8(out[0]) & 0xa0, 0xa0, "compressed + y-sign flags must be set");
    }

    // ── _verifyDegreeBound — pairing failure

    /// @dev QX = QX_MUL_TAU = G1_gen; h0 = G2_inf; h1 = G2_gen.
    ///      e(G,H) * e(-G, G2_inf) = e(G,H) * 1 ≠ 1 → HieroHintsDegreeBoundFailed.
    function test_verifyDegreeBound_pairingFails() public {
        bytes memory hintSig = new bytes(HINTS_SIG_LEN);
        _copyAt(hintSig, 416, G1_GEN_ARK); // QX at SIG_OFFSET_QX=416
        _copyAt(hintSig, 512, G1_GEN_ARK); // QX_MUL_TAU at SIG_OFFSET_QX_MUL_TAU=512

        bytes memory h0 = new bytes(256); // G2 infinity (EIP-2537 all-zeros)
        bytes memory h1 = harness.callArkG2ToEip2537(G2_GEN_ARK, 0); // G2 generator (EIP-2537)

        vm.expectRevert(HintsVerifier.HieroHintsDegreeBoundFailed.selector);
        harness.callVerifyDegreeBound(hintSig, h0, h1);
    }

    // ── _verifyBskIdentity — pairing failure

    /// @dev B = G1_gen, SK = G2_gen; QZ=QX=AGG_PK = G1_gen, Z=h0=h1 = G2_inf.
    ///      e(G, G2gen) * 3×e(-G, G2_inf) = e(G, G2gen) ≠ 1 → HieroHintsBSkIdentityFailed.
    function test_verifyBskIdentity_pairingFails() public {
        bytes memory hintVk = new bytes(HINTS_VK_LEN);
        bytes memory hintSig = new bytes(HINTS_SIG_LEN);

        _copyAt(hintSig, 0, G1_GEN_ARK); // AGG_PK at SIG_OFFSET_AGG_PK=0
        _copyAt(hintSig, 320, G1_GEN_ARK); // B       at SIG_OFFSET_B=320
        _copyAt(hintSig, 416, G1_GEN_ARK); // QX      at SIG_OFFSET_QX=416
        _copyAt(hintSig, 608, G1_GEN_ARK); // QZ      at SIG_OFFSET_QZ=608

        _copyAt(hintVk, 712, G2_GEN_ARK); // SK at VK_OFFSET_SK=712 (G2_gen in ArkWorks)
        hintVk[904] = 0x40; // Z at VK_OFFSET_Z=904 → G2_inf in ArkWorks

        bytes memory h0 = new bytes(256); // G2_inf
        bytes memory h1 = new bytes(256); // G2_inf

        vm.expectRevert(HintsVerifier.HieroHintsBSkIdentityFailed.selector);
        harness.callVerifyBskIdentity(hintVk, hintSig, h0, h1);
    }

    // ── _verifyOpeningAtRDivOmega — pairing failure

    /// @dev OPENING_R_DIV_OMEGA = G1_gen; PARSUM = G1_inf; parsum(r/ω) = 0; r/ω = 0.
    ///      MSM = PARSUM + 0·g0 + 0·π = G1_inf.
    ///      e(G1_inf, h0) * e(-G1_gen, G2_gen) = e(G,H)^{-1} ≠ 1
    ///      → HieroHintsKzgShiftedFailed.
    function test_verifyOpeningAtRDivOmega_pairingFails() public {
        bytes memory hintSig = new bytes(HINTS_SIG_LEN);
        // OPENING_R_DIV_OMEGA at SIG_OFFSET_OPENING_R_DIV_OMEGA=992
        _copyAt(hintSig, 992, G1_GEN_ARK);
        hintSig[704] = 0x40; // PARSUM at 704 → G1_inf in ArkWorks

        bytes memory g0 = new bytes(128); // G1_inf (EIP-2537 all-zeros)
        bytes memory h1 = harness.callArkG2ToEip2537(G2_GEN_ARK, 0); // G2_gen EIP-2537
        bytes memory h0 = h1; // both G2_gen

        vm.expectRevert(HintsVerifier.HieroHintsKzgShiftedFailed.selector);
        harness.callVerifyOpeningAtRDivOmega(hintSig, 0, g0, h0, h1);
    }

    /// @dev Both x and y are zero → infinity → output byte[0] = 0xc0.
    function test_compressG1Ark_infinity() public view {
        bytes memory src = new bytes(96);
        src[0] = 0x40; // ArkWorks uncompressed infinity: flag byte, rest zero
        bytes memory out = harness2.callCompressG1Ark(src, 0);
        assertEq(out.length, 48);
        assertEq(uint8(out[0]), 0xc0, "infinity flag must be 0xc0");
    }

    /// @dev Non-infinity G1, y all zeros → y=0 <= (p-1)/2 → ySign=false → only 0x80.
    function test_compressG1Ark_nonInfinity_ySignFalse() public view {
        bytes memory src = new bytes(96);
        src[0] = 0x01; // x non-zero
        bytes memory out = harness2.callCompressG1Ark(src, 0);
        assertEq(out.length, 48);
        assertEq(uint8(out[0]) & 0xa0, 0x80, "only compressed flag must be set");
    }

    /// @dev Non-infinity G1, y[48]=0xFF (> (p-1)/2) → ySign=true → both 0x80 and 0x20.
    function test_compressG1Ark_nonInfinity_ySignTrue() public view {
        bytes memory src = new bytes(96);
        src[0] = 0x01; // x non-zero
        src[48] = 0xFF; // y above half
        bytes memory out = harness2.callCompressG1Ark(src, 0);
        assertEq(out.length, 48);
        assertEq(uint8(out[0]) & 0xa0, 0xa0, "compressed + ySign flags must be set");
    }

    /// @dev yIm=0, yRe[0]=0xFF → yImZero=true → inspect yRe → ySign=true.
    function test_compressG2Ark_yImZero_yReAboveHalf() public view {
        bytes memory src = new bytes(192);
        src[0] = 0x01; // xIm non-zero → not infinity
        src[144] = 0xFF; // yRe above half
        bytes memory out = harness2.callCompressG2ArkYImZero(src, 0);
        assertEq(out.length, 96);
        assertEq(uint8(out[0]) & 0xa0, 0xa0, "compressed + ySign flags must be set via yRe");
    }

    // ── _verifyHintsAggregate shape guards (BRDA:197, BRDA:198)

    /// @dev BRDA:197 — hintVk shorter than HINTS_VK_LEN (1096) → HieroHintsBadVkLen.
    function test_verifyHintsAggregate_badVkLen_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadVkLen.selector, uint256(1095)));
        harness.callVerifyHintsAggregate(new bytes(1095), new bytes(HINTS_SIG_LEN), new bytes(32));
    }

    /// @dev BRDA:198 — hintVk correct length but hintSig shorter than HINTS_SIG_LEN (1248) → HieroHintsBadSigLen.
    function test_verifyHintsAggregate_badSigLen_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(HintsVerifier.HieroHintsBadSigLen.selector, uint256(1247)));
        harness.callVerifyHintsAggregate(new bytes(HINTS_VK_LEN), new bytes(1247), new bytes(32));
    }
}
