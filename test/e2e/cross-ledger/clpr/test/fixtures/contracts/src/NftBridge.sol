// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";
import {IClprMessageSender} from "./ClprSender.sol";
import {ITestErc721} from "./TestErc721.sol";
import {TestWrappedErc721} from "./TestErc721.sol";

/// @notice Source side: escrows the NFT, and on an inbound message releases a locked NFT.
/// @dev onClprResponse is an addition to the demo: it only records the reply status so a test can see it.
contract LockNFTBridge is IClprApplication {
    address public immutable clprService;
    bytes32 public immutable connectionId;
    bytes32 public immutable connectorId;
    bytes public destinationBridge;

    mapping(address => mapping(uint256 => address)) public lockedBy;

    error NotClprService(address caller);

    event NFTBridged(
        address indexed nftContract, uint256 indexed tokenId, address indexed recipient, uint64 messageId
    );
    event NFTUnlocked(address indexed nftContract, uint256 indexed tokenId, address indexed recipient);
    event ResponseObserved(uint64 indexed messageId, uint8 status);

    constructor(address _clprService, bytes32 _connectionId, bytes32 _connectorId, bytes memory _destinationBridge) {
        clprService = _clprService;
        connectionId = _connectionId;
        connectorId = _connectorId;
        destinationBridge = _destinationBridge;
    }

    function bridge(address nftContract, uint256 tokenId, address recipient) external returns (uint64 messageId) {
        ITestErc721(nftContract).transferFrom(msg.sender, address(this), tokenId);
        lockedBy[nftContract][tokenId] = msg.sender;

        bytes memory payload = abi.encode(nftContract, tokenId, recipient);
        messageId = IClprMessageSender(clprService).sendMessage(connectionId, connectorId, destinationBridge, payload);

        emit NFTBridged(nftContract, tokenId, recipient, messageId);
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata messageData) external returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);

        (address nftContract, uint256 tokenId, address recipient) = abi.decode(messageData, (address, uint256, address));

        delete lockedBy[nftContract][tokenId];
        ITestErc721(nftContract).transferFrom(address(this), recipient, tokenId);

        emit NFTUnlocked(nftContract, tokenId, recipient);
        return bytes("");
    }

    function onClprResponse(bytes32, uint64 messageId, uint8 status, bytes calldata) external {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
        emit ResponseObserved(messageId, status);
    }
}

/// @notice Destination side: mints the registered wrapped NFT for a lock message.
contract MintNFTBridge is IClprApplication {
    address public immutable clprService;
    mapping(address => address) public wrappedNFTs;

    error NotClprService(address caller);
    error NoWrappedNFT(address sourceNFT);

    event NFTMinted(address indexed recipient, address indexed wrappedNFT, uint256 indexed tokenId, address sourceNFT);

    constructor(address _clprService) {
        clprService = _clprService;
    }

    function registerNFT(address sourceNFT, address wrappedNFT) external {
        wrappedNFTs[sourceNFT] = wrappedNFT;
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata messageData) external returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);

        (address sourceNFT, uint256 tokenId, address recipient) = abi.decode(messageData, (address, uint256, address));

        address wrapped = wrappedNFTs[sourceNFT];
        if (wrapped == address(0)) revert NoWrappedNFT(sourceNFT);

        TestWrappedErc721(wrapped).mint(recipient, tokenId);

        emit NFTMinted(recipient, wrapped, tokenId, sourceNFT);
        return bytes("");
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external view {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
    }
}
