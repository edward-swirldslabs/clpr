// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";

/// @dev Opt-in JNI differential suite; tools/hints-fixtures/differential.sh generates its corpus.
contract HintsNativeDifferentialTest is Test {
    function test_generatedNativeVerdicts() public {
        string memory path = vm.envOr("HINTS_NATIVE_CORPUS", string(""));
        if (bytes(path).length == 0) {
            vm.skip(true);
            return;
        }
        HintsVerifier verifier = new HintsVerifier();
        uint256 vectors;
        while (true) {
            uint256 freeMemory;
            assembly ("memory-safe") {
                freeMemory := mload(0x40)
            }
            bytes memory line = bytes(vm.readLine(path));
            if (line.length == 0) break;
            uint256[3] memory separators;
            uint256 found;
            for (uint256 i; i < line.length; ++i) {
                if (line[i] == "|") {
                    require(found < 3, "extra corpus field");
                    separators[found++] = i;
                }
            }
            require(found == 3 && separators[0] == 1 && (line[0] == "0" || line[0] == "1"), "corpus format");
            bytes memory key = vm.parseBytes(_slice(line, separators[0] + 1, separators[1]));
            bytes memory signature = vm.parseBytes(_slice(line, separators[1] + 1, separators[2]));
            bytes memory message = vm.parseBytes(_slice(line, separators[2] + 1, line.length));
            // Invalid EIP-2537 inputs consume forwarded gas, so each comparison has a fixed budget.
            (bool accepted,) = address(verifier).staticcall{gas: 8_000_000}(
                abi.encodeCall(verifier.verifyAggregate, (key, signature, message))
            );
            assertEq(accepted, line[0] == "1", string.concat("native divergence at vector ", vm.toString(vectors)));
            ++vectors;
            // No per-vector allocation escapes the iteration; bound memory across the generated corpus.
            assembly ("memory-safe") {
                mstore(0x40, freeMemory)
            }
        }
        vm.closeFile(path);
        assertGt(vectors, 350, "incomplete differential corpus");
        emit log_named_uint("native differential vectors", vectors);
    }

    function _slice(bytes memory line, uint256 start, uint256 end) private pure returns (string memory) {
        bytes memory out = new bytes(end - start + 2);
        out[0] = "0";
        out[1] = "x";
        for (uint256 i = start; i < end; ++i) {
            out[i - start + 2] = line[i];
        }
        return string(out);
    }
}
