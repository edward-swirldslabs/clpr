// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroProofIndex} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofIndex.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";
import {ClprHieroProofCodec} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofCodec.sol";
import {
    HintsVerifier,
    HINTS_VK_LEN,
    HINTS_SIG_LEN,
    hintsAggCommitment,
    hintsAggCommitmentInMemory
} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";

/// @title HieroVerifier
/// @notice `IClprVerifier` for bundles originating on a Hiero ledger.
/// @dev Every proof is a `ClprHieroProofCodec` envelope carrying a state proof and, on the bundle path only,
///      an optional key-provenance chain; a bundle may instead carry a chain and a block witness, which only
///      advances the anchor. A state proof runs a four-step pipeline: (1) decode the `StateProof`
///      protobuf, (2) derive the Merkle block root, (3) verify the hinTS aggregate signature via
///      `HintsVerifier`, (4) walk the authenticated leaf paths to extract the proven state items.
///      The channel's trust anchor is keccak256 of its current hinTS verification key, a meta word, then 1 to
///      `MAX_CACHED_AGGREGATES` cached keccak256(aggPk ‖ aggWeight) of block signatures fully verified under that
///      key. A later block signed by a cached aggregate needs only the threshold check and BLS pairing
///      (`HintsVerifier.verifyCachedAggregate`); consensus nodes may each settle on a different signer set, so
///      several are kept. The meta word's top byte is the cursor of the entry the next miss overwrites once the
///      cache is full; the rest is the witness checkpoint, the timestamp of the last block witness the channel
///      accepted as (seconds << 32) | nanos, or zero before any. A witness must be strictly later, so a retained
///      witness bundle cannot move the anchor back to a key the channel has already left. `verifyConfig` takes
///      the initial key from the config proof's own block signature, so the channel opener chooses it; nothing
///      here links that key to the source ledger's ledger_id. A bundle may advance the anchor through successor
///      keys, each authorized by more than one third of its predecessor's weight.
contract HieroVerifier is IClprVerifier {
    /// @notice The channel trust anchor is not keccak256(hintsVk) ‖ meta word ‖ 1 to `MAX_CACHED_AGGREGATES`
    ///         32-byte aggregate commitments.
    error ClprHieroBadTrustAnchor(uint256 length);
    /// @notice A block witness's timestamp is not strictly after the channel's witness checkpoint; both are
    ///         (seconds << 32) | nanos.
    error ClprHieroStaleWitness(uint256 checkpoint, uint256 witnessTime);
    /// @notice The block signature is not the 2,344-byte hintVk || hintSig form.
    error ClprHieroSignatureLength(uint256 length);
    /// @notice The block signature's hintVk does not hash to the trusted key hash.
    error ClprHieroHintsUntrustedVk();

    /// @notice `StateProof` carries no `signed_block_proof` (oneof field 2).
    /// @dev Without a block signature the verifier cannot anchor the block root;
    ///      bundle is rejected outright (same posture as `VerifyBundleCall.execute`).
    error ClprHieroBlockProofMissing();
    /// @notice `StateProof.paths` contains no `state_item_leaf`.
    /// @dev The bundle must prove at least the channel's `StateValue` leaf
    ///      against the signed block root.
    error ClprHieroNoStateItemLeaf();
    /// @notice The proven `ClprChannel` leaf's `channel_id` does not match the
    ///         local channel identity in `channelContext`.
    error ClprHieroChannelMismatch();

    /// @notice A provenance chain does not start from the channel's current hinTS key.
    error ClprHieroAnchorMismatch();
    /// @notice A provenance chain has no links.
    error ClprHieroEmptyProvenanceChain();
    /// @notice A provenance chain has more than `ClprHieroProofCodec.MAX_LINKS` links.
    error ClprHieroProvenanceChainTooLong();
    /// @notice A provenance chain repeats a key, including the anchor key.
    /// @dev The repeat check is per chain. A genuine K_a -> K_b -> K_a roster history (identical party keys and
    ///      weights recurring) reverts here and must be submitted as two chains, K_a -> K_b then K_b -> K_a. The
    ///      split point K_b needs a witness or a state proof signed by K_b.
    error ClprHieroRepeatedProvenanceKey();
    /// @notice A config or config-time endpoint-manifest envelope carries a provenance chain.
    error ClprHieroUnexpectedProvenanceChain();
    /// @notice The config proof already proves an endpoint manifest and a separate manifest proof was also supplied.
    error ClprHieroManifestProvidedTwice();

    /// @dev Most aggregate commitments the trust anchor caches for its key.
    uint256 internal constant MAX_CACHED_AGGREGATES = 10;

    /// @dev Trust anchor bytes before the cached commitments: the key hash and the meta word.
    uint256 internal constant ANCHOR_HEADER_LEN = 64;

    /// @dev Bit offset of the cursor in the trust anchor's meta word.
    uint256 internal constant CURSOR_SHIFT = 248;

    /// @dev The meta word's bits below the cursor: the witness checkpoint.
    uint256 internal constant CHECKPOINT_MASK = type(uint248).max;

    /// @dev Profile byte prefixed to the opaque anchor ID for HieroProof V1 bundle construction.
    bytes1 internal constant HIERO_PROOF_V1_ANCHOR_TYPE = 0x01;

    /// @dev Compact form of Hiero's TSS block signature: hintVk || hintSig, without the WRAPS proof.
    uint256 internal constant BLOCK_SIGNATURE_LEN = HINTS_VK_LEN + HINTS_SIG_LEN;

    /// @notice `HintsVerifier` that checks the hinTS aggregates in block signatures and provenance-chain links.
    HintsVerifier public immutable HINTS_VERIFIER;

    /// @param hintsVerifier_ Pre-deployed `HintsVerifier` shared across this network.
    constructor(HintsVerifier hintsVerifier_) {
        HINTS_VERIFIER = hintsVerifier_;
    }

    /// @inheritdoc IClprVerifier
    /// @dev `proofBytes` is a `ClprHieroProofCodec` envelope and `trustAnchor` the layout described on this
    ///      contract. A malformed envelope, chain or witness encoding reverts with
    ///      `ClprHieroProofCodec.MalformedHieroProof`, an unknown envelope version with
    ///      `ClprHieroProofCodec.UnsupportedHieroProofVersion`.
    ///      Without a provenance chain the state proof must be signed under the channel's key; with one, the chain
    ///      must start at the channel's key and the state proof must be signed under its last key. Only without a
    ///      chain, and only if the signature's aggPk and aggWeight match a cached commitment, do just the threshold
    ///      check and BLS pairing run, leaving `newTrustAnchor` and `newTrustAnchorId` empty. Otherwise the
    ///      aggregate is fully verified and `newTrustAnchorId` prefixes the signing key's hash with the HieroProof
    ///      V1 profile byte. Without a chain `newTrustAnchor` is the anchor with the signature's commitment cached;
    ///      with one it is the last key's hash, the unchanged checkpoint and that commitment alone. A link proves
    ///      only that the predecessor's roster authorized the successor; the block signed under the last key is
    ///      what shows that key was adopted.
    ///      The witness form carries a chain and a block witness instead of a state proof: the witness's
    ///      timestamp must be strictly after the checkpoint, else `ClprHieroStaleWitness`, and its signature must
    ///      be the chain's last key's aggregate over the root it reconstructs. The result is authority-only: zero
    ///      metadata, no payloads, no manifest, the last key's hash, the witness timestamp as checkpoint and the
    ///      witness signature's commitment as `newTrustAnchor`, and the last key's tagged ID as `newTrustAnchorId`.
    ///      Reverts with `ClprTypes.ClprBundleStartsAtOrBeforeAcked` if the proven payloads start at or before
    ///      the proven channel's ackedMessageId, and with `ClprHieroChannelMismatch` unless the proven channel's ID
    ///      is the first 32 bytes of `channelContext`; the remote service address after them is decoded only to
    ///      bind a carried endpoint manifest.
    function verifyBundle(bytes calldata proofBytes, bytes calldata trustAnchor, bytes calldata channelContext)
        external
        view
        returns (
            ClprTypes.QueueMetadata memory metadata,
            bytes[] memory messagePayloads,
            bytes memory newTrustAnchor,
            bytes memory newTrustAnchorId,
            ClprTypes.ClprEndpointManifest memory newEndpointManifest
        )
    {
        (bytes32 signerKeyHash, uint256 checkpoint) = _anchorHeader(trustAnchor);
        (bytes calldata stateProof, bytes calldata chain, bytes calldata witness) =
            ClprHieroProofCodec.decode(proofBytes);

        // The codec only accepts a witness alongside a non-empty chain.
        if (chain.length > 0) {
            if (witness.length > 0) {
                (newTrustAnchor, newTrustAnchorId) = _witnessAnchor(signerKeyHash, checkpoint, chain, witness);
                return (metadata, messagePayloads, newTrustAnchor, newTrustAnchorId, newEndpointManifest);
            }
            (signerKeyHash,) = _advance(signerKeyHash, chain);
        }

        (ClprHieroProofIndex.StateProofIndex memory sp, bytes32 blockRoot, bytes memory hintVk, bytes memory hintSig) =
            _signedStateProof(stateProof, signerKeyHash);
        bytes32 commitment = hintsAggCommitmentInMemory(hintSig);
        // Cached commitments were verified under the channel's key, so they cannot stand in for a chain's last key.
        bool sameKey = chain.length == 0;
        bytes32 cached = sameKey ? _cachedMatch(trustAnchor, commitment) : bytes32(0);
        if (cached != 0) {
            HINTS_VERIFIER.verifyCachedAggregate(hintVk, hintSig, abi.encodePacked(blockRoot), cached);
        } else {
            HINTS_VERIFIER.verifyAggregate(hintVk, hintSig, abi.encodePacked(blockRoot));
            newTrustAnchor = sameKey
                ? _withCached(trustAnchor, commitment)
                : abi.encodePacked(signerKeyHash, checkpoint, commitment);
            newTrustAnchorId = abi.encodePacked(HIERO_PROOF_V1_ANCHOR_TYPE, signerKeyHash);
        }
        (metadata, messagePayloads, newEndpointManifest) = _extractQueue(sp, blockRoot, channelContext);
    }

    /// @dev Extract the queue proven under `blockRoot`, bound to the channel identity in `channelContext`.
    function _extractQueue(
        ClprHieroProofIndex.StateProofIndex memory sp,
        bytes32 blockRoot,
        bytes calldata channelContext
    )
        internal
        view
        returns (
            ClprTypes.QueueMetadata memory metadata,
            bytes[] memory messagePayloads,
            ClprTypes.ClprEndpointManifest memory newEndpointManifest
        )
    {
        // Reverts inside the lib if an authenticated path fails to converge on `blockRoot`
        // or the channel leaf is absent.
        (
            ClprTypes.Channel memory channel,
            bytes[] memory payloads,
            bytes memory manifestWire,
            uint64 lastMessageId,
            bytes32 lastMessageRunningHash
        ) = ClprHieroStateProof.extractDecodedQueueData(sp, blockRoot);
        // The payloads are contiguous and end at lastMessageId, so the first is
        // lastMessageId - payloads.length + 1, which must lie past the sender's proven
        // ackedMessageId: this ledger has already acknowledged every message at or below it.
        if (payloads.length > 0 && uint256(channel.ackedMessageId) + payloads.length > lastMessageId) {
            revert ClprTypes.ClprBundleStartsAtOrBeforeAcked();
        }

        if (channelContext.length < 32) revert ClprHieroChannelMismatch();
        bytes32 ctxChannelId;
        assembly ("memory-safe") {
            ctxChannelId := calldataload(channelContext.offset)
        }
        if (channel.channelId != ctxChannelId) revert ClprHieroChannelMismatch();

        metadata = ClprTypes.QueueMetadata({
            nextMessageId: channel.nextMessageId,
            sentRunningHash: channel.sentRunningHash,
            receivedMessageId: channel.receivedMessageId,
            receivedRunningHash: channel.receivedRunningHash,
            state: channel.status,
            // Zero when the proven Channel carries no manifest version.
            endpointManifestVersion: channel.endpointManifestVersion,
            lastMessageId: lastMessageId,
            lastMessageRunningHash: lastMessageRunningHash
        });
        messagePayloads = payloads;

        // Only here is the full context needed, to bind the manifest to the peer's service_address.
        if (manifestWire.length > 0) {
            ClprTypes.ChannelContext memory ctx = ClprTypes.decodeChannelContext(channelContext);
            newEndpointManifest = _decodeAndBindManifest(manifestWire, ctx.remoteServiceAddress);
        } else {
            newEndpointManifest.endpoints = new ClprTypes.Endpoint[](0);
        }
    }

    /// @inheritdoc IClprVerifier
    /// @dev `configProofBytes` is a `ClprHieroProofCodec` envelope, without a provenance chain, whose state proof
    ///      carries exactly one `ClprLedgerConfiguration` leaf and at most one `ClprEndpointManifest` leaf. The
    ///      hinTS key in its block signature must pass `HintsVerifier.validateKey`, and the signature is fully
    ///      verified. `initialTrustAnchor` is keccak256(hintsVk), a zero meta word and keccak256(aggPk ‖ aggWeight)
    ///      of that signature; `initialTrustAnchorId` prefixes keccak256(hintsVk) with the HieroProof V1 profile byte.
    ///      A manifest comes from the config proof or from `endpointManifestProofBytes`, which must then be
    ///      signed under the same key; supplying both reverts with `ClprHieroManifestProvidedTwice`.
    function verifyConfig(bytes calldata configProofBytes, bytes32 channelId, bytes calldata endpointManifestProofBytes)
        external
        view
        returns (
            bytes memory channelContext,
            string memory chainId,
            bytes memory serviceAddress,
            uint96 peerConfigNanos,
            ClprTypes.Throttles memory throttles,
            bytes memory initialTrustAnchor,
            bytes memory initialTrustAnchorId,
            ClprTypes.ClprEndpointManifest memory endpointManifest
        )
    {
        (ClprHieroProofIndex.StateProofIndex memory sp, bytes32 blockRoot, bytes32 keyHash, bytes32 aggCommitment) =
            _selfSignedStateProof(_stateProofWithoutChain(configProofBytes));
        (bytes memory configWire, bytes memory manifestWire) =
            ClprHieroStateProof.extractConfigAndManifest(sp, blockRoot);
        ClprTypes.LedgerConfiguration memory cfg = ClprProtobuf.decodeLedgerConfiguration(configWire);

        chainId = cfg.chainId;
        serviceAddress = cfg.serviceAddress;
        peerConfigNanos = cfg.nanosSinceEpoch;
        throttles = cfg.throttles;
        channelContext = ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({channelId: channelId, remoteServiceAddress: cfg.serviceAddress})
        );

        initialTrustAnchor = abi.encodePacked(keyHash, uint256(0), aggCommitment);
        initialTrustAnchorId = abi.encodePacked(HIERO_PROOF_V1_ANCHOR_TYPE, keyHash);

        if (manifestWire.length > 0) {
            if (endpointManifestProofBytes.length > 0) revert ClprHieroManifestProvidedTwice();
            endpointManifest = _decodeAndBindManifest(manifestWire, cfg.serviceAddress);
        } else {
            endpointManifest = _verifyManifestStateProof(endpointManifestProofBytes, cfg.serviceAddress, keyHash);
        }
    }

    /// @dev Index the `StateProof`, derive the block root from its first state-item-leaf path, and check the hinTS
    ///      aggregate signature over that root under the key hashing to `trustedVkHash`.
    function _verifiedStateProof(bytes calldata payload, bytes32 trustedVkHash)
        internal
        view
        returns (ClprHieroProofIndex.StateProofIndex memory sp, bytes32 blockRoot)
    {
        sp = _indexStateProof(payload);
        blockRoot = _blockRoot(sp);
        _verifyBlockSignature(ClprHieroStateProof.copySignature(sp), blockRoot, trustedVkHash);
    }

    /// @dev Like `_verifiedStateProof`, but returns the block signature's hintVk and hintSig unverified, after
    ///      checking only that hintVk hashes to `trustedVkHash`.
    function _signedStateProof(bytes calldata payload, bytes32 trustedVkHash)
        internal
        view
        returns (
            ClprHieroProofIndex.StateProofIndex memory sp,
            bytes32 blockRoot,
            bytes memory hintVk,
            bytes memory hintSig
        )
    {
        sp = _indexStateProof(payload);
        blockRoot = _blockRoot(sp);
        (hintVk, hintSig) = _splitTrustedVk(ClprHieroStateProof.copySignature(sp), trustedVkHash);
    }

    /// @dev Like `_verifiedStateProof`, but the signing key is whatever valid key the block signature carries;
    ///      also returns keccak256 of that key and keccak256(aggPk ‖ aggWeight) of the verified signature.
    function _selfSignedStateProof(bytes calldata payload)
        internal
        view
        returns (
            ClprHieroProofIndex.StateProofIndex memory sp,
            bytes32 blockRoot,
            bytes32 keyHash,
            bytes32 aggCommitment
        )
    {
        sp = _indexStateProof(payload);
        blockRoot = _blockRoot(sp);
        (bytes memory hintVk, bytes memory hintSig) = _splitBlockSignature(ClprHieroStateProof.copySignature(sp));
        HINTS_VERIFIER.validateKey(hintVk);
        HINTS_VERIFIER.verifyAggregate(hintVk, hintSig, abi.encodePacked(blockRoot));
        keyHash = keccak256(hintVk);
        aggCommitment = hintsAggCommitmentInMemory(hintSig);
    }

    function _indexStateProof(bytes calldata payload)
        internal
        pure
        returns (ClprHieroProofIndex.StateProofIndex memory sp)
    {
        sp = ClprHieroStateProof.index(payload);
        if (sp.sigLength == 0) revert ClprHieroBlockProofMissing();
    }

    /// @dev The block root derived from the first state-item-leaf path.
    function _blockRoot(ClprHieroProofIndex.StateProofIndex memory sp) internal view returns (bytes32) {
        uint256 baseIdx = ClprHieroStateProof.firstStateItemPath(sp);
        if (baseIdx == type(uint256).max) revert ClprHieroNoStateItemLeaf();
        return ClprHieroMerkleProof.computeChainedRoot(sp, baseIdx);
    }

    function _verifyBlockSignature(bytes memory blockSignature, bytes32 blockRoot, bytes32 trustedVkHash)
        internal
        view
    {
        (bytes memory hintVk, bytes memory hintSig) = _splitTrustedVk(blockSignature, trustedVkHash);
        HINTS_VERIFIER.verifyAggregate(hintVk, hintSig, abi.encodePacked(blockRoot));
    }

    function _splitTrustedVk(bytes memory blockSignature, bytes32 trustedVkHash)
        internal
        pure
        returns (bytes memory hintVk, bytes memory hintSig)
    {
        (hintVk, hintSig) = _splitBlockSignature(blockSignature);
        if (keccak256(hintVk) != trustedVkHash) revert ClprHieroHintsUntrustedVk();
    }

    /// @dev The trust anchor's key hash and witness checkpoint, after checking its length.
    function _anchorHeader(bytes calldata anchor) internal pure returns (bytes32 keyHash, uint256 checkpoint) {
        uint256 len = anchor.length;
        if (len <= ANCHOR_HEADER_LEN || len > ANCHOR_HEADER_LEN + 32 * MAX_CACHED_AGGREGATES || len % 32 != 0) {
            revert ClprHieroBadTrustAnchor(len);
        }
        keyHash = bytes32(anchor[0:32]);
        checkpoint = uint256(bytes32(anchor[32:ANCHOR_HEADER_LEN])) & CHECKPOINT_MASK;
    }

    /// @dev The anchor's cached commitment equal to `commitment`, or zero if none is.
    function _cachedMatch(bytes calldata anchor, bytes32 commitment) internal pure returns (bytes32) {
        for (uint256 offset = ANCHOR_HEADER_LEN; offset < anchor.length; offset += 32) {
            bytes32 entry = bytes32(anchor[offset:offset + 32]);
            if (entry == commitment) return entry;
        }
        return 0;
    }

    /// @dev `anchor` with `commitment` cached: appended while the cache has room, otherwise written over the entry
    ///      at the cursor, which then moves to the next entry. Evicting only on a miss, the cursor's entry is the
    ///      one cached longest ago.
    function _withCached(bytes calldata anchor, bytes32 commitment) internal pure returns (bytes memory out) {
        if (anchor.length < ANCHOR_HEADER_LEN + 32 * MAX_CACHED_AGGREGATES) return bytes.concat(anchor, commitment);
        uint256 meta = uint256(bytes32(anchor[32:ANCHOR_HEADER_LEN]));
        uint256 slot = (meta >> CURSOR_SHIFT) % MAX_CACHED_AGGREGATES;
        uint256 nextMeta = (meta & CHECKPOINT_MASK) | (((slot + 1) % MAX_CACHED_AGGREGATES) << CURSOR_SHIFT);
        out = anchor;
        assembly ("memory-safe") {
            mstore(add(out, 0x40), nextMeta)
            mstore(add(add(out, 0x60), shl(5, slot)), commitment)
        }
    }

    function _splitBlockSignature(bytes memory blockSignature)
        internal
        pure
        returns (bytes memory hintVk, bytes memory hintSig)
    {
        if (blockSignature.length != BLOCK_SIGNATURE_LEN) {
            revert ClprHieroSignatureLength(blockSignature.length);
        }
        hintVk = new bytes(HINTS_VK_LEN);
        hintSig = new bytes(HINTS_SIG_LEN);
        assembly ("memory-safe") {
            let src := add(blockSignature, 0x20)
            mcopy(add(hintVk, 0x20), src, HINTS_VK_LEN)
            mcopy(add(hintSig, 0x20), add(src, HINTS_VK_LEN), HINTS_SIG_LEN)
        }
    }

    function _stateProofWithoutChain(bytes calldata proofBytes) internal pure returns (bytes calldata stateProof) {
        bytes calldata chain;
        // The witness form always carries a chain, so the chain check rejects it too.
        (stateProof, chain,) = ClprHieroProofCodec.decode(proofBytes);
        if (chain.length > 0) revert ClprHieroUnexpectedProvenanceChain();
    }

    /// @dev Walk a provenance chain from the key hashing to `anchorKeyHash` and return its last key's hash and the
    ///      key itself. Links are parsed, checked for repeats and verified in one pass, so a bad link is rejected
    ///      only after the cryptography of every earlier link has run.
    function _advance(bytes32 anchorKeyHash, bytes calldata chain)
        internal
        view
        returns (bytes32 lastKeyHash, bytes calldata lastKey)
    {
        (bytes calldata head, uint256 linkPos) = ClprHieroProofCodec.chainHead(chain);
        if (head.length != HINTS_VK_LEN || keccak256(head) != anchorKeyHash) revert ClprHieroAnchorMismatch();

        bytes32[] memory keyHashes = new bytes32[](ClprHieroProofCodec.MAX_LINKS + 1);
        keyHashes[0] = anchorKeyHash;
        uint256 linkCount;
        bytes calldata predecessorKey = head;
        while (linkPos < chain.length) {
            if (linkCount == ClprHieroProofCodec.MAX_LINKS) revert ClprHieroProvenanceChainTooLong();
            bytes calldata successorKey;
            bytes calldata linkSignature;
            (successorKey, linkSignature, linkPos) = ClprHieroProofCodec.chainLink(chain, linkPos);
            bytes32 successorKeyHash = keccak256(successorKey);
            for (uint256 earlier; earlier <= linkCount; ++earlier) {
                if (keyHashes[earlier] == successorKeyHash) revert ClprHieroRepeatedProvenanceKey();
            }
            keyHashes[++linkCount] = successorKeyHash;
            // slither-disable-start calls-loop
            HINTS_VERIFIER.validateKey(successorKey);
            HINTS_VERIFIER.verifyAggregate(predecessorKey, linkSignature, successorKey);
            // slither-disable-end calls-loop
            predecessorKey = successorKey;
        }
        if (linkCount == 0) revert ClprHieroEmptyProvenanceChain();
        return (keyHashes[linkCount], predecessorKey);
    }

    /// @dev The authority-only anchor and anchor ID a witness bundle proves.
    function _witnessAnchor(bytes32 anchorKeyHash, uint256 checkpoint, bytes calldata chain, bytes calldata witness)
        internal
        view
        returns (bytes memory newTrustAnchor, bytes memory newTrustAnchorId)
    {
        // Parsed and ordered before `_advance`, so a malformed or stale witness costs no pairing.
        (bytes32 witnessRoot, uint256 witnessTime, bytes calldata witnessSignature) = _witnessRoot(witness);
        if (witnessTime <= checkpoint) revert ClprHieroStaleWitness(checkpoint, witnessTime);
        (bytes32 signerKeyHash, bytes calldata signerKey) = _advance(anchorKeyHash, chain);
        HINTS_VERIFIER.verifyAggregate(signerKey, witnessSignature, abi.encodePacked(witnessRoot));
        newTrustAnchor = abi.encodePacked(signerKeyHash, witnessTime, hintsAggCommitment(witnessSignature));
        newTrustAnchorId = abi.encodePacked(HIERO_PROOF_V1_ANCHOR_TYPE, signerKeyHash);
    }

    /// @dev The root of the block a witness proves was signed, that block's timestamp as
    ///      `ClprHieroProofCodec.witnessTime` orders it, and the witness's signature over the root. The block
    ///      root's left child is the timestamp leaf.
    function _witnessRoot(bytes calldata witness)
        internal
        pure
        returns (bytes32 root, uint256 time, bytes calldata signature)
    {
        bytes calldata timestamp;
        bytes32 sibling;
        (timestamp, sibling, signature) = ClprHieroProofCodec.witnessFields(witness);
        time = ClprHieroProofCodec.witnessTime(timestamp);
        root = ClprHieroMerkleProof.hashInternalNode(ClprHieroMerkleProof.hashLeaf(timestamp), sibling);
    }

    /// @dev Verify a config-time endpoint-manifest proof: a `ClprHieroProofCodec` envelope whose state proof
    ///      carries a `ClprEndpointManifest` state-item leaf, signed under the key hashing to `keyHash`.
    function _verifyManifestStateProof(bytes calldata proofBytes, bytes memory expectedServiceAddress, bytes32 keyHash)
        internal
        view
        returns (ClprTypes.ClprEndpointManifest memory manifest)
    {
        if (proofBytes.length == 0) {
            manifest.serviceAddress = expectedServiceAddress;
            manifest.endpoints = new ClprTypes.Endpoint[](0);
            return manifest;
        }

        (ClprHieroProofIndex.StateProofIndex memory sp, bytes32 blockRoot) =
            _verifiedStateProof(_stateProofWithoutChain(proofBytes), keyHash);

        bytes memory manifestWire = ClprHieroStateProof.extractManifestWire(sp, blockRoot);
        if (manifestWire.length == 0) revert ClprTypes.VerifyFailed("manifest leaf missing");
        return _decodeAndBindManifest(manifestWire, expectedServiceAddress);
    }

    /// @dev Decode a proto `ClprEndpointManifest` from `proofBytes` and bind it: require
    ///      version >= 1 and (when `expectedServiceAddress` is non-empty) require the manifest's
    ///      serviceAddress to match it. An empty endpoint list is permitted. An empty `proofBytes`
    ///      yields the UNINITIALIZED manifest (version 0): the Channel then stores
    ///      endpointManifestVersion = 0 so the first proven manifest (version >= 1, including a
    ///      peer's genuine version-1 manifest) strictly exceeds it and applies via Step 1b.
    function _decodeAndBindManifest(bytes memory proofBytes, bytes memory expectedServiceAddress)
        internal
        pure
        returns (ClprTypes.ClprEndpointManifest memory manifest)
    {
        if (proofBytes.length == 0) {
            manifest.serviceAddress = expectedServiceAddress;
            manifest.endpoints = new ClprTypes.Endpoint[](0);
            return manifest;
        }
        manifest = ClprProtobuf.decodeEndpointManifest(proofBytes);
        if (manifest.version == 0) revert ClprTypes.VerifyFailed("manifest version 0");
        if (
            expectedServiceAddress.length > 0 && keccak256(manifest.serviceAddress) != keccak256(expectedServiceAddress)
        ) {
            revert ClprTypes.VerifyFailed("manifest service_address mismatch");
        }
    }
}
