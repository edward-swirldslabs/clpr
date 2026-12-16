// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";

contract RevertingApp is IClprApplication {
    function onClprMessage(
        bytes32,
        bytes calldata,
        bytes calldata
    ) external pure returns (bytes memory) {
        revert("intentional revert");
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external pure {
        revert("intentional revert");
    }
}
