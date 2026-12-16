// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";

interface IClprSender {
    function sendMessage(
        bytes32 connectionId,
        bytes32 connectorId,
        bytes calldata targetApplication,
        bytes calldata messageData
    ) external returns (uint64 messageId);
}

interface IClprConnectorAuth {
    function authorizeOutboundMessage(
        bytes32 connectionId,
        bytes calldata targetApplication,
        bytes calldata sender,
        bytes calldata messageData
    ) external returns (bool);
}

contract PingPong is IClprApplication, IClprConnectorAuth {
    address public immutable clprSender;

    event MessageReceived(bytes32 indexed connectionId, bytes sender, bytes messageData);
    event ResponseReceived(bytes32 indexed connectionId, uint64 messageId, uint8 status, bytes responseData);

    constructor(address _clprSender) {
        require(_clprSender != address(0), "CLPR sender required");
        clprSender = _clprSender;
    }

    function serve(
        bytes32 connectionId,
        bytes32 connectorId,
        bytes calldata targetApplication,
        bytes calldata messageData
    ) external returns (uint64 messageId) {
        return IClprSender(clprSender).sendMessage(connectionId, connectorId, targetApplication, messageData);
    }

    function authorizeOutboundMessage(
        bytes32,
        bytes calldata,
        bytes calldata,
        bytes calldata
    ) external pure returns (bool) {
        return true;
    }

    function onClprMessage(
        bytes32 connectionId,
        bytes calldata sender,
        bytes calldata messageData
    ) external returns (bytes memory responseData) {
        emit MessageReceived(connectionId, sender, messageData);
        return messageData;
    }

    function onClprResponse(
        bytes32 connectionId,
        uint64 messageId,
        uint8 status,
        bytes calldata responseData
    ) external {
        emit ResponseReceived(connectionId, messageId, status, responseData);
    }
}
