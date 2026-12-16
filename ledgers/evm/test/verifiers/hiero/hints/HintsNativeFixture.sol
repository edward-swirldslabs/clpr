// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";

/// @dev Shared setup and helpers for tests against the native hinTS provenance fixtures
///      from hiero-cryptography 3.23.0/3.24.0.
///      `linkI` is key I's aggregate over the raw bytes of key I+1. `block-root` is a 48-byte
///      SHA-384 digest; here it is only an arbitrary message, so it does not depend on the block hash.
abstract contract HintsNativeFixture is Test {
    HintsVerifier internal hints;

    string internal constant DIR = "test/verifiers/hiero/fixtures/provenance/";

    // hinTS V2 verification-key and signature offsets.
    uint256 internal constant VK_N = 0;
    uint256 internal constant VK_TOTAL_WEIGHT = 8;
    uint256 internal constant VK_G0 = 40;
    uint256 internal constant VK_H1 = 328;
    uint256 internal constant VK_LN_MINUS_1 = 520;
    uint256 internal constant VK_W = 616;
    uint256 internal constant VK_Z = 904;
    uint256 internal constant SIG_AGG_PK = 0;
    uint256 internal constant SIG_AGG_WEIGHT = 96;
    uint256 internal constant SIG_PARSUM_OF_R = 1088;

    /// @dev ArkWorks-uncompressed (x ‖ y) G1 point with x = 4: on y² = x³ + 4 but outside the
    ///      prime-order subgroup (r·P ≠ O).
    bytes internal constant G1_OFF_SUBGROUP = hex"000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004"
        hex"0a989badd40d6212b33cffc3f3763e9bc760f988c9926b26da9dd85e928483446346b8ed00e1de5d5ea93e354abe706c";

    function setUp() public {
        hints = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
    }

    function _weightedThresholds(string memory domain) internal {
        bytes memory key = _fixture(string.concat("key-weighted", domain));
        bytes memory message = _fixture("block-root");
        hints.validateKey(key);

        bytes memory below = _fixture(string.concat("weighted", domain, "-below"));
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        hints.verifyAggregate(key, below, message);

        bytes memory equal = _fixture(string.concat("weighted", domain, "-equal"));
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        hints.verifyAggregate(key, equal, message);

        hints.verifyAggregate(key, _fixture(string.concat("weighted", domain, "-above")), message);
    }

    function _fixture(string memory name) internal view returns (bytes memory) {
        return vm.readFileBinary(string.concat(DIR, name, ".bin"));
    }

    function _zeroed(bytes memory data, uint256 offset, uint256 len) internal pure returns (bytes memory) {
        for (uint256 i = offset; i < offset + len; ++i) {
            data[i] = 0;
        }
        return data;
    }

    /// @dev ArkWorks (x ‖ y, 48 B each) → EIP-2537 (16 zero bytes ‖ x ‖ 16 zero bytes ‖ y).
    function _arkG1ToEip(bytes memory ark) internal pure returns (bytes memory out) {
        out = new bytes(128);
        for (uint256 i; i < 48; ++i) {
            out[16 + i] = ark[i];
            out[80 + i] = ark[48 + i];
        }
    }
}
