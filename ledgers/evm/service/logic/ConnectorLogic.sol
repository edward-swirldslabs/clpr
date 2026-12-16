// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ConnectorLib} from "@hiero-ledger/clpr/service/libraries/service/ConnectorLib.sol";
import {FeeAssetLib} from "@hiero-ledger/clpr/service/libraries/service/FeeAssetLib.sol";
import {LogicModuleBase} from "@hiero-ledger/clpr/service/logic/base/LogicModuleBase.sol";

/// @title ConnectorLogic
/// @notice Connector lifecycle: create, delete, top up, and inspect connectors.
/// @dev Executed via delegatecall from ClprService. All state reads and writes
///      operate on ClprServiceStorage slots in the router's storage.
contract ConnectorLogic is LogicModuleBase {
    constructor() {}

    // ── Public views ───────────────────────────────────────────────────────

    /// @notice Total number of registered connectors across all channels.
    function connectorCount() external view returns (uint256) {
        return _connectorCount;
    }

    /// @notice Returns the connector record for the given channel and connector ID.
    /// @dev Reverts with `ClprConnectorNotFound` if the connector does not exist.
    /// @param channelId The parent channel.
    /// @param connectorId The connector identifier derived via deriveConnectorId.
    function getConnector(bytes32 channelId, bytes32 connectorId) external view returns (ClprTypes.Connector memory) {
        return ConnectorLib.get(_connectors, _connectorExists, channelId, connectorId);
    }

    /// @notice Returns true if the connector exists on the given channel.
    /// @param channelId The parent channel.
    /// @param connectorId The connector identifier to check.
    function hasConnector(bytes32 channelId, bytes32 connectorId) external view returns (bool) {
        return ConnectorLib.has(_connectorExists, channelId, connectorId);
    }

    /// @notice Compute a connector id: keccak256(pubKey || salt).
    /// @param pubKey Raw 64-byte uncompressed secp256k1 public key (X || Y) of the connector operator.
    /// @param salt Operator-chosen value that lets one key own several connector ids.
    function deriveConnectorId(bytes calldata pubKey, bytes32 salt) external pure returns (bytes32) {
        return ConnectorLib.deriveConnectorId(pubKey, salt);
    }

    // ── Connector lifecycle ────────────────────────────────────────────────

    /// @notice Create a connector on an existing channel.
    /// @dev See {IClprService.createConnector}.
    function createConnector(
        bytes32 channelId,
        bytes32 connectorId,
        bytes calldata pubKey,
        bytes32 salt,
        bytes calldata sig,
        address connectorContract,
        address admin
    ) external payable nonReentrant onlyService whenEnabled {
        if (!_channelExists[channelId]) revert ClprTypes.ClprChannelNotFound();
        if (economicConfig.maxConnectors > 0 && _connectorCount >= economicConfig.maxConnectors) {
            revert ClprTypes.ClprTooManyConnectors();
        }
        uint256 minLockedStake = economicConfig.minLockedStake;
        ConnectorLib.create(
            _connectors,
            _connectorExists,
            _connectorRegistrations,
            channelId,
            connectorId,
            pubKey,
            salt,
            sig,
            connectorContract,
            admin,
            minLockedStake,
            FeeAssetLib.pullAtLeast(_feeAsset, minLockedStake)
        );
        unchecked {
            _connectorCount++;
        }
    }

    /// @notice Delete a connector and return its locked stake to `recipient`.
    /// @dev Caller must be the connector's admin (enforced in ConnectorLib.deregister).
    ///      Reverts if any messages for this connector are still in-flight. The stake is sent to
    ///      `recipient` directly; a failed transfer reverts with ClprTransferFailed. The connector id
    ///      cannot be created on this channel again.
    function deleteConnector(bytes32 channelId, bytes32 connectorId, address recipient)
        external
        nonReentrant
        whenEnabled
    {
        uint256 stake = ConnectorLib.deregister(
            _connectors, _connectorExists, _connectorInflightCount, channelId, connectorId, recipient
        );
        unchecked {
            _connectorCount--;
        }
        if (stake > 0) FeeAssetLib.send(_feeAsset, recipient, stake);
    }

    /// @notice Add `amount` of the fee asset to an existing connector's stake.
    /// @dev Native mode requires `msg.value == amount`; token mode pulls `amount` with
    ///      `transferFrom` and requires `msg.value == 0`.
    /// @param amount Stake to add, in fee-asset units. Must be non-zero.
    function topUpConnectorStake(bytes32 channelId, bytes32 connectorId, uint256 amount)
        external
        payable
        nonReentrant
        whenEnabled
        onlyService
    {
        if (amount == 0) revert ClprTypes.ClprInsufficientStake();
        FeeAssetLib.pullExact(_feeAsset, amount);
        ConnectorLib.topUpStake(_connectors, _connectorExists, channelId, connectorId, amount);
    }
}
