// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";

/// @dev Exposes HintsVerifier._verifyHintsAggregate for unit testing.
contract HintsVerifierHarness is HintsVerifier {
    function verifyHintsAggregate(bytes calldata hintVk, bytes calldata hintSig, bytes calldata blockRootHash)
        external
        view
    {
        _verifyHintsAggregate(hintVk, hintSig, blockRootHash);
    }
}
