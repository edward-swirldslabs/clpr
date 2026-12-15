// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HintsVerifierReference} from "./HintsVerifierReference.sol";

/// @dev `HintsVerifier` must reach the same accept/reject verdict as `HintsVerifierReference` on the native
///      fixtures and on every single-byte mutation of a valid key and signature. Error selectors differ by design;
///      only verdicts are compared.
contract HintsVerifierEquivalenceTest is Test {
    HintsVerifier private verifier;
    HintsVerifierReference private referenceVerifier;
    // Invalid EIP-2537 points consume all forwarded gas, so each verdict gets an independent budget.
    uint256 private constant CALL_GAS = 8_000_000;

    uint256 private constant VK_L_OFFSET = 520;
    uint256 private constant VK_W_OFFSET = 616;
    uint256 private constant VK_SK_OFFSET = 712;
    uint256 private constant VK_Z_OFFSET = 904;
    uint256 private constant SIG_AGG_PK_OFFSET = 0;
    uint256 private constant SIG_AGG_SIG_OFFSET = 128;
    bytes1 private constant ARK_INFINITY_FLAG = 0x40;

    function setUp() public {
        verifier = new HintsVerifier();
        referenceVerifier = new HintsVerifierReference();
    }

    function _fixture(string memory name) internal view returns (bytes memory) {
        return vm.readFileBinary(string.concat("test/verifiers/hiero/fixtures/provenance/", name, ".bin"));
    }

    function _accepts(address target, bytes memory key, bytes memory sig, bytes memory message)
        internal
        view
        returns (bool ok)
    {
        (ok,) = target.staticcall{gas: CALL_GAS}(abi.encodeCall(HintsVerifier.verifyAggregate, (key, sig, message)));
    }

    function _keyAccepted(address target, bytes memory key) internal view returns (bool ok) {
        (ok,) = target.staticcall{gas: CALL_GAS}(abi.encodeCall(HintsVerifier.validateKey, (key)));
    }

    function _sameVerdict(bytes memory key, bytes memory sig, bytes memory message, string memory label)
        internal
        view
        returns (bool accepted)
    {
        accepted = _accepts(address(referenceVerifier), key, sig, message);
        assertEq(_accepts(address(verifier), key, sig, message), accepted, label);
    }

    function _setInfinity(bytes memory data, uint256 offset, uint256 len, bool flagged) internal pure {
        for (uint256 i; i < len; ++i) {
            data[offset + i] = 0;
        }
        if (flagged) data[offset] = ARK_INFINITY_FLAG;
    }

    // ── Native fixtures

    function test_nativeFixtureVerdicts() public view {
        for (uint256 i; i < 8; ++i) {
            bytes memory key = _fixture(string.concat("key", vm.toString(i)));
            bytes memory sig = _fixture(string.concat("link", vm.toString(i)));
            bytes memory message = _fixture(string.concat("key", vm.toString(i + 1)));
            assertTrue(_sameVerdict(key, sig, message, string.concat("link", vm.toString(i))));
        }
        bytes memory root = _fixture("block-root");
        assertTrue(_sameVerdict(_fixture("key5"), _fixture("block-signature"), root, "block-signature"));
        assertTrue(_sameVerdict(_fixture("key-wide"), _fixture("wide-signature"), root, "wide-signature"));
        assertFalse(_sameVerdict(_fixture("key0"), _fixture("threshold-equal"), _fixture("key1"), "threshold-equal"));
        assertFalse(_sameVerdict(_fixture("key0"), _fixture("link0"), _fixture("key2"), "wrong message"));
        string[3] memory weights = ["below", "equal", "above"];
        string[2] memory domains = ["16", "64"];
        for (uint256 d; d < domains.length; ++d) {
            bytes memory key = _fixture(string.concat("key-weighted", domains[d]));
            for (uint256 w; w < weights.length; ++w) {
                string memory name = string.concat("weighted", domains[d], "-", weights[w]);
                assertEq(_sameVerdict(key, _fixture(name), root, name), w == 2, name);
            }
        }
    }

    // ── Arkworks point encoding: only the flagged form is the point at infinity

    function test_keyPointAtInfinity_flaggedAcceptedUnflaggedRejected() public view {
        uint256[4] memory offsets = [VK_L_OFFSET, VK_W_OFFSET, VK_SK_OFFSET, VK_Z_OFFSET];
        for (uint256 i; i < offsets.length; ++i) {
            uint256 len = i < 2 ? 96 : 192;
            bytes memory key = _fixture("key0");
            _setInfinity(key, offsets[i], len, false);
            assertFalse(_keyAccepted(address(referenceVerifier), key));
            assertFalse(_keyAccepted(address(verifier), key), "unflagged zero accepted");
            _setInfinity(key, offsets[i], len, true);
            assertTrue(_keyAccepted(address(referenceVerifier), key));
            assertTrue(_keyAccepted(address(verifier), key), "flagged infinity rejected");
        }
    }

    function test_unflaggedZeroPoint_reverts() public {
        bytes memory key = _fixture("key0");
        _setInfinity(key, VK_SK_OFFSET, 192, false);
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalPoint.selector);
        verifier.validateKey(key);
    }

    function test_infinityFlagWithTrailingBytes_reverts() public {
        bytes memory key = _fixture("key0");
        key[VK_SK_OFFSET] = ARK_INFINITY_FLAG;
        vm.expectRevert(HintsVerifier.HieroHintsNonCanonicalPoint.selector);
        verifier.validateKey(key);
    }

    function test_aggregatesAtInfinity_rejected() public view {
        bytes memory key = _fixture("key0");
        bytes memory message = _fixture("key1");
        for (uint256 flagged; flagged < 2; ++flagged) {
            bytes memory sig = _fixture("link0");
            _setInfinity(sig, SIG_AGG_PK_OFFSET, 96, flagged == 1);
            assertFalse(_sameVerdict(key, sig, message, "aggPk at infinity"));
            sig = _fixture("link0");
            _setInfinity(sig, SIG_AGG_SIG_OFFSET, 192, flagged == 1);
            assertFalse(_sameVerdict(key, sig, message, "aggSig at infinity"));
        }
    }

    function test_flagBitMutationEquivalence() public view {
        bytes memory key = _fixture("key0");
        bytes memory sig = _fixture("link0");
        bytes memory message = _fixture("key1");
        uint256[7] memory keyPoints = [uint256(40), 136, 328, 520, 616, 712, 904];
        uint256[10] memory sigPoints = [uint256(0), 128, 320, 416, 512, 608, 704, 800, 896, 992];
        uint8[3] memory masks = [0x20, 0x40, 0x80];
        for (uint256 m; m < masks.length; ++m) {
            bytes1 mask = bytes1(masks[m]);
            for (uint256 i; i < keyPoints.length; ++i) {
                key[keyPoints[i]] ^= mask;
                _sameVerdict(key, sig, message, string.concat("key flag @", vm.toString(keyPoints[i])));
                key[keyPoints[i]] ^= mask;
            }
            for (uint256 i; i < sigPoints.length; ++i) {
                sig[sigPoints[i]] ^= mask;
                _sameVerdict(key, sig, message, string.concat("sig flag @", vm.toString(sigPoints[i])));
                sig[sigPoints[i]] ^= mask;
            }
        }
    }

    // ── Single-byte mutations

    function _signatureMutations(uint256 start, uint256 end) internal view {
        bytes memory key = _fixture("key0");
        bytes memory sig = _fixture("link0");
        bytes memory message = _fixture("key1");
        for (uint256 i = start; i < end; ++i) {
            sig[i] ^= 0x01;
            _sameVerdict(key, sig, message, string.concat("sig byte ", vm.toString(i)));
            sig[i] ^= 0x01;
        }
    }

    function _keyMutations(uint256 start, uint256 end) internal view {
        bytes memory key = _fixture("key0");
        bytes memory sig = _fixture("link0");
        bytes memory message = _fixture("key1");
        for (uint256 i = start; i < end; ++i) {
            key[i] ^= 0x01;
            _sameVerdict(key, sig, message, string.concat("key byte ", vm.toString(i)));
            key[i] ^= 0x01;
        }
    }

    function test_signatureMutationEquivalence_0000_0047() public view {
        _signatureMutations(0, 48);
    }

    function test_signatureMutationEquivalence_0048_0095() public view {
        _signatureMutations(48, 96);
    }

    function test_signatureMutationEquivalence_0096_0143() public view {
        _signatureMutations(96, 144);
    }

    function test_signatureMutationEquivalence_0144_0191() public view {
        _signatureMutations(144, 192);
    }

    function test_signatureMutationEquivalence_0192_0239() public view {
        _signatureMutations(192, 240);
    }

    function test_signatureMutationEquivalence_0240_0287() public view {
        _signatureMutations(240, 288);
    }

    function test_signatureMutationEquivalence_0288_0335() public view {
        _signatureMutations(288, 336);
    }

    function test_signatureMutationEquivalence_0336_0383() public view {
        _signatureMutations(336, 384);
    }

    function test_signatureMutationEquivalence_0384_0431() public view {
        _signatureMutations(384, 432);
    }

    function test_signatureMutationEquivalence_0432_0479() public view {
        _signatureMutations(432, 480);
    }

    function test_signatureMutationEquivalence_0480_0527() public view {
        _signatureMutations(480, 528);
    }

    function test_signatureMutationEquivalence_0528_0575() public view {
        _signatureMutations(528, 576);
    }

    function test_signatureMutationEquivalence_0576_0623() public view {
        _signatureMutations(576, 624);
    }

    function test_signatureMutationEquivalence_0624_0671() public view {
        _signatureMutations(624, 672);
    }

    function test_signatureMutationEquivalence_0672_0719() public view {
        _signatureMutations(672, 720);
    }

    function test_signatureMutationEquivalence_0720_0767() public view {
        _signatureMutations(720, 768);
    }

    function test_signatureMutationEquivalence_0768_0815() public view {
        _signatureMutations(768, 816);
    }

    function test_signatureMutationEquivalence_0816_0863() public view {
        _signatureMutations(816, 864);
    }

    function test_signatureMutationEquivalence_0864_0911() public view {
        _signatureMutations(864, 912);
    }

    function test_signatureMutationEquivalence_0912_0959() public view {
        _signatureMutations(912, 960);
    }

    function test_signatureMutationEquivalence_0960_1007() public view {
        _signatureMutations(960, 1008);
    }

    function test_signatureMutationEquivalence_1008_1055() public view {
        _signatureMutations(1008, 1056);
    }

    function test_signatureMutationEquivalence_1056_1103() public view {
        _signatureMutations(1056, 1104);
    }

    function test_signatureMutationEquivalence_1104_1151() public view {
        _signatureMutations(1104, 1152);
    }

    function test_signatureMutationEquivalence_1152_1199() public view {
        _signatureMutations(1152, 1200);
    }

    function test_signatureMutationEquivalence_1200_1247() public view {
        _signatureMutations(1200, 1248);
    }

    function test_keyMutationEquivalence_0000_0047() public view {
        _keyMutations(0, 48);
    }

    function test_keyMutationEquivalence_0048_0095() public view {
        _keyMutations(48, 96);
    }

    function test_keyMutationEquivalence_0096_0143() public view {
        _keyMutations(96, 144);
    }

    function test_keyMutationEquivalence_0144_0191() public view {
        _keyMutations(144, 192);
    }

    function test_keyMutationEquivalence_0192_0239() public view {
        _keyMutations(192, 240);
    }

    function test_keyMutationEquivalence_0240_0287() public view {
        _keyMutations(240, 288);
    }

    function test_keyMutationEquivalence_0288_0335() public view {
        _keyMutations(288, 336);
    }

    function test_keyMutationEquivalence_0336_0383() public view {
        _keyMutations(336, 384);
    }

    function test_keyMutationEquivalence_0384_0431() public view {
        _keyMutations(384, 432);
    }

    function test_keyMutationEquivalence_0432_0479() public view {
        _keyMutations(432, 480);
    }

    function test_keyMutationEquivalence_0480_0527() public view {
        _keyMutations(480, 528);
    }

    function test_keyMutationEquivalence_0528_0575() public view {
        _keyMutations(528, 576);
    }

    function test_keyMutationEquivalence_0576_0623() public view {
        _keyMutations(576, 624);
    }

    function test_keyMutationEquivalence_0624_0671() public view {
        _keyMutations(624, 672);
    }

    function test_keyMutationEquivalence_0672_0719() public view {
        _keyMutations(672, 720);
    }

    function test_keyMutationEquivalence_0720_0767() public view {
        _keyMutations(720, 768);
    }

    function test_keyMutationEquivalence_0768_0815() public view {
        _keyMutations(768, 816);
    }

    function test_keyMutationEquivalence_0816_0863() public view {
        _keyMutations(816, 864);
    }

    function test_keyMutationEquivalence_0864_0911() public view {
        _keyMutations(864, 912);
    }

    function test_keyMutationEquivalence_0912_0959() public view {
        _keyMutations(912, 960);
    }

    function test_keyMutationEquivalence_0960_1007() public view {
        _keyMutations(960, 1008);
    }

    function test_keyMutationEquivalence_1008_1055() public view {
        _keyMutations(1008, 1056);
    }

    function test_keyMutationEquivalence_1056_1095() public view {
        _keyMutations(1056, 1096);
    }
}
