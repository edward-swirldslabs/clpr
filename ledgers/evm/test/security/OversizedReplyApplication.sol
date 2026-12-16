// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "@hiero-ledger/clpr/service/interfaces/IClprApplication.sol";

/// @notice A destination application that answers every message with `replySize` bytes, either as
///         its return value or as its revert reason.
/// @dev Attack tool for the oversized-reply scenarios. The reply is all `0xff`: storing a zero
///      word into an empty slot costs almost nothing, so zeros would understate what an attacker
///      makes the receiving service pay. `deliveries` and `lastCaller` are written before the
///      application returns, so a test can show whether the application's own state change stood
///      or was undone with the call.
contract OversizedReplyApplication is IClprApplication {
    uint256 public replySize;
    bool public revertWithReply;
    uint256 public deliveries;
    address public lastCaller;
    uint256 public responses;

    function configure(uint256 replySize_, bool revertWithReply_) external {
        replySize = replySize_;
        revertWithReply = revertWithReply_;
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata) external override returns (bytes memory reply) {
        deliveries++;
        lastCaller = msg.sender;
        reply = new bytes(replySize);
        // `new bytes` rounds its allocation up to whole words, so the last store stays inside it.
        assembly ("memory-safe") {
            let end := add(add(reply, 0x20), mload(reply))
            for { let p := add(reply, 0x20) } lt(p, end) { p := add(p, 0x20) } { mstore(p, not(0)) }
        }
        if (revertWithReply) {
            assembly ("memory-safe") {
                revert(add(reply, 0x20), mload(reply))
            }
        }
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external override {
        responses++;
    }
}
