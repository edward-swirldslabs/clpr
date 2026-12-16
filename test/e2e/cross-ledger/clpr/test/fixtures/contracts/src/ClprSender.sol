// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @dev The one ClprService entry point the use-case fixtures call (same signature PingPong uses).
interface IClprMessageSender {
    function sendMessage(
        bytes32 connectionId,
        bytes32 connectorId,
        bytes calldata targetApplication,
        bytes calldata messageData
    ) external returns (uint64 messageId);
}
