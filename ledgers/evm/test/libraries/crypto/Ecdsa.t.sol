// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {ClprTypes} from "../../../service/libraries/ClprTypes.sol";
import {ECDSA} from "../../../service/libraries/crypto/ECDSA.sol";

contract EcdsaHarness {
    function ecrecoverCheck(bytes32 msgHash, bytes calldata pubKey, bytes calldata sig) external pure {
        ECDSA._ecrecoverCheck(msgHash, pubKey, sig);
    }
}

/// @notice The library rejects high-s signatures, so a signature has one valid encoding
contract EcdsaTest is Test {
    EcdsaHarness internal harness;

    uint256 private constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    bytes32 private constant MSG_HASH = keccak256("ecdsa-message");

    function setUp() public {
        harness = new EcdsaHarness();
    }

    function _sign(uint256 pk) internal pure returns (uint8 v, bytes32 r, bytes32 s) {
        (v, r, s) = vm.sign(pk, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", MSG_HASH)));
    }

    function test_ecrecoverCheck_lowS_accepts() public {
        VmSafe.Wallet memory w = vm.createWallet("ecdsa-signer");
        (uint8 v, bytes32 r, bytes32 s) = _sign(w.privateKey);
        if (uint256(s) > SECP256K1_N / 2) {
            s = bytes32(SECP256K1_N - uint256(s));
            v = v == 27 ? 28 : 27;
        }
        harness.ecrecoverCheck(MSG_HASH, abi.encodePacked(w.publicKeyX, w.publicKeyY), abi.encodePacked(r, s, v));
    }

    function test_ecrecoverCheck_highS_reverts() public {
        VmSafe.Wallet memory w = vm.createWallet("ecdsa-signer");
        (uint8 v, bytes32 r, bytes32 s) = _sign(w.privateKey);
        if (uint256(s) <= SECP256K1_N / 2) {
            s = bytes32(SECP256K1_N - uint256(s));
            v = v == 27 ? 28 : 27;
        }
        vm.expectRevert(ClprTypes.ClprInvalidSignature.selector);
        harness.ecrecoverCheck(MSG_HASH, abi.encodePacked(w.publicKeyX, w.publicKeyY), abi.encodePacked(r, s, v));
    }
}
