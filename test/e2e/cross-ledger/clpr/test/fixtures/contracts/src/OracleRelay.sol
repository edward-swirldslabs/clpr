// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";
import {IClprMessageSender} from "./ClprSender.sol";

/// @notice Publishes (price, block.timestamp) to an OracleReceiver on the peer ledger. Open to any caller.
/// @dev onClprResponse is an addition to the demo: it only records the reply status so a test can see it.
contract OracleRelay {
    address public immutable clprService;
    bytes32 public immutable connectionId;
    bytes32 public immutable connectorId;
    bytes public receiverAddress;

    event PricePublished(uint256 indexed price, uint64 timestamp, uint64 messageId);
    event ResponseObserved(uint64 indexed messageId, uint8 status);

    error NotClprService(address caller);

    constructor(address _clprService, bytes32 _connectionId, bytes32 _connectorId, bytes memory _receiverAddress) {
        require(_clprService != address(0), "OracleRelay: zero clprService");
        require(_connectionId != bytes32(0), "OracleRelay: zero connectionId");
        clprService = _clprService;
        connectionId = _connectionId;
        connectorId = _connectorId;
        receiverAddress = _receiverAddress;
    }

    function publishPrice(uint256 price) external returns (uint64 messageId) {
        uint64 timestamp = uint64(block.timestamp);
        bytes memory payload = abi.encode(price, timestamp);
        messageId = IClprMessageSender(clprService).sendMessage(connectionId, connectorId, receiverAddress, payload);
        emit PricePublished(price, timestamp, messageId);
    }

    function onClprResponse(bytes32, uint64 messageId, uint8 status, bytes calldata) external {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
        emit ResponseObserved(messageId, status);
    }
}

/// @notice Rejects any price whose origin timestamp is not strictly newer than the stored one.
contract OracleReceiver is IClprApplication {
    struct PriceData {
        uint256 price;
        uint64 timestamp;
        uint64 receivedAt;
    }

    address public immutable clprService;
    PriceData public latestPrice;

    event PriceUpdated(uint256 indexed price, uint64 timestamp);

    error NotClprService(address caller);
    error StalePrice(uint64 incoming, uint64 existing);

    constructor(address _clprService) {
        require(_clprService != address(0), "OracleReceiver: zero clprService");
        clprService = _clprService;
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata messageData) external returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);

        (uint256 price, uint64 timestamp) = abi.decode(messageData, (uint256, uint64));

        if (latestPrice.timestamp != 0 && timestamp <= latestPrice.timestamp) {
            revert StalePrice(timestamp, latestPrice.timestamp);
        }

        latestPrice = PriceData({price: price, timestamp: timestamp, receivedAt: uint64(block.timestamp)});

        emit PriceUpdated(price, timestamp);
        return bytes("");
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external view {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
    }

    function getPrice() external view returns (uint256 price, uint64 timestamp, uint64 receivedAt) {
        return (latestPrice.price, latestPrice.timestamp, latestPrice.receivedAt);
    }
}

/// @notice Test helper: two publishes in ONE transaction share a block.timestamp, so the second
///         is always stale on arrival (a deterministic StalePrice).
contract OraclePublishTwice {
    function publishTwice(OracleRelay relay, uint256 first, uint256 second)
        external
        returns (uint64 firstMessageId, uint64 secondMessageId)
    {
        firstMessageId = relay.publishPrice(first);
        secondMessageId = relay.publishPrice(second);
    }
}
