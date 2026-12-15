// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";
import {IClprMessageSender} from "./ClprSender.sol";
import {ITestErc20} from "./TestErc20.sol";
import {TestWrappedErc20} from "./TestErc20.sol";

/// @notice Source side: escrows the token and tells the destination to mint a wrapped copy.
/// @dev onClprResponse is an addition to the demo: it only records the reply status so a test can see it.
contract WrapLockBridge is IClprApplication {
    address public immutable clprService;
    bytes32 public immutable connectionId;
    bytes32 public immutable connectorId;
    bytes public destinationBridge;

    mapping(address => uint256) public locked;

    error NotClprService(address caller);

    event TokensLocked(
        address indexed sender, address indexed token, uint256 amount, address indexed recipient, uint64 messageId
    );
    event ResponseObserved(uint64 indexed messageId, uint8 status);

    constructor(address _clprService, bytes32 _connectionId, bytes32 _connectorId, bytes memory _destinationBridge) {
        require(_clprService != address(0), "CLPR service required");
        require(_connectionId != bytes32(0), "Connection ID required");
        clprService = _clprService;
        connectionId = _connectionId;
        connectorId = _connectorId;
        destinationBridge = _destinationBridge;
    }

    function bridge(address token, uint256 amount, address recipient) external returns (uint64 messageId) {
        require(amount != 0, "Amount required");
        require(recipient != address(0), "Recipient required");

        ITestErc20(token).transferFrom(msg.sender, address(this), amount);
        locked[token] += amount;

        bytes memory payload = abi.encode(token, amount, recipient);
        messageId = IClprMessageSender(clprService).sendMessage(connectionId, connectorId, destinationBridge, payload);

        emit TokensLocked(msg.sender, token, amount, recipient, messageId);
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata) external view returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
        return bytes("");
    }

    function onClprResponse(bytes32, uint64 messageId, uint8 status, bytes calldata) external {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
        emit ResponseObserved(messageId, status);
    }
}

/// @notice Destination side: mints the registered wrapped token for a lock message.
contract WrapMintBridge is IClprApplication {
    address public immutable clprService;
    mapping(address => address) public wrappedTokens;

    error NotClprService(address caller);
    error NoWrappedToken(address sourceToken);

    event TokensMinted(
        address indexed recipient, address indexed wrappedToken, uint256 amount, address indexed sourceToken
    );

    constructor(address _clprService) {
        require(_clprService != address(0), "CLPR service required");
        clprService = _clprService;
    }

    function registerToken(address sourceToken, address wrappedToken) external {
        require(sourceToken != address(0), "Source token required");
        require(wrappedToken != address(0), "Wrapped token required");
        wrappedTokens[sourceToken] = wrappedToken;
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata messageData) external returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);

        (address sourceToken, uint256 amount, address recipient) = abi.decode(messageData, (address, uint256, address));

        address wrapped = wrappedTokens[sourceToken];
        if (wrapped == address(0)) revert NoWrappedToken(sourceToken);

        TestWrappedErc20(wrapped).mint(recipient, amount);

        emit TokensMinted(recipient, wrapped, amount, sourceToken);
        return bytes("");
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external view {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
    }
}
