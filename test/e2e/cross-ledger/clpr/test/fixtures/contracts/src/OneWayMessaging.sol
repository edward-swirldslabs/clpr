// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";
import {IClprMessageSender} from "./ClprSender.sol";

/// @notice Stores every inbound message; replies with EMPTY bytes. Only the ClprService may deliver.
contract SimpleMessageReceiver is IClprApplication {
    address public immutable clprService;

    struct ReceivedMessage {
        bytes32 connectionId;
        bytes sender;
        bytes messageData;
        uint256 timestamp;
    }

    ReceivedMessage[] private _messages;

    event MessageReceived(bytes32 indexed connectionId, bytes sender, bytes messageData);

    error NotClprService(address caller);
    error NoMessages();
    error IndexOutOfBounds();

    constructor(address _clprService) {
        clprService = _clprService;
    }

    function onClprMessage(bytes32 connectionId, bytes calldata sender, bytes calldata messageData)
        external
        returns (bytes memory responseData)
    {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
        _messages.push(
            ReceivedMessage({
                connectionId: connectionId,
                sender: sender,
                messageData: messageData,
                timestamp: block.timestamp
            })
        );
        emit MessageReceived(connectionId, sender, messageData);
        return bytes("");
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external {}

    function messageCount() external view returns (uint256) {
        return _messages.length;
    }

    function getLatestMessage() external view returns (ReceivedMessage memory) {
        if (_messages.length == 0) revert NoMessages();
        return _messages[_messages.length - 1];
    }

    function getMessage(uint256 index) external view returns (ReceivedMessage memory) {
        if (index >= _messages.length) revert IndexOutOfBounds();
        return _messages[index];
    }
}

/// @notice Binds one (connection, connector, target) tuple. Deliberately has NO onClprResponse:
///         the SUCCESS reply CLPR sends back has nothing to call and is simply ignored.
contract SimpleMessageSender {
    address public immutable clprService;
    bytes32 public immutable connectionId;
    bytes32 public immutable connectorId;
    bytes public targetApplication;

    event MessageSent(bytes32 indexed connectionId, uint64 messageId, bytes messageData);

    constructor(address _clprService, bytes32 _connectionId, bytes32 _connectorId, bytes memory _targetApplication) {
        clprService = _clprService;
        connectionId = _connectionId;
        connectorId = _connectorId;
        targetApplication = _targetApplication;
    }

    function sendMessage(bytes calldata messageData) external returns (uint64 messageId) {
        messageId = IClprMessageSender(clprService).sendMessage(connectionId, connectorId, targetApplication, messageData);
        emit MessageSent(connectionId, messageId, messageData);
    }
}
