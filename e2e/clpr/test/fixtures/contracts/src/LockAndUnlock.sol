// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";
import {IClprMessageSender} from "./ClprSender.sol";
import {ITestErc20} from "./TestErc20.sol";

/// @notice Source side: escrows the canonical token and tells the destination to release from its pool.
/// @dev onClprResponse is an addition to the demo: it only records the reply status so a test can see it.
contract PoolLockBridge is IClprApplication {
    address public immutable clprService;
    bytes32 public immutable connectionId;
    bytes32 public immutable connectorId;
    bytes public unlockBridgeAddress;

    mapping(address => uint256) public locked;

    event TokensLocked(
        address indexed sender, address indexed token, uint256 amount, address recipient, uint64 messageId
    );
    event ResponseObserved(uint64 indexed messageId, uint8 status);

    error NotClprService(address caller);
    error ZeroAmount();

    constructor(
        address _clprService,
        bytes32 _connectionId,
        bytes32 _connectorId,
        bytes memory _unlockBridgeAddress
    ) {
        clprService = _clprService;
        connectionId = _connectionId;
        connectorId = _connectorId;
        unlockBridgeAddress = _unlockBridgeAddress;
    }

    function bridge(address token, uint256 amount, address recipient) external returns (uint64 messageId) {
        if (amount == 0) revert ZeroAmount();

        ITestErc20(token).transferFrom(msg.sender, address(this), amount);
        locked[token] += amount;

        bytes memory payload = abi.encode(token, amount, recipient);
        messageId = IClprMessageSender(clprService).sendMessage(connectionId, connectorId, unlockBridgeAddress, payload);

        emit TokensLocked(msg.sender, token, amount, recipient, messageId);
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

/// @notice Destination side: pays out of a pre-funded pool, so it can run dry (InsufficientPool).
contract PoolUnlockBridge is IClprApplication {
    address public immutable clprService;
    address public immutable owner;

    mapping(address => address) public unlockableTokens;
    mapping(address => uint256) public poolBalance;

    event TokensUnlocked(
        address indexed recipient, address indexed destToken, uint256 amount, address indexed sourceToken
    );
    event PoolDeposited(address indexed token, uint256 amount, address indexed depositor);
    event TokenRegistered(address indexed sourceToken, address indexed destToken);

    error NotOwner(address caller);
    error NotClprService(address caller);
    error NoUnlockableToken(address sourceToken);
    error InsufficientPool(address destToken, uint256 available, uint256 requested);

    constructor(address _clprService) {
        clprService = _clprService;
        owner = msg.sender;
    }

    function registerToken(address sourceToken, address destToken) external {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        unlockableTokens[sourceToken] = destToken;
        emit TokenRegistered(sourceToken, destToken);
    }

    function depositToPool(address token, uint256 amount) external {
        ITestErc20(token).transferFrom(msg.sender, address(this), amount);
        poolBalance[token] += amount;
        emit PoolDeposited(token, amount, msg.sender);
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata messageData) external returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);

        (address sourceToken, uint256 amount, address recipient) = abi.decode(messageData, (address, uint256, address));

        address destToken = unlockableTokens[sourceToken];
        if (destToken == address(0)) revert NoUnlockableToken(sourceToken);

        uint256 available = poolBalance[destToken];
        if (available < amount) revert InsufficientPool(destToken, available, amount);

        poolBalance[destToken] = available - amount;
        ITestErc20(destToken).transfer(recipient, amount);

        emit TokensUnlocked(recipient, destToken, amount, sourceToken);
        return "";
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external view {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
    }
}
