// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";
import {IClprMessageSender} from "./ClprSender.sol";
import {ITestErc20} from "./TestErc20.sol";

/// @notice Source side: pulls the tokens, burns them, and tells the destination to mint the same amount.
/// @dev onClprResponse is an addition to the demo: it only records the reply status so a test can see it.
contract BurnBridge is IClprApplication {
    address public immutable clprService;
    bytes32 public immutable connectionId;
    bytes32 public immutable connectorId;
    bytes public mintBridgeAddress;

    event TokensBurned(address indexed token, uint256 amount, address indexed recipient, uint64 messageId);
    event ResponseObserved(uint64 indexed messageId, uint8 status);

    error NotClprService(address caller);

    constructor(address _clprService, bytes32 _connectionId, bytes32 _connectorId, bytes memory _mintBridgeAddress) {
        clprService = _clprService;
        connectionId = _connectionId;
        connectorId = _connectorId;
        mintBridgeAddress = _mintBridgeAddress;
    }

    function bridge(address token, uint256 amount, address recipient) external returns (uint64 messageId) {
        ITestErc20(token).transferFrom(msg.sender, address(this), amount);
        ITestErc20(token).burn(amount);

        bytes memory payload = abi.encode(token, amount, recipient);
        messageId = IClprMessageSender(clprService).sendMessage(connectionId, connectorId, mintBridgeAddress, payload);

        emit TokensBurned(token, amount, recipient, messageId);
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata) external view returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
        return "";
    }

    function onClprResponse(bytes32, uint64 messageId, uint8 status, bytes calldata) external {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
        emit ResponseObserved(messageId, status);
    }
}

/// @notice Destination side: mints the registered token for a burn message.
contract MintTokenBridge is IClprApplication {
    address public immutable clprService;
    mapping(address => address) public mintableTokens;

    event TokensMinted(address indexed mintableToken, address indexed recipient, uint256 amount);
    event TokenRegistered(address indexed sourceToken, address indexed mintableToken);

    error NotClprService(address caller);
    error NoMintableToken(address sourceToken);

    constructor(address _clprService) {
        clprService = _clprService;
    }

    function registerToken(address sourceToken, address mintableToken) external {
        mintableTokens[sourceToken] = mintableToken;
        emit TokenRegistered(sourceToken, mintableToken);
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata messageData) external returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);

        (address sourceToken, uint256 amount, address recipient) = abi.decode(messageData, (address, uint256, address));

        address mintableToken = mintableTokens[sourceToken];
        if (mintableToken == address(0)) revert NoMintableToken(sourceToken);

        ITestErc20(mintableToken).mint(recipient, amount);

        emit TokensMinted(mintableToken, recipient, amount);
        return "";
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external view {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
    }
}
