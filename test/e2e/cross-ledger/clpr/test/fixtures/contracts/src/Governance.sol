// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprApplication} from "clpr-smart-contracts/interfaces/IClprApplication.sol";
import {IClprMessageSender} from "./ClprSender.sol";

contract GovernanceCounter {
    uint256 public count;

    event Incremented(uint256 newCount);

    function increment() external {
        count++;
        emit Incremented(count);
    }
}

/// @notice Executes an approved proposal on the peer ledger with a plain target.call.
contract GovernanceExecutor is IClprApplication {
    address public immutable clprService;

    error NotClprService(address caller);
    error ProposalExecutionFailed(uint256 proposalId, bytes reason);

    event ProposalExecuted(uint256 indexed proposalId, address indexed target, bool success);

    constructor(address _clprService) {
        clprService = _clprService;
    }

    function onClprMessage(bytes32, bytes calldata, bytes calldata messageData) external returns (bytes memory) {
        if (msg.sender != clprService) revert NotClprService(msg.sender);

        (address target, bytes memory callData, uint256 proposalId) = abi.decode(messageData, (address, bytes, uint256));

        (bool success, bytes memory result) = target.call(callData);
        if (!success) revert ProposalExecutionFailed(proposalId, result);

        emit ProposalExecuted(proposalId, target, true);
        return bytes("");
    }

    function onClprResponse(bytes32, uint64, uint8, bytes calldata) external view {
        if (msg.sender != clprService) revert NotClprService(msg.sender);
    }
}

/// @notice Collects votes and, once QUORUM is met, dispatches the proposal to the executor.
/// @dev onClprResponse is an addition to the demo: it only records the reply status so a test can see it.
contract GovernanceProposer is IClprApplication {
    struct Proposal {
        address target;
        bytes callData;
        string description;
        uint256 forVotes;
        uint256 againstVotes;
        bool dispatched;
    }

    uint256 public constant QUORUM = 2;

    address public immutable clprService;
    bytes32 public immutable connectionId;
    bytes32 public immutable connectorId;
    bytes public executor;

    uint256 public proposalCount;
    mapping(uint256 => Proposal) public proposals;
    mapping(uint256 => mapping(address => bool)) public hasVoted;

    error NotClprService(address caller);
    error AlreadyVoted(address voter, uint256 proposalId);
    error QuorumNotMet(uint256 proposalId);
    error AlreadyDispatched(uint256 proposalId);

    event ProposalCreated(uint256 indexed proposalId, address indexed target, string description);
    event Voted(uint256 indexed proposalId, address indexed voter, bool support);
    event ProposalDispatched(uint256 indexed proposalId, uint64 messageId);
    event ResponseObserved(uint64 indexed messageId, uint8 status);

    constructor(address _clprService, bytes32 _connectionId, bytes32 _connectorId, bytes memory _executor) {
        clprService = _clprService;
        connectionId = _connectionId;
        connectorId = _connectorId;
        executor = _executor;
    }

    function createProposal(address target, bytes calldata callData, string calldata description)
        external
        returns (uint256 proposalId)
    {
        proposalId = proposalCount++;
        Proposal storage p = proposals[proposalId];
        p.target = target;
        p.callData = callData;
        p.description = description;
        emit ProposalCreated(proposalId, target, description);
    }

    function vote(uint256 proposalId, bool support) external {
        if (hasVoted[proposalId][msg.sender]) revert AlreadyVoted(msg.sender, proposalId);
        hasVoted[proposalId][msg.sender] = true;
        if (support) {
            proposals[proposalId].forVotes++;
        } else {
            proposals[proposalId].againstVotes++;
        }
        emit Voted(proposalId, msg.sender, support);
    }

    function dispatch(uint256 proposalId) external returns (uint64 messageId) {
        Proposal storage p = proposals[proposalId];
        if (p.dispatched) revert AlreadyDispatched(proposalId);
        if (p.forVotes < QUORUM || p.forVotes <= p.againstVotes) revert QuorumNotMet(proposalId);

        p.dispatched = true;

        bytes memory payload = abi.encode(p.target, p.callData, proposalId);
        messageId = IClprMessageSender(clprService).sendMessage(connectionId, connectorId, executor, payload);

        emit ProposalDispatched(proposalId, messageId);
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

/// @notice Test helper: a second voter without a funded key (votes count per msg.sender).
contract GovernanceVoteProxy {
    function vote(GovernanceProposer proposer, uint256 proposalId, bool support) external {
        proposer.vote(proposalId, support);
    }
}
