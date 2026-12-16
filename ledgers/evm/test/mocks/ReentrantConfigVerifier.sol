// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";

/// @dev Verifier whose `verifyConfig` first calls back into the service with preset calldata, then returns the
///      wrapped verifier's result. Declared non-view on purpose: the service reaches it through the `view`
///      interface (STATICCALL), so the callback must fail.
contract ReentrantConfigVerifier {
    IClprVerifier public immutable INNER;
    address public service;
    bytes public reentryCalldata;
    bool public swallowFailure;

    constructor(IClprVerifier inner) {
        INNER = inner;
    }

    function configure(address service_, bytes calldata reentryCalldata_, bool swallowFailure_) external {
        service = service_;
        reentryCalldata = reentryCalldata_;
        swallowFailure = swallowFailure_;
    }

    function verifyConfig(bytes calldata configProof, bytes32 channelId, bytes calldata manifestProof)
        external
        returns (
            bytes memory,
            string memory,
            bytes memory,
            uint96,
            ClprTypes.Throttles memory,
            bytes memory,
            bytes memory,
            ClprTypes.ClprEndpointManifest memory
        )
    {
        (bool ok, bytes memory ret) = service.call(reentryCalldata);
        if (!ok && !swallowFailure) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return INNER.verifyConfig(configProof, channelId, manifestProof);
    }
}
