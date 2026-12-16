// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprTypes, ChannelStatusChanged, MessageQueued} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprProtobufHelpers} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ConnectorLib} from "@hiero-ledger/clpr/service/libraries/service/ConnectorLib.sol";
import {FeeAssetLib} from "@hiero-ledger/clpr/service/libraries/service/FeeAssetLib.sol";
import {BundleDecodeHelper} from "@hiero-ledger/clpr/service/libraries/codec/BundleDecodeHelper.sol";
import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {IClprApplication} from "@hiero-ledger/clpr/service/interfaces/IClprApplication.sol";
import {IClprConnector} from "@hiero-ledger/clpr/service/interfaces/IClprConnector.sol";
import {ExactGasCall} from "@hiero-ledger/clpr/service/libraries/service/ExactGasCall.sol";
import {MessagingLogic} from "@hiero-ledger/clpr/service/logic/MessagingLogic.sol";

/// @title BundleLib
/// @notice Implements the 12-step bundle submission algorithm for the CLPR protocol.
/// @dev Internal library; inlined into ClprService for size efficiency.
///
///      STACK STRATEGY: the optimized production build (via-ir + optimizer) compiles
///      this whole algorithm as a single function without trouble. The constraint is
///      CI's `forge coverage --ir-minimum`: it adds a hit-counter local per branch and
///      disables the optimizer's stack scheduler, which overflows a monolithic
///      `processBundle` by ~2 slots. To stay under that limit we (a) pack value-type
///      inputs into `ProcessBundleParams`, (b) carry cross-step state in `BundleContext`,
///      and (c) split the 12 steps across `_validateAndPrepare` (1-7) and `_applyBundle`
///      (8-11) so no single frame holds all 11 storage-mapping params at once.
library BundleLib {
    /// @dev Value-type inputs to `processBundle`, packed into one struct (see STACK STRATEGY).
    struct ProcessBundleParams {
        bytes32 channelId;
        address bundleSubmitter;
        address decodeHelperAddr;
        address fallbackRecipient;
        uint256 ackedDeleteCursorSlot;
        ClprTypes.LedgerConfiguration config;
        ClprTypes.EconomicConfig econ;
        ClprTypes.FeeAsset feeAsset;
    }

    // ── Bundle processing context: cross-step state (see STACK STRATEGY) ──
    struct BundleContext {
        bytes32 channelId;
        address bundleSubmitter;
        uint64 expectedFirstId;
        uint64 expectedCount;
        uint64 messageStartIndex;
        uint64 oldAckedMessageId;
        uint64 newAckedMessageId;
        bytes32 computedHash;
        ClprTypes.Throttles throttles;
        ClprTypes.EconomicConfig econ;
        /// @dev Full ledger configuration as observed at bundle entry.
        ClprTypes.LedgerConfiguration config;
        /// @dev Recipient for slash/charge proceeds; falls back on transfer failure.
        address fallbackRecipient;
        /// @dev Address of the BundleDecodeHelper contract for try/catch protobuf decode.
        address decodeHelperAddr;
        uint256 bannedCount;
        ClprTypes.FeeAsset feeAsset;
        /// @dev `FeeAssetLib.scale(feeAsset)`: an 18-decimal gas cost × `gasCostMultiplier` / `gasCostDivisor`
        ///      is in fee-asset units; one of the two is 1.
        uint256 gasCostMultiplier;
        uint256 gasCostDivisor;
        uint256 ackedDeleteCursorSlot;
    }

    uint256 private constant ACKED_DELETE_WORD_BUDGET = 1024;
    uint256 private constant ACKED_SCAN_ID_BUDGET = 512;

    // ── Events ────────────────────────────────────────────────────────
    // ChannelStatusChanged and MessageQueued are file-level events in ClprTypes.sol.
    event BundleProcessed(bytes32 indexed channelId, uint64 receivedUpTo, uint64 ackedUpTo, uint256 messageCount);
    event MessageDispatched(bytes32 indexed channelId, uint64 receivedMessageId, ClprTypes.ReplyStatus status);
    event ReplyDelivered(bytes32 indexed channelId, uint64 originalMessageId, ClprTypes.ReplyStatus status);
    event ConnectorInboundCallbackFailed(bytes32 indexed channelId, uint64 receivedMessageId);

    // ── Errors ────────────────────────────────────────────────────────
    /// @notice The bundle's encoded byte length exceeds the configured maximum.
    error BundleTooLarge();
    /// @notice The bundle contains more messages than the configured maximum per bundle.
    error TooManyMessages();
    /// @notice The bundle contains no messages and no metadata update.
    error EmptyBundle();
    /// @dev Thrown when a bundle doesn't make any progress.
    error NoProgress();
    /// @dev Thrown when an authority-only verifier result (zero `nextMessageId` with a new trust anchor)
    ///      carries anything besides a rotating trust anchor (see `_trustAnchorRotates`).
    error InvalidAuthorityOnlyResult();
    error InsufficientGasForDecode();

    /// @dev True when a verifier-reported trust anchor differs from the one the Channel holds. An
    ///      empty report means "unchanged", and a verifier may also re-report the current anchor;
    ///      only a different value is a rotation.
    function _trustAnchorAdvances(bytes memory current, bytes memory reported) internal pure returns (bool) {
        return reported.length > 0 && keccak256(reported) != keccak256(current);
    }

    /// @dev True when the reported anchor and its ID are both non-empty and differ from the Channel's. The ID names
    ///      the authority behind the anchor, so bytes that change under the same ID (a verifier refreshing data it
    ///      keeps in the anchor, such as `HieroVerifier`'s cached hinTS aggregate commitment) are not a rotation.
    function _trustAnchorRotates(
        ClprTypes.Channel memory channel,
        bytes memory newTrustAnchor,
        bytes memory newTrustAnchorId
    ) internal pure returns (bool) {
        return _trustAnchorAdvances(channel.trustAnchor, newTrustAnchor)
            && _trustAnchorAdvances(channel.trustAnchorId, newTrustAnchorId);
    }

    /// @dev DoS guard: a bundle must make progress, or this reverts with NoProgress.
    /// @param newTrustAnchor The trust anchor the verifier reported, with `newTrustAnchorId` its ID. Progress only
    ///        when both differ from the Channel's (see `_trustAnchorRotates`).
    /// @param manifestAdvances True when the verifier returned a manifest with a version strictly
    ///        greater than the Channel's stored endpointManifestVersion.
    function _checkBundleProgress(
        ClprTypes.Channel memory channel,
        ClprTypes.QueueMetadata memory metadata,
        uint256 messageCount,
        bytes memory newTrustAnchor,
        bytes memory newTrustAnchorId,
        bool manifestAdvances
    ) internal pure {
        // Leading duplicates don't count: only a last message past receivedMessageId is new.
        if (messageCount > 0 && metadata.lastMessageId > channel.receivedMessageId) return;

        if (_trustAnchorRotates(channel, newTrustAnchor, newTrustAnchorId)) return;
        if (manifestAdvances) return;
        if (metadata.receivedMessageId > channel.ackedMessageId) return;

        // Looks ahead to the post-ack status: this runs before Step 6 commits the new ack, and
        // routes through `_stepStatus` so it agrees with what `_applyStateMachine` does after it.
        uint64 effectiveAcked = channel.ackedMessageId;
        if (metadata.receivedMessageId > effectiveAcked) effectiveAcked = metadata.receivedMessageId;

        if (
            _stepStatus(
                    channel.status,
                    metadata.state,
                    _allDataAcked(channel.lastDataMessageId, effectiveAcked, channel.nextExpectedReplyId),
                    _allOutboundAcked(channel.nextMessageId, effectiveAcked),
                    _allInboundReceived(channel, metadata)
                ) != channel.status
        ) {
            return;
        }

        revert NoProgress();
    }

    // ── Main entry point ──────────────────────────────────────────────

    /// @notice Process an inbound bundle for a given channel.
    /// @dev Called only from BundleLogic.submitBundle. Reverts if the channel is already CLOSED.
    /// @return closed True when this bundle moved the channel into CLOSED.
    function processBundle(
        mapping(bytes32 => ClprTypes.Channel) storage _channels,
        mapping(bytes32 => bool) storage _channelExists,
        mapping(
            bytes32 => mapping(uint64 => ClprTypes.MessageValue)
        ) storage _messageQueues,
        mapping(bytes32 => ClprTypes.Connector) storage _connectors,
        mapping(bytes32 => bool) storage _connectorExists,
        mapping(bytes32 => uint256) storage _connectorInflightCount,
        mapping(bytes32 => mapping(bytes32 => uint32)) storage _connectorQueueCounts,
        mapping(address => uint256) storage _pendingWithdrawals,
        mapping(bytes32 => ClprTypes.ClprEndpointManifest) storage _peerEndpointManifests,
        uint256 _connectorCountSlot,
        bytes calldata proofBytes,
        ProcessBundleParams memory params
    ) internal returns (bool closed) {
        // Steps 1-7 live in _validateAndPrepare, steps 8-11 in _applyBundle (see STACK STRATEGY).
        (
            BundleContext memory ctx,
            ClprTypes.Channel memory channel,
            ClprTypes.QueueMetadata memory metadata,
            bytes[] memory messagePayloads,
            bool earlyReturn
        ) = _validateAndPrepare(_channels, _channelExists, _messageQueues, _peerEndpointManifests, proofBytes, params);

        if (!earlyReturn) {
            // Steps 8-11. ctx.fallbackRecipient, ctx.decodeHelperAddr, and ctx.config
            // were populated in _validateAndPrepare.
            _applyBundle(
                ctx,
                channel,
                metadata,
                messagePayloads,
                _messageQueues,
                _connectors,
                _connectorExists,
                _connectorInflightCount,
                _connectorQueueCounts,
                _pendingWithdrawals
            );

            if (ctx.bannedCount > 0) {
                uint256 banned = ctx.bannedCount;
                // can't pass storage uint256 value directly so switching to slotPosition
                assembly ("memory-safe") {
                    sstore(_connectorCountSlot, sub(sload(_connectorCountSlot), banned))
                }
            }
        }

        // ── Step 12: Persist channel ──────────────────────────────
        _channels[ctx.channelId] = channel;
        closed = channel.status == ClprTypes.ChannelStatus.CLOSED;
    }

    /// @dev Steps 1-7 of bundle processing (see STACK STRATEGY for why this is a separate function).
    ///      `earlyReturn = true` (authority-only result, or response-ordering PAUSE/no-op exit): the
    ///      caller MUST skip Steps 8-11 and only persist `channel`.
    function _validateAndPrepare(
        mapping(bytes32 => ClprTypes.Channel) storage _channels,
        mapping(bytes32 => bool) storage _channelExists,
        mapping(
            bytes32 => mapping(uint64 => ClprTypes.MessageValue)
        ) storage _messageQueues,
        mapping(bytes32 => ClprTypes.ClprEndpointManifest) storage _peerEndpointManifests,
        bytes calldata proofBytes,
        ProcessBundleParams memory params
    )
        internal
        returns (
            BundleContext memory ctx,
            ClprTypes.Channel memory channel,
            ClprTypes.QueueMetadata memory metadata,
            bytes[] memory messagePayloads,
            bool earlyReturn
        )
    {
        // ── Step 1: Channel lookup ─────────────────────────────────
        if (!_channelExists[params.channelId]) revert ClprTypes.ClprChannelNotFound();
        channel = _channels[params.channelId];
        // PENDING: defensive guard; createChannel never stores a PENDING channel.
        if (channel.status == ClprTypes.ChannelStatus.CLOSED || channel.status == ClprTypes.ChannelStatus.PENDING) {
            revert ClprTypes.ClprInvalidChannelStatus();
        }

        // ── Step 2: Bundle size check ─────────────────────────────────
        if (proofBytes.length > params.config.throttles.maxSyncBytes) {
            revert BundleTooLarge();
        }

        // ── Step 3: Verifier call ─────────────────────────────────────
        {
            bytes memory newTrustAnchor;
            bytes memory newTrustAnchorId;
            ClprTypes.ClprEndpointManifest memory newEndpointManifest;

            (metadata, messagePayloads, newTrustAnchor, newTrustAnchorId, newEndpointManifest) =
                IClprVerifier(channel.verifier).verifyBundle(proofBytes, channel.trustAnchor, channel.channelContext);

            // Authority-only result (e.g. a HieroVerifier witness-form bundle). An EVM verifier proving an
            // absent or zeroed Channel slot also returns all-zero metadata, so its anchor advance lands here
            // too; those anchors only move forward. Without a new anchor, a zero result falls through and is
            // rejected by the progress or replay check.
            if (metadata.nextMessageId == 0 && newTrustAnchor.length > 0) {
                ClprTypes.QueueMetadata memory zero;
                if (
                    keccak256(abi.encode(metadata)) != keccak256(abi.encode(zero)) || messagePayloads.length > 0
                        || newEndpointManifest.version != 0 || newEndpointManifest.serviceAddress.length > 0
                        || newEndpointManifest.endpoints.length > 0
                        || !_trustAnchorRotates(channel, newTrustAnchor, newTrustAnchorId)
                ) revert InvalidAuthorityOnlyResult();
                channel.trustAnchor = newTrustAnchor;
                channel.trustAnchorId = newTrustAnchorId;
                ctx.channelId = params.channelId;
                emit BundleProcessed(params.channelId, channel.receivedMessageId, channel.ackedMessageId, 0);
                return (ctx, channel, metadata, messagePayloads, true);
            }

            _checkBundleProgress(
                channel,
                metadata,
                messagePayloads.length,
                newTrustAnchor,
                newTrustAnchorId,
                newEndpointManifest.version > channel.endpointManifestVersion
            );

            if (messagePayloads.length > params.config.throttles.maxMessagesPerBundle) {
                revert TooManyMessages();
            }
            // The payload limit applies to DATA messages only: the sender of a REPLY keeps it within this
            // ledger's limit, and CONTROL messages are exempt.
            for (uint256 i = 0; i < messagePayloads.length; i++) {
                if (messagePayloads[i].length > params.config.throttles.maxMessagePayloadBytes) {
                    // `known` adds nothing: an unknown payload decodes as DATA.
                    // slither-disable-next-line unused-return
                    (, ClprTypes.MessageType msgType) = ClprProtobuf.tryGetMessageType(messagePayloads[i]);
                    if (msgType == ClprTypes.MessageType.DATA) revert ClprTypes.ClprPayloadTooLarge();
                }
            }
            // ── Step 1b: endpoint-manifest update. The manifest is stored out-of-line (written
            // here directly — the only storage write BundleLib performs before Step 12; safe
            // because every later revert path aborts the whole transaction). The endpoint list is
            // truncated to the local maxPeerEndpoints throttle (0 = no limit) before storing.
            if (newEndpointManifest.version > channel.endpointManifestVersion) {
                ClprTypes.truncateEndpoints(newEndpointManifest, params.config.throttles.maxPeerEndpoints);
                _peerEndpointManifests[params.channelId] = newEndpointManifest;
                channel.endpointManifestVersion = newEndpointManifest.version;
            }
            // ── Step 1c: trust-anchor update. Only a rotation (new ID too) counted as progress above, so a
            // same-ID refresh reaches this write only alongside other progress.
            if (_trustAnchorAdvances(channel.trustAnchor, newTrustAnchor)) {
                channel.trustAnchor = newTrustAnchor;
                channel.trustAnchorId = newTrustAnchorId;
            }
        }

        ctx.channelId = params.channelId;
        ctx.bundleSubmitter = params.bundleSubmitter;
        ctx.throttles = params.config.throttles;
        ctx.econ = params.econ;
        ctx.fallbackRecipient = params.fallbackRecipient;
        ctx.decodeHelperAddr = params.decodeHelperAddr;
        ctx.ackedDeleteCursorSlot = params.ackedDeleteCursorSlot;
        ctx.config = params.config;
        ctx.feeAsset = params.feeAsset;
        (ctx.gasCostMultiplier, ctx.gasCostDivisor) = FeeAssetLib.scale(params.feeAsset);

        // ── Step 4: Replay defense ───────────────────────────────────
        // The payloads are the contiguous run ending at lastMessageId. It may be a prefix of the
        // sender's queue (lastMessageId < nextMessageId - 1) and may repeat already-received
        // messages at its front, but must not skip past expectedFirstId.
        ctx.expectedFirstId = channel.receivedMessageId + 1;
        if (metadata.nextMessageId < ctx.expectedFirstId) revert ClprTypes.ClprReplayDetected();
        if (messagePayloads.length > 0) {
            uint256 lastId = metadata.lastMessageId;
            if (
                lastId >= metadata.nextMessageId || lastId < messagePayloads.length
                    || lastId < channel.receivedMessageId || lastId - channel.receivedMessageId > messagePayloads.length
            ) {
                revert ClprTypes.ClprReplayDetected();
            }
            // Bounded by messagePayloads.length, which is bounded by maxMessagesPerBundle (uint32).
            // forge-lint: disable-next-line(unsafe-typecast)
            ctx.expectedCount = uint64(lastId - channel.receivedMessageId);
            // Payloads[0 .. messageStartIndex-1] are leading duplicates; payloads[messageStartIndex .. length-1] are new.
            // forge-lint: disable-next-line(unsafe-typecast)
            ctx.messageStartIndex = uint64(messagePayloads.length - ctx.expectedCount);
        }

        // ── Step 5: Running hash verification ─────────────────────────
        ctx.computedHash = channel.receivedRunningHash;
        if (channel.receivedMessageId == 0) {
            ctx.computedHash = bytes32(0);
        }
        // Skip leading duplicate messages (indices 0..messageStartIndex-1); their
        // running-hash contribution is already captured in channel.receivedRunningHash.
        for (uint256 i = ctx.messageStartIndex; i < messagePayloads.length; i++) {
            bytes32 payloadHash = sha256(messagePayloads[i]);
            ctx.computedHash = sha256(abi.encodePacked(ctx.computedHash, payloadHash));
        }
        // A message-less bundle can only be checked when the sender has nothing we haven't received.
        if (messagePayloads.length > 0) {
            if (ctx.computedHash != metadata.lastMessageRunningHash) revert ClprTypes.ClprRunningHashMismatch();
        } else if (metadata.nextMessageId == ctx.expectedFirstId && ctx.computedHash != metadata.sentRunningHash) {
            revert ClprTypes.ClprRunningHashMismatch();
        }

        // ── Step 6: Ack verification ─────────────────────────────────
        ctx.newAckedMessageId = metadata.receivedMessageId;
        ctx.oldAckedMessageId = channel.ackedMessageId;
        if (ctx.newAckedMessageId < ctx.oldAckedMessageId) {
            revert ClprTypes.ClprAckVerificationFailed();
        }
        if (ctx.newAckedMessageId != ctx.oldAckedMessageId && ctx.newAckedMessageId >= channel.nextMessageId) {
            revert ClprTypes.ClprAckVerificationFailed();
        }

        // ── Step 7: Response ordering pre-scan ───────────────────────
        (OrderingOutcome outcome, uint64 nextExpected) =
            _checkResponseOrdering(ctx, channel, metadata, messagePayloads, _messageQueues);
        if (outcome != OrderingOutcome.Ok) {
            if (channel.status == ClprTypes.ChannelStatus.CLOSING) {
                // A CLOSING channel receiving out-of-order responses is unrecoverable — revert.
                if (outcome == OrderingOutcome.StructuralViolation) revert ClprTypes.ClprBundleVerificationFailed();
                // AwaitingReply on a CLOSING channel: dispatch is skipped. AwaitingReply only fires
                // when nextExpectedReplyId <= lastDataMessageId, which forces dataAcked false too -
                // so this call can't actually transition anything here; it's a safe no-op.
                _applyStateMachine(ctx.channelId, channel, metadata, ctx.newAckedMessageId);
            } else if (channel.status == ClprTypes.ChannelStatus.ACTIVE) {
                channel.status = ClprTypes.ChannelStatus.PAUSED;
                emit ChannelStatusChanged(ctx.channelId, ClprTypes.ChannelStatus.PAUSED);
            }
            // Commit the verified ack even though dispatch is skipped
            _deleteAckedNonDataMessages(ctx, _messageQueues);
            channel.ackedMessageId = ctx.newAckedMessageId;
            return (ctx, channel, metadata, messagePayloads, true);
        }

        channel.nextExpectedReplyId = nextExpected;
    }

    /// @dev Steps 8-11 of bundle processing (see STACK STRATEGY for why this is a separate function).
    function _applyBundle(
        BundleContext memory ctx,
        ClprTypes.Channel memory channel,
        ClprTypes.QueueMetadata memory metadata,
        bytes[] memory messagePayloads,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues,
        mapping(bytes32 => ClprTypes.Connector) storage _connectors,
        mapping(bytes32 => bool) storage _connectorExists,
        mapping(bytes32 => uint256) storage _connectorInflightCount,
        mapping(bytes32 => mapping(bytes32 => uint32)) storage _connectorQueueCounts,
        mapping(address => uint256) storage _pendingWithdrawals
    ) internal {
        // ── Step 8: Auto-resume ──────────────────────────────────────
        if (channel.status == ClprTypes.ChannelStatus.PAUSED) {
            channel.status = ClprTypes.ChannelStatus.ACTIVE;
            emit ChannelStatusChanged(ctx.channelId, ClprTypes.ChannelStatus.ACTIVE);
        }

        // ── Step 9a: Lazy config propagation ────────────────────────
        // Both nanosSinceEpoch and lastConfigTimestamp are stored as uint96 nanoseconds.
        if (
            channel.status == ClprTypes.ChannelStatus.ACTIVE && ctx.config.nanosSinceEpoch > channel.lastConfigTimestamp
        ) {
            channel.lastConfigTimestamp = ctx.config.nanosSinceEpoch;
            bytes memory controlPayload = ClprProtobuf.encodeControlMessage(ctx.config);
            _enqueueMessage(ctx.channelId, channel, controlPayload, _messageQueues, ClprTypes.MessageType.CONTROL);
        }

        // ── Step 9b: Delete acked non-data messages (CONTROL and REPLY) ──
        _deleteAckedNonDataMessages(ctx, _messageQueues);

        // ── Step 10: Per-message dispatch loop ──────────────────────
        _dispatchMessages(
            ctx,
            channel,
            messagePayloads,
            _messageQueues,
            _connectors,
            _connectorExists,
            _connectorInflightCount,
            _connectorQueueCounts,
            _pendingWithdrawals
        );

        // Update receivedMessageId and receivedRunningHash
        if (ctx.expectedCount > 0) {
            channel.receivedMessageId = ctx.expectedFirstId + ctx.expectedCount - 1;
            channel.receivedRunningHash = ctx.computedHash;
        }

        // Update ackedMessageId
        channel.ackedMessageId = ctx.newAckedMessageId;

        // ── Step 11: Channel state machine ────────────────────────
        _applyStateMachine(ctx.channelId, channel, metadata, ctx.newAckedMessageId);

        emit BundleProcessed(ctx.channelId, channel.receivedMessageId, ctx.newAckedMessageId, messagePayloads.length);
    }

    // ── Internal: State machine ───────────────────────────────────────────

    /// @dev True when all outbound DATA Messages have been acknowledged AND answered.
    ///      `lastDataMessageId == 0` means no DATA Message was ever sent.
    ///      Requires the peer's ack to cover every DATA Message AND `nextExpectedReplyId` to
    ///      have advanced past it: a DATA Message that is acked but not yet answered must not
    ///      drain. Response Messages this side generates may still be in flight and drain
    ///      through DRAINED, so they are deliberately NOT considered here.
    function _allDataAcked(uint64 lastDataMessageId, uint64 acked, uint64 nextExpectedReplyId)
        internal
        pure
        returns (bool)
    {
        return lastDataMessageId == 0 || (acked >= lastDataMessageId && nextExpectedReplyId > lastDataMessageId);
    }

    /// @dev True when every outbound message (DATA and Response) has been acked.
    ///      `nextMessageId == 1` means nothing was ever sent (vacuously acked). Gates
    ///      DRAINED -> CLOSED, which requires the final in-flight Response Messages to be
    ///      acknowledged before the channel may close.
    function _allOutboundAcked(uint64 nextMessageId, uint64 acked) internal pure returns (bool) {
        return nextMessageId == 1 || acked >= nextMessageId - 1;
    }

    /// @dev True when every message in the peer's proven queue has been received. A bundle may
    ///      carry only a prefix of that queue, so DRAINED -> CLOSED must wait for the rest.
    function _allInboundReceived(ClprTypes.Channel memory channel, ClprTypes.QueueMetadata memory metadata)
        private
        pure
        returns (bool)
    {
        return uint256(channel.receivedMessageId) + 1 >= metadata.nextMessageId;
    }

    /// @dev One state-machine transition; returns `current` unchanged if no rule fires.
    ///      SINGLE source of truth for the transition rules: `_applyStateMachine` applies and
    ///      emits each hop, while `_checkBundleProgress` only asks whether a transition would
    ///      fire. Routing both through here keeps them from drifting apart. `dataAcked` gates
    ///      CLOSING -> DRAINED (DATA only); `allAcked` and `inboundReceived` gate DRAINED -> CLOSED.
    function _stepStatus(
        ClprTypes.ChannelStatus current,
        ClprTypes.ChannelStatus peer,
        bool dataAcked,
        bool allAcked,
        bool inboundReceived
    ) private pure returns (ClprTypes.ChannelStatus) {
        bool peerClosing = peer == ClprTypes.ChannelStatus.CLOSING || peer == ClprTypes.ChannelStatus.DRAINED
            || peer == ClprTypes.ChannelStatus.CLOSED;
        bool peerDone = peer == ClprTypes.ChannelStatus.DRAINED || peer == ClprTypes.ChannelStatus.CLOSED;

        // ACTIVE || PAUSED -> CLOSING
        if ((current == ClprTypes.ChannelStatus.ACTIVE || current == ClprTypes.ChannelStatus.PAUSED) && peerClosing) {
            return ClprTypes.ChannelStatus.CLOSING;
        }
        // CLOSING -> DRAINED: all DATA acked; responses may drain later.
        if (current == ClprTypes.ChannelStatus.CLOSING && dataAcked) {
            return ClprTypes.ChannelStatus.DRAINED;
        }
        // DRAINED -> CLOSED: peer done, all our messages (incl. responses) acked, all of theirs received.
        if (current == ClprTypes.ChannelStatus.DRAINED && peerDone && allAcked && inboundReceived) {
            return ClprTypes.ChannelStatus.CLOSED;
        }
        return current;
    }

    function _applyStateMachine(
        bytes32 channelId,
        ClprTypes.Channel memory channel,
        ClprTypes.QueueMetadata memory metadata,
        uint64 newAckedMessageId
    ) internal {
        bool dataAcked = _allDataAcked(channel.lastDataMessageId, newAckedMessageId, channel.nextExpectedReplyId);
        bool allAcked = _allOutboundAcked(channel.nextMessageId, newAckedMessageId);
        bool inboundReceived = _allInboundReceived(channel, metadata);
        // Walk to the settled status, emitting each hop. Transitions are monotonic
        // (ACTIVE -> CLOSING -> DRAINED -> CLOSED), so this terminates in <= 3 steps.
        ClprTypes.ChannelStatus next = _stepStatus(channel.status, metadata.state, dataAcked, allAcked, inboundReceived);
        while (next != channel.status) {
            channel.status = next;
            emit ChannelStatusChanged(channelId, next);
            next = _stepStatus(channel.status, metadata.state, dataAcked, allAcked, inboundReceived);
        }
    }

    // ── Internal: Response ordering check ─────────────────────────────────

    /// @dev Outcome of the Step 7 response-ordering pre-scan.
    enum OrderingOutcome {
        Ok,
        /// A REPLY in this bundle is backward/duplicate, targets an unsent message, or skips
        /// an earlier live DATA - the proof itself is malformed.
        StructuralViolation,
        /// The bundle reaches the end of the peer's queue, yet the ack covers a live DATA
        /// message with no REPLY for it.
        AwaitingReply
    }

    function _isMessageValueOfTypeData(
        bytes32 channelId,
        uint64 id,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues
    ) private view returns (bool) {
        bytes storage payload = _messageQueues[channelId][id].payload;
        return payload.length > 0 && _storedPayloadIsData(payload);
    }

    /// @dev Reads one byte, so the cost does not grow with the payload: a stored payload starts with its
    ///      one-byte protobuf field key, and DATA is field 1.
    function _storedPayloadIsData(bytes storage payload) private view returns (bool) {
        return uint8(payload[0]) >> 3 == 1;
    }

    /// @dev Validates cross-bundle reply ordering using channel.nextExpectedReplyId.
    ///      Every inbound REPLY must arrive for the oldest un-replied outbound DATA id.
    ///      This catches out-of-order replies that span bundle boundaries.
    ///
    ///      The check walks every inbound REPLY in order and verifies that its messageId
    ///      matches the current `nextExpectedReplyId`. After a match, `nextExpectedReplyId`
    ///      is advanced past any non-DATA or pruned (zero-payload) outbound ids to the
    ///      next live outbound DATA.
    ///
    ///      The walk starts at `ctx.messageStartIndex`, skipping the leading already-received
    ///      duplicate prefix exactly as the running-hash (Step 5) and dispatch (Step 10) loops
    ///      do. A peer legitimately re-sends messages until its ack round-trips, and a read-only
    ///      proof format (the Hiero block-stream StateProof) cannot be trimmed endpoint-side, so
    ///      those duplicates reach this pre-scan by design. Re-scanning them would compare an
    ///      already-consumed REPLY against an already-advanced `nextExpectedReplyId` and report
    ///      a spurious backward-reply violation, pausing the channel and dropping the genuinely
    ///      new messages that follow it in the same bundle.
    ///
    ///      AwaitingReply is reported only when the bundle reaches the end of the peer's queue.
    ///      A prefix bundle returns Ok even if its ack covers live DATA that has no REPLY yet.
    ///
    /// @return outcome Ok, or the reason Step 7 must skip dispatch (see OrderingOutcome).
    /// @return nextExpectedReplyId Reply cursor to commit to the channel; 0 unless the outcome is Ok.
    function _checkResponseOrdering(
        BundleContext memory ctx,
        ClprTypes.Channel memory channel,
        ClprTypes.QueueMetadata memory metadata,
        bytes[] memory messagePayloads,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues
    ) internal view returns (OrderingOutcome, uint64) {
        uint64 nextExpectedReplyId = channel.nextExpectedReplyId;
        uint64 nextMessageId = channel.nextMessageId;
        bytes32 channelId = ctx.channelId;

        // Start past the already-received duplicate prefix; see the note above.
        for (uint256 j = ctx.messageStartIndex; j < messagePayloads.length; j++) {
            // Unknown/empty payloads are left for _dispatchMessages, whose getMessageType rejects them.
            (bool known, ClprTypes.MessageType mt) = ClprProtobuf.tryGetMessageType(messagePayloads[j]);
            if (!known || mt != ClprTypes.MessageType.REPLY) continue;

            uint64 replyMessageId = ClprProtobuf.decodeReplyMessage(messagePayloads[j]).messageId;

            // A REPLY for an unsent outbound message is a violation.
            if (replyMessageId >= nextMessageId) return (OrderingOutcome.StructuralViolation, 0);

            // Backward/duplicate reply - violation.
            if (nextExpectedReplyId > replyMessageId) return (OrderingOutcome.StructuralViolation, 0);

            // Every id between the cursor and this REPLY's must be non-DATA or pruned: a live
            // DATA there means this REPLY arrived out of order.
            while (nextExpectedReplyId < replyMessageId) {
                if (
                    nextExpectedReplyId < nextMessageId
                        && _isMessageValueOfTypeData(channelId, nextExpectedReplyId, _messageQueues)
                ) {
                    return (OrderingOutcome.StructuralViolation, 0);
                }
                nextExpectedReplyId++;
            }

            // nextExpectedReplyId == replyId guaranteed here
            nextExpectedReplyId++;
            while (nextExpectedReplyId < nextMessageId) {
                if (_isMessageValueOfTypeData(channelId, nextExpectedReplyId, _messageQueues)) break;
                nextExpectedReplyId++;
            }
        }

        // The peer enqueues each REPLY in the transaction that receives its DATA, so an acked DATA
        // without a REPLY is conclusive only once the bundle reaches the end of the peer's queue;
        // short of that, the missing REPLYs are among the messages the peer has yet to relay.
        uint64 tail = messagePayloads.length > 0 ? metadata.lastMessageId : channel.receivedMessageId;

        if (uint256(tail) + 1 < metadata.nextMessageId) return (OrderingOutcome.Ok, nextExpectedReplyId);

        // After processing all inbound REPLYs, verify that every newly-acked outbound DATA
        // (ids in range [old nextExpectedReplyId ... newAckedMessageId]) has received its REPLY.
        uint64 scanId = nextExpectedReplyId;
        uint256 scanEnd = uint256(ctx.newAckedMessageId) + 1;
        if (scanEnd > uint256(scanId) + ACKED_SCAN_ID_BUDGET) scanEnd = uint256(scanId) + ACKED_SCAN_ID_BUDGET;
        while (scanId < scanEnd) {
            if (scanId < nextMessageId && _isMessageValueOfTypeData(channelId, scanId, _messageQueues)) {
                // A live DATA message was acked but no REPLY arrived — awaiting reply, not malformed.
                return (OrderingOutcome.AwaitingReply, 0);
            }
            scanId++;
        }

        // Commit the scan: an id it passed holds no live DATA and never will, so no later bundle reads it again.
        return (OrderingOutcome.Ok, scanId);
    }

    // ── Internal: Delete acked non-data messages ──────────────────────────

    /// @dev Stores its position when the budget ends, and the next bundle continues there.
    function _deleteAckedNonDataMessages(
        BundleContext memory ctx,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues
    ) internal {
        uint256 cursorSlot = ctx.ackedDeleteCursorSlot;
        uint64 id;
        assembly ("memory-safe") {
            id := sload(cursorSlot)
        }
        if (id >= ctx.newAckedMessageId) return;

        uint256 words;
        while (id < ctx.newAckedMessageId && words < ACKED_DELETE_WORD_BUDGET) {
            id++;
            bytes storage payload = _messageQueues[ctx.channelId][id].payload;
            uint256 length = payload.length;
            // The length word and the running-hash word, then the payload words of a deleted message.
            words += 2;
            if (length > 0 && !_storedPayloadIsData(payload)) {
                words += (length + 31) / 32;
                delete _messageQueues[ctx.channelId][id];
            }
        }
        assembly ("memory-safe") {
            sstore(cursorSlot, id)
        }
    }

    // ── Internal: Message dispatch loop ────────────────────────────────────

    function _dispatchMessages(
        BundleContext memory ctx,
        ClprTypes.Channel memory channel,
        bytes[] memory messagePayloads,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues,
        mapping(bytes32 => ClprTypes.Connector) storage _connectors,
        mapping(bytes32 => bool) storage _connectorExists,
        mapping(bytes32 => uint256) storage _connectorInflightCount,
        mapping(bytes32 => mapping(bytes32 => uint32)) storage _connectorQueueCounts,
        mapping(address => uint256) storage _pendingWithdrawals
    ) internal {
        BundleDecodeHelper helper = BundleDecodeHelper(ctx.decodeHelperAddr);
        // receivedMsgId advances in lockstep with i (which starts at messageStartIndex), so the
        // first dispatched message gets expectedFirstId. expectedCount is bounded by the uint16
        // maxMessagesPerBundle throttle (validated in _validateAndPrepare), so it cannot overflow.
        uint64 receivedMsgId = ctx.expectedFirstId;
        for (uint256 i = ctx.messageStartIndex; i < messagePayloads.length;) {
            bytes memory payload = messagePayloads[i];
            ClprTypes.MessageType msgType = ClprProtobuf.getMessageType(payload);

            if (msgType == ClprTypes.MessageType.DATA) {
                try helper.decodeData(payload) returns (ClprTypes.DecodedDataMessage memory decoded) {
                    _processDataMessageDecoded(
                        ctx,
                        channel,
                        decoded,
                        receivedMsgId,
                        _messageQueues,
                        _connectors,
                        _connectorExists,
                        _pendingWithdrawals
                    );
                } catch (bytes memory reason) {
                    // ClprProtobuf always reverts with data, so empty data means the decode ran out of
                    // gas: the submitter's gas limit is at fault, not the message, and the bundle reverts
                    // rather than consuming the message. Same for CONTROL below.
                    if (reason.length == 0) revert InsufficientGasForDecode();
                    // A malformed DATA envelope is a fault of the remote CLPR Service, not of an
                    // application, so it rejects the entire bundle. Only `messageData` is opaque to
                    // the protocol; the application failing on it is an APPLICATION_ERROR reply.
                    _revertWith(reason);
                }
            } else if (msgType == ClprTypes.MessageType.REPLY) {
                _processReplyMessageDecoded(
                    ctx,
                    helper.decodeReply(payload),
                    _messageQueues,
                    _connectors,
                    _connectorExists,
                    _connectorInflightCount,
                    _connectorQueueCounts,
                    _pendingWithdrawals
                );
            } else {
                // ClprTypes.MessageType.CONTROL
                try helper.decodeControl(payload) returns (ClprTypes.DecodedControl memory decoded) {
                    _processControlMessageDecoded(ctx, decoded, channel);
                } catch (bytes memory reason) {
                    if (reason.length == 0) revert InsufficientGasForDecode();
                    _revertWith(reason);
                }
            }
            unchecked {
                ++i;
                ++receivedMsgId;
            }
        }
    }

    /// @dev Re-throw raw revert bytes unchanged, preserving the original error selector and
    ///      arguments.
    function _revertWith(bytes memory reason) private pure {
        assembly ("memory-safe") {
            revert(add(reason, 32), mload(reason))
        }
    }

    // ── Internal: Message type processors ──────────────────────────────────

    /// @dev Process a CONTROL message using a pre-decoded struct (decode isolated in BundleDecodeHelper).
    ///      If the control message carries a new ClprLedgerConfiguration (nanosSinceEpoch > 0),
    ///      updates the peer config timestamp and throttles.
    function _processControlMessageDecoded(
        BundleContext memory ctx,
        ClprTypes.DecodedControl memory control,
        ClprTypes.Channel memory channel
    ) internal pure {
        if (control.config.nanosSinceEpoch > 0) {
            // Reject unrecognized protocol versions by reverting the entire bundle rather
            // than silently skipping this message — forward-incompatible protocol changes
            // must not be silently ignored (spec §1.1, §3.1.1).
            if (control.config.protocolVersion != ctx.config.protocolVersion) {
                revert ClprTypes.ClprProtocolVersionMismatch();
            }
            // Reject replayed/stale ConfigUpdates: the incoming timestamp must be strictly
            // greater than the stored one (spec §1.3).
            if (control.config.nanosSinceEpoch <= channel.peerConfigTimestamp) {
                revert ClprTypes.ClprReplayDetected();
            }
            // Store nanosSinceEpoch directly as uint96; no seconds conversion.
            channel.peerConfigTimestamp = control.config.nanosSinceEpoch;
            ClprTypes.validateThrottles(control.config.throttles);
            channel.peerThrottles = control.config.throttles;
        }
    }

    /// @dev Charges the connector for the gas used (`_executionCharge`), paid to the submitter. When
    ///      `_chargesExecution` is false, execution is free: no balance check, charge or slash.
    function _processDataMessageDecoded(
        BundleContext memory ctx,
        ClprTypes.Channel memory channel,
        ClprTypes.DecodedDataMessage memory data,
        uint64 receivedMsgId,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues,
        mapping(
            bytes32 => ClprTypes.Connector
        ) storage _connectors,
        mapping(bytes32 => bool) storage _connectorExists,
        mapping(address => uint256) storage _pendingWithdrawals
    ) internal {
        if (!ConnectorLib.has(_connectorExists, ctx.channelId, data.connectorId)) {
            _enqueueReplyAndEmit(
                ctx, channel, receivedMsgId, ClprTypes.ReplyStatus.CONNECTOR_NOT_FOUND, "", _messageQueues
            );
            return;
        }

        // Bound the gas forwarded to the application by what the connector can actually pay for,
        // so the endpoint never performs work it cannot recover the cost of.

        address connectorContract =
            ConnectorLib.getContract(_connectors, _connectorExists, ctx.channelId, data.connectorId);
        uint256 gasLimit = ctx.throttles.maxGasPerMessage;
        if (_chargesExecution(ctx)) {
            uint256 affordableGas = _affordableGas(ctx, connectorContract);
            if (affordableGas == 0) {
                _slashConnector(ctx, data.connectorId, _connectors, _connectorExists, _pendingWithdrawals);
                _enqueueReplyAndEmit(
                    ctx, channel, receivedMsgId, ClprTypes.ReplyStatus.CONNECTOR_UNDERFUNDED, "", _messageQueues
                );
                return;
            }
            if (affordableGas < gasLimit) gasLimit = affordableGas;
        }

        address targetApp = _bytesToAddress(data.targetApplication);
        if (targetApp.code.length == 0) {
            _notifyConnectorInbound(ctx, connectorContract, receivedMsgId, data);
            _enqueueReplyAndEmit(
                ctx, channel, receivedMsgId, ClprTypes.ReplyStatus.APPLICATION_ERROR, "", _messageQueues
            );
            return;
        }

        // Read before the calldata is encoded, so the connector is charged for encoding the call as well as
        // running it.
        uint256 gasBefore = gasleft();
        // The application runs in a frame of this contract's own, so a call rejected there is undone with it.
        // slither-disable-next-line low-level-calls
        (bool invoked, bytes memory result) = address(this)
            .call(
                abi.encodeCall(
                    MessagingLogic.invokeApplication,
                    (
                        targetApp,
                        gasLimit,
                        abi.encodeCall(IClprApplication.onClprMessage, (ctx.channelId, data.sender, data.messageData)),
                        receivedMsgId,
                        channel.peerThrottles.maxMessagePayloadBytes
                    )
                )
            );
        uint256 gasUsed = gasBefore - gasleft();
        // Read before anything else runs: re-raises a revert of the invocation frame itself.
        bytes memory rejectionReason = invoked ? bytes("") : _rejectionReason(result);

        uint256 totalCharge = _executionCharge(ctx, gasUsed);
        if (totalCharge > 0) {
            bool charged = ConnectorLib.charge(
                _connectors,
                _connectorExists,
                _pendingWithdrawals,
                ctx.feeAsset,
                ctx.fallbackRecipient,
                ctx.channelId,
                data.connectorId,
                totalCharge,
                ctx.bundleSubmitter,
                ctx.econ.connectorPaymentGasLimit
            );
            if (!charged) {
                _slashConnector(ctx, data.connectorId, _connectors, _connectorExists, _pendingWithdrawals);
            }
        }

        // Best-effort: a connector revert does not block message processing.
        _notifyConnectorInbound(ctx, connectorContract, receivedMsgId, data);

        if (invoked) {
            // The invocation returned the encoded SUCCESS REPLY, already checked against the peer's limit.
            _enqueueMessage(
                ctx.channelId, channel, abi.decode(result, (bytes)), _messageQueues, ClprTypes.MessageType.REPLY
            );
            emit MessageDispatched(ctx.channelId, receivedMsgId, ClprTypes.ReplyStatus.SUCCESS);
        } else {
            _enqueueReplyAndEmit(
                ctx, channel, receivedMsgId, ClprTypes.ReplyStatus.APPLICATION_ERROR, rejectionReason, _messageQueues
            );
        }
    }

    function _notifyConnectorInbound(
        BundleContext memory ctx,
        address connectorContract,
        uint64 receivedMsgId,
        ClprTypes.DecodedDataMessage memory data
    ) internal {
        // A call with no gas would fail and emit ConnectorInboundCallbackFailed for every message.
        if (connectorContract.code.length == 0 || ctx.econ.connectorInboundGasStipend == 0) return;
        // onInboundMessage returns nothing, so only `success` is kept.
        // slither-disable-next-line unused-return
        (bool success,,) = ExactGasCall.callWithExactGas(
            connectorContract,
            ctx.econ.connectorInboundGasStipend,
            abi.encodeCall(
                IClprConnector.onInboundMessage,
                (ctx.channelId, receivedMsgId, data.sender, data.targetApplication, data.messageData)
            ),
            0
        );
        if (!success) emit ConnectorInboundCallbackFailed(ctx.channelId, receivedMsgId);
    }

    /// @dev Charges the source connector for the gas the sender's onClprResponse callback used
    ///      (`_executionCharge`, zero when execution is free), paid to the submitter.
    function _processReplyMessageDecoded(
        BundleContext memory ctx,
        ClprTypes.DecodedReply memory reply,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues,
        mapping(bytes32 => ClprTypes.Connector) storage _connectors,
        mapping(bytes32 => bool) storage _connectorExists,
        mapping(bytes32 => uint256) storage _connectorInflightCount,
        mapping(bytes32 => mapping(bytes32 => uint32)) storage _connectorQueueCounts,
        mapping(address => uint256) storage _pendingWithdrawals
    ) internal {
        bytes32 channelId = ctx.channelId;
        ClprTypes.MessageValue memory message = _messageQueues[channelId][reply.messageId];
        delete _messageQueues[channelId][reply.messageId];

        // connectorIdForReply holds the connectorId for every DATA original and is bytes32(0) for CONTROL/REPLY
        bytes32 connectorId = message.connectorIdForReply;
        if (connectorId == bytes32(0)) {
            emit ReplyDelivered(channelId, reply.messageId, reply.status);
            return;
        }

        bytes memory senderBytes = ClprProtobuf.decodeDataMessage(message.payload).sender;
        _connectorInflightCount[keccak256(abi.encodePacked(channelId, connectorId))]--;
        _connectorQueueCounts[channelId][connectorId]--;

        if (
            reply.status == ClprTypes.ReplyStatus.CONNECTOR_NOT_FOUND
                || reply.status == ClprTypes.ReplyStatus.CONNECTOR_UNDERFUNDED
        ) {
            _slashConnector(ctx, connectorId, _connectors, _connectorExists, _pendingWithdrawals);
        }

        // REENTRANCY INVARIANT: this hands control to untrusted application code while
        // channel state is mid-update. The storage maps touched above (message slot,
        // inflight/quota counters) are already written, but `channel` is an in-memory copy —
        // `_channels[channelId]` is NOT persisted until the dispatch loop finishes, so
        // storage still holds the pre-bundle cursors. Two things keep this safe:
        //   1. Write paths: submitBundle (and the other mutating entry points) are
        //      nonReentrant.
        //   2. Read paths: view functions are NOT guarded, so a read during this window can
        //      observe inconsistent state (read-only reentrancy). This is only safe because no
        //      CLPR view is consumed by another contract as an authoritative oracle. If that
        //      ever changes, such a view must revert under the reentrancy guard.
        uint256 gasUsed;
        if (senderBytes.length == 20 && _bytesToAddress(senderBytes).code.length > 0) {
            uint256 gasBefore = gasleft();
            // Best-effort: a failed onClprResponse does not undo the delivered reply.
            // slither-disable-next-line unused-return
            ExactGasCall.callWithExactGas(
                _bytesToAddress(senderBytes),
                ctx.throttles.maxGasPerMessage,
                abi.encodeCall(
                    IClprApplication.onClprResponse,
                    (channelId, reply.messageId, uint8(reply.status), reply.messageReplyData)
                ),
                0
            );
            gasUsed = gasBefore - gasleft();
        }

        // A failed charge is not slashed: source-side slashing is keyed only on the reply status,
        // and slashing here would penalise a CONNECTOR_NOT_FOUND/UNDERFUNDED reply twice. The
        // submitter absorbs the unpaid cost, including when the slash above banned the connector.
        uint256 totalCharge = _executionCharge(ctx, gasUsed);
        if (totalCharge > 0) {
            ConnectorLib.charge(
                _connectors,
                _connectorExists,
                _pendingWithdrawals,
                ctx.feeAsset,
                ctx.fallbackRecipient,
                channelId,
                connectorId,
                totalCharge,
                ctx.bundleSubmitter,
                ctx.econ.connectorPaymentGasLimit
            );
        }

        emit ReplyDelivered(channelId, reply.messageId, reply.status);
    }

    // ── Internal: Helpers ──────────────────────────────────────────────────

    /// @dev Charge in fee-asset units, zero when execution is free.
    function _executionCharge(BundleContext memory ctx, uint256 gasUsed) internal view returns (uint256) {
        if (!_chargesExecution(ctx)) return 0;
        uint256 actualCharge = gasUsed * tx.gasprice;
        return (actualCharge + actualCharge * ctx.econ.endpointMarginPercent / 100) * ctx.gasCostMultiplier
            / ctx.gasCostDivisor;
    }

    /// @dev Gas the connector's fee-asset balance pays for at `tx.gasprice` plus margin. Anyone can send the
    ///      connector tokens, so the balance is capped where the product would overflow and revert the
    ///      bundle; a capped balance still pays for far more than `maxGasPerMessage`.
    function _affordableGas(BundleContext memory ctx, address connectorContract) private view returns (uint256) {
        uint256 balance = FeeAssetLib.balanceOf(ctx.feeAsset, connectorContract);
        uint256 maxBalance = type(uint256).max / (ctx.gasCostDivisor * 100);
        if (balance > maxBalance) balance = maxBalance;
        return balance * ctx.gasCostDivisor * 100
            / ((100 + uint256(ctx.econ.endpointMarginPercent)) * tx.gasprice * ctx.gasCostMultiplier);
    }

    /// @dev `tx.gasprice` is zero in some test/L2 environments; the DATA affordability bound divides by it.
    function _chargesExecution(BundleContext memory ctx) private view returns (bool) {
        return ctx.econ.messageExecutionCost > 0 && tx.gasprice > 0;
    }

    function _enqueueMessage(
        bytes32 channelId,
        ClprTypes.Channel memory channel,
        bytes memory payload,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues,
        ClprTypes.MessageType msgType
    ) internal {
        bytes32 newHash = sha256(abi.encodePacked(channel.sentRunningHash, sha256(payload)));

        _messageQueues[channelId][channel.nextMessageId] =
            ClprTypes.MessageValue({payload: payload, runningHashAfterProcessing: newHash, connectorIdForReply: ""});

        emit MessageQueued(channelId, channel.nextMessageId, msgType);

        channel.nextMessageId++;
        channel.sentRunningHash = newHash;
    }

    /// @dev A REPLY with data over the peer's `maxMessagePayloadBytes` is queued as an `APPLICATION_ERROR` without
    ///      data instead, so oversized application revert or return data cannot halt the channel.
    function _enqueueReplyAndEmit(
        BundleContext memory ctx,
        ClprTypes.Channel memory channel,
        uint64 receivedMsgId,
        ClprTypes.ReplyStatus status,
        bytes memory responseData,
        mapping(bytes32 => mapping(uint64 => ClprTypes.MessageValue)) storage _messageQueues
    ) internal {
        bytes memory replyPayload = ClprProtobuf.encodeReplyMessage(receivedMsgId, status, responseData);
        if (responseData.length > 0 && replyPayload.length > channel.peerThrottles.maxMessagePayloadBytes) {
            status = ClprTypes.ReplyStatus.APPLICATION_ERROR;
            replyPayload = ClprProtobuf.encodeReplyMessage(receivedMsgId, status, "");
        }
        _enqueueMessage(ctx.channelId, channel, replyPayload, _messageQueues, ClprTypes.MessageType.REPLY);
        emit MessageDispatched(ctx.channelId, receivedMsgId, status);
    }

    /// @dev The reason `MessagingLogic.invokeApplication` rejected the application call with. Any other revert comes
    ///      from the invocation frame itself, for example `ExactGasCall.InsufficientGasForCall` or running out of
    ///      gas, and is re-raised so the bundle reverts.
    function _rejectionReason(bytes memory result) private pure returns (bytes memory) {
        // Only the selector is compared.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (result.length >= 4 && bytes4(result) == MessagingLogic.ApplicationCallRejected.selector) {
            // Drop the selector: the length word moves 4 bytes forward over it.
            assembly ("memory-safe") {
                let length := sub(mload(result), 4)
                result := add(result, 4)
                mstore(result, length)
            }
            return abi.decode(result, (bytes));
        }
        assembly ("memory-safe") {
            revert(add(result, 0x20), mload(result))
        }
    }

    /// @dev Slash `connectorId` using the bundle's economic parameters. Shared by the DATA
    ///      underfunded / charge-failure paths and the REPLY source-side slash.
    function _slashConnector(
        BundleContext memory ctx,
        bytes32 connectorId,
        mapping(bytes32 => ClprTypes.Connector) storage _connectors,
        mapping(bytes32 => bool) storage _connectorExists,
        mapping(address => uint256) storage _pendingWithdrawals
    ) internal {
        (, bool banned) = ConnectorLib.slash(
            _connectors,
            _connectorExists,
            _pendingWithdrawals,
            ctx.feeAsset,
            ctx.fallbackRecipient,
            ctx.channelId,
            connectorId,
            ctx.bundleSubmitter,
            ctx.econ.basePenalty,
            ctx.econ.penaltyMultiplier,
            ctx.econ.slashBanThreshold
        );
        if (banned) ctx.bannedCount++;
    }

    /// @dev Convert bytes to an address. Returns address(0) for empty or non-20-byte input
    ///      rather than reverting, so a malformed address in a DATA payload results in
    ///      APPLICATION_ERROR (no-contract dispatch) instead of a whole-bundle revert.
    function _bytesToAddress(bytes memory b) internal pure returns (address addr) {
        if (b.length != 20) return address(0);
        assembly ("memory-safe") {
            addr := mload(add(b, 20))
        }
    }
}
