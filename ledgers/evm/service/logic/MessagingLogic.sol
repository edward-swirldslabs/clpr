// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprTypes, MessageQueued} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {IClprConnector} from "@hiero-ledger/clpr/service/interfaces/IClprConnector.sol";
import {ConnectorLib} from "@hiero-ledger/clpr/service/libraries/service/ConnectorLib.sol";
import {ExactGasCall} from "@hiero-ledger/clpr/service/libraries/service/ExactGasCall.sol";
import {LogicModuleBase} from "@hiero-ledger/clpr/service/logic/base/LogicModuleBase.sol";

/// @title MessagingLogic
/// @notice Outbound message queueing and connector quota enforcement.
/// @dev Executed via delegatecall from ClprService. Bundle submission lives in
///      BundleLogic to keep this contract below the EIP-170 24 KB bytecode limit.
contract MessagingLogic is LogicModuleBase {
    /// @notice Fires from {invokeApplication} when a DATA message's application call fails, or its response cannot
    ///         travel in a SUCCESS REPLY.
    /// @param reason The revert or return data for the APPLICATION_ERROR REPLY; empty when it was too large to copy or
    ///        its SUCCESS REPLY would exceed {invokeApplication}'s `replyLimit`.
    error ApplicationCallRejected(bytes reason);

    constructor() {}

    /// @notice Calls a DATA message's target application in a call frame of its own. Only `ClprService` calls this,
    ///         on itself, while it processes a bundle.
    /// @dev Returns the encoded SUCCESS REPLY when the call succeeds with an ABI-encoded `bytes` that is empty or
    ///      whose REPLY fits within `replyLimit`. Otherwise it reverts with `ApplicationCallRejected`, which undoes the
    ///      application's state changes, so an APPLICATION_ERROR REPLY never follows a call whose effects stand.
    ///      Return or revert data larger than the canonical ABI encoding of a `bytes` of `replyLimit` bytes is not
    ///      copied. Any other revert, such as `ExactGasCall.InsufficientGasForCall`, is this frame's own and reverts
    ///      the bundle.
    /// @param callData The encoded `IClprApplication.onClprMessage` call.
    /// @param replyMessageId The id of the DATA message, which the REPLY encodes.
    /// @param replyLimit The peer's `maxMessagePayloadBytes`, which an encoded REPLY with data must fit.
    /// @return replyPayload The encoded REPLY, ready to queue.
    function invokeApplication(
        address target,
        uint256 gasLimit,
        bytes calldata callData,
        uint64 replyMessageId,
        uint256 replyLimit
    ) external onlyService returns (bytes memory replyPayload) {
        if (msg.sender != address(this)) revert UnauthorizedCaller();
        // A failed call is never well-formed, so `success` adds nothing here.
        // slither-disable-next-line unused-return
        (, bool wellFormed, bytes memory response) =
            ExactGasCall.callWithExactGas(target, gasLimit, callData, 64 + ((replyLimit + 31) & ~uint256(31)));
        if (!wellFormed) revert ApplicationCallRejected(response);
        replyPayload = ClprProtobuf.encodeReplyMessage(replyMessageId, ClprTypes.ReplyStatus.SUCCESS, response);
        if (response.length > 0 && replyPayload.length > replyLimit) revert ApplicationCallRejected("");
    }

    /// @notice Returns the stored message value for a given channel and message ID.
    /// @dev Zero-valued for an unsent ID and once the slot is pruned: a DATA message when its
    ///      REPLY is processed, a CONTROL/REPLY message after the peer acknowledges it. A large
    ///      acknowledgement is pruned over several bundles.
    function getMessage(bytes32 _channelId, uint64 messageId) external view returns (ClprTypes.MessageValue memory) {
        return _messageQueues[_channelId][messageId];
    }

    /// @notice Returns the outbound queue depth for `_channelId`: how many DATA
    ///         messages have been sent but not yet acknowledged by the peer, and the
    ///         configured maximum queue depth throttle.
    /// @dev depth = nextMessageId - ackedMessageId - 1, the same quantity enforced by
    ///      the queue-full check in {sendMessage}. Reverts with `ClprChannelNotFound`
    ///      if the channel does not exist.
    /// @param _channelId The channel identifier.
    function getQueueDepth(bytes32 _channelId) external view returns (ClprTypes.QueueDepth memory) {
        if (!_channelExists[_channelId]) revert ClprTypes.ClprChannelNotFound();
        ClprTypes.Channel storage channel = _channels[_channelId];
        return ClprTypes.QueueDepth({
            queueDepth: _outboundQueueDepth(channel), maxQueueDepth: uint32(_config.throttles.maxQueueDepth)
        });
    }

    /// @dev Number of outbound messages sent but not yet acknowledged by the peer.
    ///      Shared by {getQueueDepth} and the queue-full checks in {sendMessage} so
    ///      the formula is defined in exactly one place.
    function _outboundQueueDepth(ClprTypes.Channel storage channel) private view returns (uint64) {
        return channel.nextMessageId - channel.ackedMessageId - 1;
    }

    /// @notice Enqueue an outbound data message on an active channel.
    /// @dev The sender field in the encoded payload is set to msg.sender and cannot
    ///      be spoofed by the caller. Enforces connector
    ///      authorisation, the peer's payload size limit on the encoded payload, queue depth, and the
    ///      per-connector quota. Prepends a CONTROL message if the local config
    ///      has been updated since the last one was sent on this channel.
    ///      Emits {MessageQueued}.
    /// @param _channelId The channel to send on (must be ACTIVE).
    /// @param connectorId Connector identifier scoping the message.
    /// @param targetApplication ABI-encoded address of the target application on the peer.
    /// @param messageData Opaque payload forwarded to the peer application.
    /// @return messageId Sequence number assigned to the enqueued message.
    function sendMessage(
        bytes32 _channelId,
        bytes32 connectorId,
        bytes calldata targetApplication,
        bytes calldata messageData
    ) external nonReentrant onlyService whenEnabled returns (uint64 messageId) {
        if (!_channelExists[_channelId]) revert ClprTypes.ClprChannelNotFound();
        ClprTypes.Channel storage channel = _channels[_channelId];
        if (channel.status != ClprTypes.ChannelStatus.ACTIVE) revert ClprTypes.ClprInvalidChannelStatus();
        // Rejects an oversized message before the connector is called; `_enqueueDataMessage` enforces the exact
        // limit on the encoded payload. A zero limit indicates an unpopulated channel (defensive guard).
        if (
            channel.peerThrottles.maxMessagePayloadBytes == 0
                || messageData.length > channel.peerThrottles.maxMessagePayloadBytes
        ) {
            revert ClprTypes.ClprPayloadTooLarge();
        }

        // Reject if this message, sent alone in a bundle, would exceed the peer's maxSyncBytes:
        // its variable fields:
        // (data + connectorId + target) + 20-byte stamped sender + worst-case proof/framing overhead.
        if (
            messageData.length + connectorId.length + targetApplication.length + 20
                    + ClprTypes.WORST_CASE_BUNDLE_OVERHEAD > channel.peerThrottles.maxSyncBytes
        ) {
            revert ClprTypes.ClprPayloadTooLarge();
        }

        // Early queue check: avoids the external authorize call when the queue is already full.
        if (_outboundQueueDepth(channel) >= _config.throttles.maxQueueDepth) {
            revert ClprTypes.ClprQueueFull();
        }

        bytes memory sender = abi.encodePacked(msg.sender);

        uint32 quota = (uint32(_config.throttles.maxQueueDepth) * economicConfig.connectorQueueQuotaPct) / 100;
        if (_connectorQueueCounts[_channelId][connectorId] >= quota) revert ClprTypes.ClprQueueQuotaExceeded();

        _authorizeConnector(_channelId, connectorId, targetApplication, sender, messageData);

        _maybeEnqueueConfigUpdate(_channelId, channel);

        // Second queue check: catches the case where _maybeEnqueueConfigUpdate consumed the last slot.
        if (_outboundQueueDepth(channel) >= _config.throttles.maxQueueDepth) {
            revert ClprTypes.ClprQueueFull();
        }

        messageId =
            _enqueueDataMessage(_channelId, channel, connectorId, connectorId, targetApplication, sender, messageData);
    }

    // ── Internal helpers ───────────────────────────────────────────────────

    /// @dev Calls IClprConnector.authorizeOutboundMessage on the registered connector
    ///      contract. Reverts with ClprConnectorUnauthorized if the connector rejects.
    function _authorizeConnector(
        bytes32 _channelId,
        bytes32 connectorId,
        bytes calldata targetApplication,
        bytes memory sender,
        bytes calldata messageData
    ) internal {
        address connectorContract = ConnectorLib.getContract(_connectors, _connectorExists, _channelId, connectorId);
        bool ok = IClprConnector(connectorContract)
            .authorizeOutboundMessage(_channelId, targetApplication, sender, messageData);
        if (!ok) revert ClprTypes.ClprConnectorUnauthorized();
    }

    /// @dev If the local config has advanced since the last CONTROL message was sent
    ///      on this channel, prepends a CONTROL message carrying the new config.
    ///      Updates the running SHA-256 hash chain and stamps the config timestamp.
    function _maybeEnqueueConfigUpdate(bytes32 _channelId, ClprTypes.Channel storage channel) internal {
        // Both nanosSinceEpoch and lastConfigTimestamp are stored as uint96 nanoseconds.
        if (_config.nanosSinceEpoch > channel.lastConfigTimestamp) {
            ClprTypes.LedgerConfiguration memory cfg = _config;
            bytes memory controlPayload = ClprProtobuf.encodeControlMessage(cfg);
            bytes32 payloadHash = sha256(controlPayload);
            bytes32 controlHash = sha256(abi.encodePacked(channel.sentRunningHash, payloadHash));
            _messageQueues[_channelId][channel.nextMessageId] = ClprTypes.MessageValue({
                payload: controlPayload, runningHashAfterProcessing: controlHash, connectorIdForReply: ""
            });
            emit MessageQueued(_channelId, channel.nextMessageId, ClprTypes.MessageType.CONTROL);
            channel.nextMessageId++;
            channel.sentRunningHash = controlHash;
            channel.lastConfigTimestamp = _config.nanosSinceEpoch;
        }
    }

    /// @dev Encodes a DATA message via ClprProtobuf, assigns the next messageId,
    ///      updates the running SHA-256 hash chain, increments in-flight and quota
    ///      counters, and emits MessageQueued.
    function _enqueueDataMessage(
        bytes32 _channelId,
        ClprTypes.Channel storage channel,
        bytes32 connectorKey,
        bytes32 connectorId,
        bytes calldata targetApplication,
        bytes memory sender,
        bytes calldata messageData
    ) internal returns (uint64 messageId) {
        messageId = channel.nextMessageId;

        bytes memory payload = ClprProtobuf.encodeDataMessage(connectorId, targetApplication, sender, messageData);
        // The peer measures the whole encoded payload, so the envelope counts against its limit.
        if (payload.length > channel.peerThrottles.maxMessagePayloadBytes) revert ClprTypes.ClprPayloadTooLarge();
        bytes32 payloadHash = sha256(payload);
        bytes32 newHash = sha256(abi.encodePacked(channel.sentRunningHash, payloadHash));

        _messageQueues[_channelId][messageId] = ClprTypes.MessageValue({
            payload: payload, runningHashAfterProcessing: newHash, connectorIdForReply: connectorId
        });

        bytes32 inflightKey = keccak256(abi.encodePacked(_channelId, connectorId));
        _connectorInflightCount[inflightKey]++;
        _connectorQueueCounts[_channelId][connectorKey]++;

        channel.nextMessageId++;
        channel.sentRunningHash = newHash;
        channel.lastDataMessageId = messageId;

        emit MessageQueued(_channelId, messageId, ClprTypes.MessageType.DATA);
    }
}
