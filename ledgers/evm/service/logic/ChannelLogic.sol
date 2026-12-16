// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprTypes, ChannelStatusChanged} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {BundleLib} from "@hiero-ledger/clpr/service/libraries/service/BundleLib.sol";
import {ConnectorLib} from "@hiero-ledger/clpr/service/libraries/service/ConnectorLib.sol";
import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {LogicModuleBase} from "@hiero-ledger/clpr/service/logic/base/LogicModuleBase.sol";

/// @title ChannelLogic
/// @notice Channel lifecycle: open, close, and inspect channels.
/// @dev Executed via delegatecall from ClprService. All state reads and writes
///      operate on ClprServiceStorage slots in the router's storage.
contract ChannelLogic is LogicModuleBase {
    constructor() {}

    // ── Public views ───────────────────────────────────────────────────────

    /// @notice Number of completed channels that are not CLOSED.
    function channelCount() external view returns (uint256) {
        return _channelCount;
    }

    /// @notice Returns the full channel record for `_channelId`.
    /// @dev Reverts with `ClprChannelNotFound` if the channel does not exist.
    /// @param _channelId The channel identifier.
    function getChannel(bytes32 _channelId) external view returns (ClprTypes.Channel memory) {
        if (!_channelExists[_channelId]) revert ClprTypes.ClprChannelNotFound();
        return _channels[_channelId];
    }

    /// @notice Return the Channel's cached peer `ClprEndpointManifest`.
    /// @dev The manifest is stored out-of-line from the Channel struct (see
    ///      `ClprServiceStorage._peerEndpointManifests`). Returns a zero manifest (version 0)
    ///      for an unknown channel or one completed without a manifest proof (bring-up).
    /// @param _channelId The channel whose cached peer manifest to return.
    function getPeerEndpointManifest(bytes32 _channelId) external view returns (ClprTypes.ClprEndpointManifest memory) {
        return _peerEndpointManifests[_channelId];
    }

    /// @notice Return the per-Channel peer endpoint roster (legacy view shape).
    /// @dev Derived on the fly from the cached peer manifest — nothing is stored in roster
    ///      shape any more, so the roster can never go stale relative to the manifest.
    ///      Returns an empty array for an unknown channel or an empty manifest.
    /// @param _channelId The channel whose roster to return.
    function getPeerEndpointRoster(bytes32 _channelId) external view returns (ClprTypes.PeerEndpoint[] memory) {
        ClprTypes.Endpoint[] storage eps = _peerEndpointManifests[_channelId].endpoints;
        uint256 len = eps.length;
        ClprTypes.PeerEndpoint[] memory roster = new ClprTypes.PeerEndpoint[](len);
        for (uint256 i = 0; i < len; i++) {
            ClprTypes.Endpoint storage ep = eps[i];
            roster[i] = ClprTypes.PeerEndpoint({
                ipAddress: bytes(ep.ipAddress),
                port: ep.port,
                tlsCertificate: ep.tlsCertificate,
                accountId: ep.accountId,
                registered: true
            });
        }
        return roster;
    }

    // ── Channel lifecycle ───────────────────────────────────────────────

    /// @notice Create a channel to a peer CLPR Service.
    /// @dev Permissionless, and the first successful call for a `channelId` wins: the id commits to
    ///      both services and both verifiers, but not to the config proof, so the channel's initial
    ///      trust anchor is whatever `verifier.verifyConfig` accepts from the first caller.
    ///      Reverts with `ClprInvalidChannelId` unless `channelId` equals {deriveChannelId} over the
    ///      peer chain id and peer service address that `verifyConfig` returns.
    ///      Emits {ChannelCompleted} and {ChannelStatusChanged}.
    /// @param channelId The id both ledgers derive for this channel; also passed to `verifyConfig`.
    /// @param salt Distinguishes channels that share both services and both verifiers.
    /// @param verifier Local IClprVerifier for the peer ledger.
    /// @param peerVerifier The peer ledger's verifier for this ledger, in the peer platform's address
    ///        encoding (20 bytes for an EVM peer). Only hashed into the channel id: a wrong value
    ///        yields an id the peer ledger will not derive.
    /// @param configProof Opaque proof bytes passed to verifier.verifyConfig.
    /// @param endpointManifestProof Proof of the peer's `ClprEndpointManifest`, passed to
    ///        verifier.verifyConfig as its third argument. Must be verifiable against the same
    ///        initial trust anchor the config proof establishes. Empty for bring-up: the
    ///        Channel then starts with an uninitialized (version 0) peer manifest and the
    ///        first manifest-carrying bundle populates it.
    function createChannel(
        bytes32 channelId,
        bytes32 salt,
        address verifier,
        bytes calldata peerVerifier,
        bytes calldata configProof,
        bytes calldata endpointManifestProof
    ) external nonReentrant onlyService whenEnabled {
        if (economicConfig.maxChannels > 0 && _channelCount >= economicConfig.maxChannels) {
            revert ClprTypes.ClprTooManyChannels();
        }
        if (_channelExists[channelId]) revert ClprTypes.ClprChannelAlreadyExists();
        if (verifier.code.length == 0) revert ClprTypes.ClprInvalidVerifierContract();

        _createChannel(channelId, salt, verifier, peerVerifier, configProof, endpointManifestProof);
    }

    /// @notice Close a channel.
    /// @dev Owner-only. An ACTIVE or PAUSED channel moves to CLOSING, and straight on to DRAINED
    ///      when every Data Message has been acknowledged and answered. A DRAINED channel moves to
    ///      CLOSED. Reverts with `ClprInvalidChannelStatus` for a CLOSING or CLOSED channel, or a
    ///      DRAINED one with any outbound message unacknowledged.
    function deleteChannel(bytes32 _channelId) external onlyService whenEnabled {
        if (!_channelExists[_channelId]) revert ClprTypes.ClprChannelNotFound();
        ClprTypes.Channel storage channel = _channels[_channelId];

        // DRAINED: admin recovery path — when the endpoint cannot deliver the
        // close-notification bundle, the admin may force-close directly to CLOSED,
        // but only once every outbound message (including in-flight Responses
        // generated during CLOSING) has been acknowledged; otherwise this would
        // abandon a message the peer never received.
        if (channel.status == ClprTypes.ChannelStatus.DRAINED) {
            if (!BundleLib._allOutboundAcked(channel.nextMessageId, channel.ackedMessageId)) {
                revert ClprTypes.ClprInvalidChannelStatus();
            }
            channel.status = ClprTypes.ChannelStatus.CLOSED;
            _onChannelClosed();
            emit ChannelStatusChanged(_channelId, ClprTypes.ChannelStatus.CLOSED);
            return;
        }

        if (channel.status != ClprTypes.ChannelStatus.ACTIVE && channel.status != ClprTypes.ChannelStatus.PAUSED) {
            revert ClprTypes.ClprInvalidChannelStatus();
        }
        channel.status = ClprTypes.ChannelStatus.CLOSING;
        emit ChannelStatusChanged(_channelId, ClprTypes.ChannelStatus.CLOSING);

        // Same drain condition the bundle path uses for CLOSING -> DRAINED.
        if (BundleLib._allDataAcked(channel.lastDataMessageId, channel.ackedMessageId, channel.nextExpectedReplyId)) {
            channel.status = ClprTypes.ChannelStatus.DRAINED;
            emit ChannelStatusChanged(_channelId, ClprTypes.ChannelStatus.DRAINED);
        }
    }

    /// @notice Compute the channel id both ledgers derive for a channel to `peerChainId`.
    /// @dev Each side is `(chainId, serviceAddress, verifier)`, where `verifier` is the verifier that
    ///      side's service uses for the other ledger. With every field replaced by its keccak256:
    ///      `channelId = keccak256(A.chainId || A.serviceAddress || A.verifier ||
    ///                             B.chainId || B.serviceAddress || B.verifier || salt)`,
    ///      where A is the side whose hashed triple is lower, compared field by field as uint256.
    ///      This side is `(_config.chainId, address(this) as 20 bytes, verifier as 20 bytes)`.
    ///      Reverts with `ClprInvalidChainId` if either chain id is empty.
    /// @param peerChainId CAIP-2 chain id of the peer ledger, as the peer's config proof states it.
    /// @param peerServiceAddress Peer CLPR Service address, as `verifyConfig` returns it.
    /// @param verifier Local IClprVerifier for the peer ledger.
    /// @param peerVerifier The peer ledger's verifier for this ledger, in the peer platform's encoding.
    function deriveChannelId(
        string calldata peerChainId,
        bytes calldata peerServiceAddress,
        address verifier,
        bytes calldata peerVerifier,
        bytes32 salt
    ) external view returns (bytes32) {
        return _deriveChannelId(peerChainId, peerServiceAddress, verifier, peerVerifier, salt);
    }

    // ── Internal helpers ───────────────────────────────────────────────────

    function _createChannel(
        bytes32 _channelId,
        bytes32 salt,
        address verifier,
        bytes calldata peerVerifier,
        bytes calldata configProof,
        bytes calldata endpointManifestProof
    ) internal {
        (bool ok, bytes memory ret) = verifier.staticcall(
            abi.encodeCall(IClprVerifier.verifyConfig, (configProof, _channelId, endpointManifestProof))
        );
        if (!ok) {
            // Empty revert data: no verifyConfig selector
            if (ret.length == 0) revert ClprTypes.ClprInvalidVerifierContract();
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        (
            bytes memory ctxBytes,
            string memory peerChainId,
            bytes memory peerServiceAddress,
            uint96 peerConfigNanos,
            ClprTypes.Throttles memory peerThrottles,
            bytes memory initialTrustAnchor,
            bytes memory initialTrustAnchorId,
            ClprTypes.ClprEndpointManifest memory endpointManifest
        ) = abi.decode(
            ret, (bytes, string, bytes, uint96, ClprTypes.Throttles, bytes, bytes, ClprTypes.ClprEndpointManifest)
        );

        ClprTypes.validateThrottles(peerThrottles);
        bytes32 expected = _deriveChannelId(peerChainId, peerServiceAddress, verifier, peerVerifier, salt);
        if (_channelId != expected) revert ClprTypes.ClprInvalidChannelId();

        ClprTypes.Channel storage channel = _channels[_channelId];
        channel.channelId = _channelId;
        channel.chainId = peerChainId;
        channel.peerServiceAddress = peerServiceAddress;
        channel.verifier = verifier;
        channel.status = ClprTypes.ChannelStatus.ACTIVE;
        channel.nextMessageId = 1;
        channel.nextExpectedReplyId = 1;
        channel.peerConfigTimestamp = peerConfigNanos;
        channel.peerThrottles = peerThrottles;
        channel.lastConfigTimestamp = uint96(block.timestamp) * 1_000_000_000;
        channel.salt = salt;
        channel.trustAnchor = initialTrustAnchor;
        channel.trustAnchorId = initialTrustAnchorId;
        channel.channelContext = ctxBytes;
        ClprTypes.truncateEndpoints(endpointManifest, _config.throttles.maxPeerEndpoints);
        _peerEndpointManifests[_channelId] = endpointManifest;
        channel.endpointManifestVersion = endpointManifest.version;
        _channelExists[_channelId] = true;
        unchecked {
            _channelCount++;
        }

        emit ChannelCompleted(_channelId, peerChainId, peerServiceAddress, verifier, keccak256(verifier.code));
        emit ChannelStatusChanged(_channelId, ClprTypes.ChannelStatus.ACTIVE);
    }

    /// @dev See {deriveChannelId}. Hashing each field first makes the preimage fixed-width, so no
    ///      choice of variable-length peer fields can shift a field boundary.
    function _deriveChannelId(
        string memory peerChainId,
        bytes memory peerServiceAddress,
        address verifier,
        bytes memory peerVerifier,
        bytes32 salt
    ) internal view virtual returns (bytes32) {
        bytes memory localChainId = bytes(_config.chainId);
        if (localChainId.length == 0 || bytes(peerChainId).length == 0) revert ClprTypes.ClprInvalidChainId();

        bytes32[3] memory local = [
            keccak256(localChainId), keccak256(abi.encodePacked(address(this))), keccak256(abi.encodePacked(verifier))
        ];
        bytes32[3] memory peer = [keccak256(bytes(peerChainId)), keccak256(peerServiceAddress), keccak256(peerVerifier)];
        if (_precedes(peer, local)) return keccak256(abi.encodePacked(peer, local, salt));
        return keccak256(abi.encodePacked(local, peer, salt));
    }

    function _precedes(bytes32[3] memory a, bytes32[3] memory b) private pure returns (bool) {
        for (uint256 i = 0; i < 3; ++i) {
            if (a[i] != b[i]) return a[i] < b[i];
        }
        return false;
    }
}
