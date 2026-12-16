// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprEvmBundleVerifier} from "@hiero-ledger/clpr/verifiers/evm/common/ClprEvmBundleVerifier.sol";
import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBeaconSsz} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSsz.sol";
import {ClprBeaconBls} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconBls.sol";
import {ClprCommitteeMerkle} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprCommitteeMerkle.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";

/// @title EthMainnetVerifier
/// @notice Verifies CLPR bundle proofs from Ethereum mainnet through the consensus-layer light-client
///         protocol: sync-committee BLS signatures over an attested header whose state names a
///         finalized block, and Merkle-Patricia proofs of the CLPR service's storage at that block.
/// @dev The trust anchor is a window of two sync committees: `current`, trusted for `period`, and
///      `next`, trusted for `period + 1`.
///      - Each rotation is attested in `period + 1` and signed by `next`, proves its finalized header is
///        in that same period, and opens `next_sync_committee` from the attested state: the window shifts to
///        `[next, nextSyncCommittee]` and `period` advances by one.
///      - The delivery is signed by the window member for its signature period. Its execution state
///        root is reached only through the finalized header: attested `state_root` → finality branch →
///        finalized header → `body_root` → bid `parent_block_hash` = keccak256(execution header) →
///        execution `stateRoot` → account and storage proofs.
///      A bundle with rotations returns the shifted window and its `period` as the anchor id. A bundle
///      with rotations and no delivery returns only that: zero queue metadata, no payloads and no manifest.
contract EthMainnetVerifier is ClprEvmBundleVerifier {
    /// @notice Upper bound on rotations per bundle, so a catch-up bundle has bounded gas.
    uint256 public constant MAX_ROTATIONS = 30;

    // ── Errors ───────────────────────────────────────────────────────────────
    /// @dev `verifyConfig` was given an empty config payload.
    error InvalidPayloadShape();
    /// @dev The config payload's two committees are the same committee.
    error ConfigWindowNotDistinct();
    /// @dev The config's current sync committee does not fold to its `anchorHeader`'s `state_root`.
    error CurrentCommitteeBranchInvalid();
    /// @dev A rotation's next sync committee does not fold to its attested header's `state_root`, or the
    ///      config's to its `updateHeader`'s.
    error NextCommitteeBranchInvalid();
    /// @dev A rotation is not attested in `period + 1`, the only period the window's `next` committee signs.
    error RotationPeriodMismatch(uint64 attestedPeriod, uint64 expectedPeriod);
    /// @dev A delivery's (or config manifest proof's) signature period is outside the window
    ///      `[period, period + 1]`.
    error SignaturePeriodOutOfWindow(uint64 signaturePeriod, uint64 windowPeriod);
    /// @dev `signatureSlot` is not after the attested slot, or its period is more than one past the
    ///      attested slot's period.
    error InvalidSignatureSlot(uint64 signatureSlot, uint64 attestedSlot);
    /// @dev A finalized header's slot is after its attested header's slot.
    error FinalizedSlotAfterAttested(uint64 finalizedSlot, uint64 attestedSlot);
    /// @dev A rotation's finalized header is not in its attested header's period.
    error RotationNotFinalized(uint64 finalizedPeriod, uint64 attestedPeriod);
    /// @dev A finalized header does not fold to its attested `state_root` at `finalized_checkpoint.root`.
    error FinalityBranchInvalid();
    /// @dev The keccak256 of a delivery's (or config manifest proof's) execution header does not fold
    ///      to its finalized `body_root` as the bid's `parent_block_hash`.
    error ExecutionBranchInvalid();
    /// @dev Participation is below the 2/3 supermajority required to trust the attested header.
    error InsufficientParticipation(uint256 participants, uint256 committeeSize);
    /// @dev `nonSignerProofs` does not carry exactly one entry per clear participation bit.
    error NonSignerProofCountMismatch(uint256 expected, uint256 got);
    /// @dev A non-signer entry is not a canonical RLP string of `128 + 32 · depth` bytes (419 bytes
    ///      with prefix `0xb901a0` on mainnet), or fails Merkle authentication against the committee root.
    ///      MANDATORY security check: without it a relay could pass a forged point as a
    ///      "non-signer" and steer the complement aggregation to any key it controls.
    error NonSignerProofInvalid(uint256 index);

    /// @inheritdoc IClprVerifier
    function verifyBundle(bytes calldata proofBytes, bytes calldata trustAnchor, bytes calldata channelContext)
        external
        view
        override
        returns (
            ClprTypes.QueueMetadata memory metadata,
            bytes[] memory messagePayloads,
            bytes memory newTrustAnchor,
            bytes memory newTrustAnchorId,
            ClprTypes.ClprEndpointManifest memory newEndpointManifest
        )
    {
        EthMainnetCodec.TrustAnchor memory anchor = EthMainnetCodec.decodeTrustAnchor(trustAnchor);
        (Memory.Slice[] memory rotations, EthMainnetCodec.MessageDelivery memory delivery, bool hasDelivery) =
            EthMainnetCodec.decodeBundlePayload(proofBytes, MAX_ROTATIONS);

        for (uint256 i = 0; i < rotations.length; i++) {
            _applyRotation(anchor, EthMainnetCodec.decodeRotation(rotations[i]));
        }

        if (hasDelivery) {
            bytes32 executionStateRoot = _verifyFinalizedExecution(
                anchor,
                delivery.signedFinality,
                delivery.signatureSlot,
                delivery.executionHeader,
                delivery.executionBlockHashBranch
            );
            (metadata, messagePayloads, newEndpointManifest) =
                _verifyChannelState(delivery, executionStateRoot, anchor, channelContext);
        }

        if (rotations.length > 0) {
            newTrustAnchor = EthMainnetCodec.encodeTrustAnchor(anchor);
            newTrustAnchorId = EthMainnetCodec.periodId(anchor.period);
        }
    }

    /// @inheritdoc IClprVerifier
    /// @dev configProofBytes is RLP see - EthMainnetCodec. Each header is `[slot, proposerIndex, parentRoot, stateRoot,
    ///      bodyRoot]`, each committee `[pubkeysRoot, 128-byte uncompressed aggregate]`, each branch 11
    ///      siblings; `syncAggregate` and `nonSignerProofs` are shaped as in a bundle's signed finality.
    ///      Three checks bind the window:
    ///        1. `current` is in `anchorHeader.stateRoot` (gindex 2945, `current_sync_committee`);
    ///        2. `next` is in `updateHeader.stateRoot` (gindex 2946, `next_sync_committee`);
    ///        3. `current` signed `updateHeader` with at least 2/3 participation.
    function verifyConfig(bytes calldata configProofBytes, bytes32 channelId, bytes calldata endpointManifestProofBytes)
        external
        view
        virtual
        override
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
        if (configProofBytes.length == 0) revert InvalidPayloadShape();

        EthMainnetCodec.ConfigPayload memory cfg = EthMainnetCodec.decodeConfig(configProofBytes);
        if (!_committeeInState(
                cfg.current, cfg.currentBranch, cfg.anchorHeader.stateRoot, ClprBeaconSpec.CURRENT_SYNC_COMMITTEE_GINDEX
            )) {
            revert CurrentCommitteeBranchInvalid();
        }
        if (!_committeeInState(
                cfg.next, cfg.nextBranch, cfg.updateHeader.stateRoot, ClprBeaconSpec.NEXT_SYNC_COMMITTEE_GINDEX
            )) {
            revert NextCommitteeBranchInvalid();
        }
        EthMainnetCodec.TrustAnchor memory anchor = EthMainnetCodec.TrustAnchor({
            gvr: cfg.gvr,
            forkVersion: cfg.forkVersion,
            channelId: channelId,
            codeHash: cfg.codeHash,
            period: _period(cfg.anchorHeader.slot),
            current: cfg.current,
            next: cfg.next
        });
        // One committee in both slots would let a signature from `period + 1` verify against a
        // committee that never signed then. This is also what rejects an `updateHeader` from the
        // period before `anchorHeader`'s: `current` can sign it (in its own period's first slot),
        // but that state's `next_sync_committee` is `current` itself.
        if (anchor.current.root == anchor.next.root) revert ConfigWindowNotDistinct();
        _verifyBls(
            cfg.current.root,
            cfg.current.aggregatePubkey,
            cfg.nonSignerProofs,
            cfg.syncAggregate.signature,
            cfg.syncAggregate.bits,
            ClprBeaconSsz.beaconBlockHeaderRoot(cfg.updateHeader),
            cfg.forkVersion,
            cfg.gvr
        );

        ClprTypes.LedgerConfiguration memory lc = ClprProtobuf.decodeControlMessage(cfg.ledgerConfiguration).config;
        initialTrustAnchor = EthMainnetCodec.encodeTrustAnchor(anchor);
        serviceAddress = lc.serviceAddress;
        channelContext = ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({channelId: channelId, remoteServiceAddress: serviceAddress})
        );
        return (
            channelContext,
            lc.chainId,
            serviceAddress,
            lc.nanosSinceEpoch,
            lc.throttles,
            initialTrustAnchor,
            EthMainnetCodec.periodId(anchor.period),
            _verifyConfigEndpointManifest(endpointManifestProofBytes, anchor, serviceAddress)
        );
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Internal: beacon preset
    // ─────────────────────────────────────────────────────────────────────────
    // Mainnet values; virtual so a test-only subclass can substitute the consensus-specs minimal preset.

    /// @dev Depth of the sync committee's `pubkeys` tree; the committee size, bitvector length and
    ///      non-signer entry length all derive from it (`ClprCommitteeMerkle`).
    function _syncCommitteeDepth() internal view virtual returns (uint256) {
        return ClprCommitteeMerkle.DEPTH;
    }

    function _slotsPerEpoch() internal view virtual returns (uint64) {
        return ClprBeaconSpec.SLOTS_PER_EPOCH;
    }

    function _epochsPerSyncCommitteePeriod() internal view virtual returns (uint64) {
        return ClprBeaconSpec.EPOCHS_PER_SYNC_COMMITTEE_PERIOD;
    }

    function _period(uint64 slot) internal view returns (uint64) {
        return slot / (_slotsPerEpoch() * _epochsPerSyncCommitteePeriod());
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Internal: rotation and delivery
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev Verify one rotation signed by the window's `next` committee and shift the window in place:
    ///      `[current, next] ← [next, nextSyncCommittee]`, `period ← period + 1`.
    function _applyRotation(EthMainnetCodec.TrustAnchor memory window, EthMainnetCodec.CommitteeRotation memory rot)
        internal
        view
    {
        EthMainnetCodec.SignedFinality memory signed = rot.signedFinality;
        ClprBeaconSpec.BeaconBlockHeader memory attested = signed.attestedHeader;
        uint64 attestedPeriod = _period(attested.slot);
        // A state in `period` would only re-prove the stored `next`; a new committee comes from `period + 1`.
        if (attestedPeriod != window.period + 1) revert RotationPeriodMismatch(attestedPeriod, window.period + 1);
        // The next committee is installed only once that boundary is final
        uint64 finalizedPeriod = _period(signed.finalizedHeader.slot);
        if (finalizedPeriod != attestedPeriod) revert RotationNotFinalized(finalizedPeriod, attestedPeriod);
        // `next` is trusted only for the attested period, so an aggregate signed in the following
        // period fails the pairing.
        _verifySignedFinality(window.next, signed, window.forkVersion, window.gvr);

        // The aggregate is stored and reused for the whole period, so it is curve-checked here: an
        // off-curve point sharing the real key's compressed encoding would otherwise brick the window.
        // Non-signer keys are validated by the G1MSM precompile when a signature uses them.
        ClprBeaconBls.requireOnCurveG1(new bytes[](0), rot.nextCommitteeAggregate);
        bytes32 sszRoot = ClprBeaconSsz.syncCommitteeRoot(rot.nextCommitteePubkeysRoot, rot.nextCommitteeAggregate);
        if (!ClprBeaconSsz.verifyProof(
                sszRoot, rot.nextCommitteeBranch, attested.stateRoot, ClprBeaconSpec.NEXT_SYNC_COMMITTEE_GINDEX
            )) {
            revert NextCommitteeBranchInvalid();
        }
        window.current = window.next;
        window.next = EthMainnetCodec.Committee({
            aggregatePubkey: rot.nextCommitteeAggregate, root: rot.nextCommitteePubkeysRoot
        });
        window.period = attestedPeriod;
    }

    /// @dev Verify a delivery's (or config manifest proof's) signature and finality, and that
    ///      `executionHeader` is the execution block the finalized beacon block builds on. Returns that
    ///      block's `stateRoot`.
    function _verifyFinalizedExecution(
        EthMainnetCodec.TrustAnchor memory window,
        EthMainnetCodec.SignedFinality memory signed,
        uint64 signatureSlot,
        bytes memory executionHeader,
        bytes32[] memory executionBlockHashBranch
    ) internal view returns (bytes32 executionStateRoot) {
        uint64 signaturePeriod = _signaturePeriod(signatureSlot, signed.attestedHeader.slot);
        EthMainnetCodec.Committee memory signer;
        if (signaturePeriod == window.period) {
            signer = window.current;
        } else if (signaturePeriod == window.period + 1) {
            signer = window.next;
        } else {
            revert SignaturePeriodOutOfWindow(signaturePeriod, window.period);
        }
        _verifySignedFinality(signer, signed, window.forkVersion, window.gvr);
        if (!ClprBeaconSsz.verifyProof(
                keccak256(executionHeader),
                executionBlockHashBranch,
                signed.finalizedHeader.bodyRoot,
                ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX
            )) {
            revert ExecutionBranchInvalid();
        }
        executionStateRoot = EthMainnetCodec.executionHeaderStateRoot(executionHeader);
    }

    /// @dev Account and storage proofs against the finalized execution state, the messages, and the
    ///      optional endpoint manifest.
    function _verifyChannelState(
        EthMainnetCodec.MessageDelivery memory d,
        bytes32 executionStateRoot,
        EthMainnetCodec.TrustAnchor memory anchor,
        bytes calldata channelContext
    )
        internal
        pure
        returns (
            ClprTypes.QueueMetadata memory metadata,
            bytes[] memory messagePayloads,
            ClprTypes.ClprEndpointManifest memory manifest
        )
    {
        ClprTypes.ChannelContext memory ctx = ClprTypes.decodeChannelContext(channelContext);
        bytes32 storageRoot = _verifyServiceStorageRoot(
            d.accountProof, executionStateRoot, _toAddress(ctx.remoteServiceAddress), anchor.codeHash
        );
        messagePayloads = _decodeBundleContent(d.bundleContent);
        // The proven values are tied to this channel's Channel struct, never taken positionally.
        metadata = _verifyChannelStorage(d.storageProofs, storageRoot, anchor.channelId, messagePayloads.length);
        manifest = d.manifestPreimage.length == 0
            ? _absentEndpointManifest()
            : _verifyEndpointManifest(d.manifestStorageProof, storageRoot, d.manifestPreimage, ctx.remoteServiceAddress);
    }

    /// @dev The period whose committee signed a header attested at `attestedSlot`, as in the light-client
    ///      `update_signature_period`; it is the next period when the header is signed across a period
    ///      boundary. `signatureSlot` is not signed, so a relay can pick a wrong one, but that only
    ///      selects the other window member, which is trusted for its own period. Requiring it after
    ///      the attested slot keeps a header from being moved to an earlier period's committee.
    function _signaturePeriod(uint64 signatureSlot, uint64 attestedSlot) internal view returns (uint64) {
        uint64 signaturePeriod = _period(signatureSlot);
        if (signatureSlot <= attestedSlot || signaturePeriod > _period(attestedSlot) + 1) {
            revert InvalidSignatureSlot(signatureSlot, attestedSlot);
        }
        return signaturePeriod;
    }

    /// @dev `committee` signed `attested`, and `attested`'s state names `finalized` as
    ///      `finalized_checkpoint.root`. The caller picks `committee` from the signature period, so an
    ///      aggregate signed in another period fails the pairing.
    function _verifySignedFinality(
        EthMainnetCodec.Committee memory committee,
        EthMainnetCodec.SignedFinality memory signed,
        bytes4 forkVersion,
        bytes32 genesisValidatorsRoot
    ) private view {
        ClprBeaconSpec.BeaconBlockHeader memory attested = signed.attestedHeader;
        ClprBeaconSpec.BeaconBlockHeader memory finalized = signed.finalizedHeader;
        if (finalized.slot > attested.slot) {
            revert FinalizedSlotAfterAttested(finalized.slot, attested.slot);
        }
        if (!ClprBeaconSsz.verifyProof(
                ClprBeaconSsz.beaconBlockHeaderRoot(finalized),
                signed.finalityBranch,
                attested.stateRoot,
                ClprBeaconSpec.FINALIZED_ROOT_GINDEX
            )) {
            revert FinalityBranchInvalid();
        }
        _verifyBls(
            committee.root,
            committee.aggregatePubkey,
            signed.nonSignerProofs,
            signed.syncAggregate.signature,
            signed.syncAggregate.bits,
            ClprBeaconSsz.beaconBlockHeaderRoot(attested),
            forkVersion,
            genesisValidatorsRoot
        );
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Internal: configuration
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev Whether `committee` is the `SyncCommittee` at `gindex` under `stateRoot`. Reverts if the aggregate
    ///      is off G1, checked first because `syncCommitteeRoot` hashes its compressed form, which binds
    ///      the uncompressed point only if it is on the curve.
    function _committeeInState(
        EthMainnetCodec.Committee memory committee,
        bytes32[] memory branch,
        bytes32 stateRoot,
        uint256 gindex
    ) private view returns (bool) {
        ClprBeaconBls.requireOnCurveG1(new bytes[](0), committee.aggregatePubkey);
        return ClprBeaconSsz.verifyProof(
            ClprBeaconSsz.syncCommitteeRoot(committee.root, committee.aggregatePubkey), branch, stateRoot, gindex
        );
    }

    /// @dev An empty proof returns the UNINITIALIZED (version 0) manifest for bring-up; the first
    ///      manifest-carrying bundle then populates the Channel.
    function _verifyConfigEndpointManifest(
        bytes calldata proofBytes,
        EthMainnetCodec.TrustAnchor memory anchor,
        bytes memory serviceAddress
    ) private view returns (ClprTypes.ClprEndpointManifest memory) {
        if (proofBytes.length == 0) return _uninitializedEndpointManifest(serviceAddress);

        EthMainnetCodec.ConfigManifestProof memory p = EthMainnetCodec.decodeConfigManifestProof(proofBytes);
        bytes32 executionStateRoot = _verifyFinalizedExecution(
            anchor, p.signedFinality, p.signatureSlot, p.executionHeader, p.executionBlockHashBranch
        );
        bytes32 storageRoot =
            _verifyServiceStorageRoot(p.accountProof, executionStateRoot, _toAddress(serviceAddress), anchor.codeHash);
        return _verifyEndpointManifest(p.manifestStorageProof, storageRoot, p.manifestPreimage, serviceAddress);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Internal: supermajority + BLS aggregate signature
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev Sync-committee BLS verification against an explicit (committeeRoot, aggregatePubkey).
    ///      Enforces 2/3 supermajority on the bitvector, then complement-aggregates the authenticated
    ///      non-signers. All points are EIP-2537 uncompressed.
    function _verifyBls(
        bytes32 committeeRoot,
        bytes memory aggregatePubkey,
        Memory.Slice nonSignerItem,
        bytes memory signature,
        bytes memory bits,
        bytes32 beaconBlockRoot,
        bytes4 forkVersion,
        bytes32 genesisValidatorsRoot
    ) internal view {
        // 2/3 supermajority on the participant count, decided by the bitvector before touching any
        // key material (the bits are covered by the signature check that follows: flipping a bit
        // changes the participant set and the pairing fails).
        uint256 committeeDepth = _syncCommitteeDepth();
        uint256 committeeSize = ClprCommitteeMerkle.committeeSize(committeeDepth);
        if (bits.length != ClprCommitteeMerkle.bitsLength(committeeDepth)) {
            revert EthMainnetCodec.InvalidSyncAggregate();
        }
        uint256 participantCount = _popcountBits(bits);
        uint256 nonSignerCount = committeeSize - participantCount;
        if (3 * participantCount < 2 * committeeSize) {
            revert InsufficientParticipation(participantCount, committeeSize);
        }

        bytes[] memory nonParticipants =
            _collectNonSigners(nonSignerItem, bits, nonSignerCount, committeeRoot, committeeDepth);

        bytes32 domain = ClprBeaconSsz.computeSyncCommitteeDomain(forkVersion, genesisValidatorsRoot);
        bytes32 signingRoot = ClprBeaconSsz.computeSigningRoot(beaconBlockRoot, domain);
        // Participant aggregate = committee aggregate − Σ(non-participants); at the 2/3 supermajority that
        // subtracts ≤ 1/3 of the committee instead of aggregating the ≥ 2/3 that signed.
        ClprBeaconBls.aggregateVerifyComplement(aggregatePubkey, nonParticipants, signature, signingRoot);
    }

    /// @dev Collect the NON-signers' uncompressed keys from `nonSignerProofs`. The i-th entry is bound
    ///      to the i-th CLEAR bit of the `Bitvector[2 ** committeeDepth]` (bit `i` is bit `i % 8` of
    ///      byte `i / 8`, LSB-first): its Merkle fold runs along that committee index, so only the key
    ///      the beacon committed at that exact position can reproduce `committeeRoot`. This
    ///      authentication is load-bearing — see {NonSignerProofInvalid}.
    function _collectNonSigners(
        Memory.Slice nonSignerItem,
        bytes memory bits,
        uint256 nonSignerCount,
        bytes32 committeeRoot,
        uint256 committeeDepth
    ) private view returns (bytes[] memory nonParticipants) {
        Memory.Slice[] memory entries = RLP.readList(nonSignerItem);
        if (entries.length != nonSignerCount) revert NonSignerProofCountMismatch(nonSignerCount, entries.length);

        nonParticipants = new bytes[](nonSignerCount);
        if (nonSignerCount == 0) return nonParticipants;
        // The caller derives `nonSignerCount` from the popcount of these same `bits`, so the clear bits
        // number exactly `entries.length` and `j` never runs past `entries`.
        uint256 j;
        for (uint256 byteIdx = 0; byteIdx < bits.length; byteIdx++) {
            uint256 b = uint8(bits[byteIdx]);
            if (b == 0xFF) continue; // all eight participants signed
            for (uint256 bit = 0; bit < 8; bit++) {
                if ((b >> bit) & 1 == 0) {
                    uint256 index = (byteIdx << 3) | bit;
                    (bool framed, Memory.Slice entry) = EthMainnetCodec.nonSignerEntry(entries[j], committeeDepth);
                    if (!framed) revert NonSignerProofInvalid(index);
                    (bool ok, bytes memory key) =
                        ClprCommitteeMerkle.verifyAndExtractKey(entry, index, committeeRoot, committeeDepth);
                    if (!ok) revert NonSignerProofInvalid(index);
                    nonParticipants[j++] = key;
                }
            }
        }
    }

    /// @dev Number of set bits in `bits`. A partial last word is masked to the bytes inside `bits`.
    function _popcountBits(bytes memory bits) private pure returns (uint256 count) {
        uint256 length = bits.length;
        uint256 w;
        unchecked {
            uint256 offset;
            for (; offset + 32 <= length; offset += 32) {
                assembly ("memory-safe") {
                    w := mload(add(add(bits, 32), offset))
                }
                count += _popcount(w);
            }
            if (offset < length) {
                assembly ("memory-safe") {
                    w := mload(add(add(bits, 32), offset))
                }
                count += _popcount(w & ~(type(uint256).max >> (8 * (length - offset))));
            }
        }
    }

    /// @dev Number of set bits in a 256-bit word (SWAR fold).
    function _popcount(uint256 x) private pure returns (uint256) {
        unchecked {
            x -= (x >> 1) & 0x5555555555555555555555555555555555555555555555555555555555555555;
            x = (x & 0x3333333333333333333333333333333333333333333333333333333333333333)
                + ((x >> 2) & 0x3333333333333333333333333333333333333333333333333333333333333333);
            x = (x + (x >> 4)) & 0x0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F0F;
            // Fold bytes into 16-bit lanes (each ≤ 16) so the lane-sum below (≤ 256) cannot carry.
            x = (x + (x >> 8)) & 0x00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF;
            return (x * 0x0001000100010001000100010001000100010001000100010001000100010001) >> 240;
        }
    }
}
