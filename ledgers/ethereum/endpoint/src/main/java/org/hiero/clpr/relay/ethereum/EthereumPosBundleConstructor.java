// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum;

import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpBigInt;
import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpBytes;
import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpList;
import static org.hiero.clpr.relay.evm.common.ByteUtils.leftPad32;
import static org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient.toBlockTag;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_ENDPOINT_MANIFEST_VERSION;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_RECEIVED_MSG_ID;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_RECEIVED_RUNNING_HASH;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_SENT_RUNNING_HASH;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_STATUS_AND_NEXT_MSG_ID;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.ENDPOINT_MANIFEST_COMMITMENT_SLOT;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.calculateChannelFieldStorageSlot;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.calculateMsgRunningHashStorageSlot;

import com.hedera.cryptography.hints.HintsLibraryBridge;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import com.swirlds.logging.api.Logger;
import com.swirlds.logging.api.Loggers;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.hiero.clpr.BundleRequest;
import org.hiero.clpr.ClprBundleContent;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprEndpointManifest;
import org.hiero.clpr.relay.core.BundleBuildSupport;
import org.hiero.clpr.relay.core.BundleConstructor;
import org.hiero.clpr.relay.core.BundleLog;
import org.hiero.clpr.relay.core.BundleWithConstructionMetadata;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.core.ManifestProofPolicy;
import org.hiero.clpr.relay.ethereum.beacon.BeaconApiClient;
import org.hiero.clpr.relay.ethereum.beacon.BeaconBlockHeader;
import org.hiero.clpr.relay.ethereum.beacon.LightClientBootstrap;
import org.hiero.clpr.relay.ethereum.beacon.LightClientHeader;
import org.hiero.clpr.relay.ethereum.beacon.LightClientUpdate;
import org.hiero.clpr.relay.ethereum.beacon.SyncAggregate;
import org.hiero.clpr.relay.ethereum.beacon.SyncCommittee;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.BlockHeaderRlpCodec;
import org.hiero.clpr.relay.evm.common.EvmUtils;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.EvmStorageMerkleProof;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.jspecify.annotations.Nullable;

/**
 * A {@link BundleConstructor} that builds bundles verifiable by the Hiero-native Ethereum-PoS
 * sync-committee verifier ({@code EthereumSyncCommitteeProofVerifier} in {@code clpr-hiero}).
 *
 * <p>The produced {@code proofBytes} is a two-item top-level RLP list {@code [ [rotation...], delivery ]}:
 * an ordered (possibly empty) list of sync-committee rotations, then one message delivery.
 *
 * <pre>
 *   rotation (7 items, {@link CommitteeRotation}):
 *     [0] attestedHeader       [slot, proposerIndex, parentRoot, stateRoot, bodyRoot]
 *     [1] syncAggregate        [bits(64), signature(96)]
 *     [2] nonSignerProofs      one entry per non-signer: uncompressedPubkey(128) ‖ depth-log2(N) branch
 *     [3] finalizedHeader      bare 5-field beacon header (verifier uses only its root + slot)
 *     [4] finalityBranch       folds the finalized header root to the attested state_root
 *     [5] nextCommittee        [pubkeysRoot(32), aggregatePubkey(128, EIP-2537)]
 *     [6] nextCommitteeBranch  folds the next committee to the attested state_root
 *
 *   delivery (always 11 items, {@link MessageDelivery}):
 *     [0] attestedHeader       [slot, proposerIndex, parentRoot, stateRoot, bodyRoot]
 *     [1] signatureSlot        the slot the aggregate was signed in — selects committee + BLS domain by its period
 *     [2] syncAggregate        [bits(64), signature(96)]
 *     [3] nonSignerProofs      as above
 *     [4] finalizedExecution   [beacon(5), executionBranch(depth 11, gindex 2856), blockHeaderRlp] —
 *                              Gloas/EIP-7732: leaf = keccak256(blockHeaderRlp); state_root read from the header
 *     [5] finalityBranch       folds the finalized header root to the attested state_root
 *     [6] accountProof         EIP-1186 account proof for the ClprService contract
 *     [7] storageProof         five [key, proofNodes] entries, six when the bundle carries outbound
 *                              messages (the sixth proves the last included message's running hash)
 *     [8] bundleContent        protobuf {@link ClprBundleContent}
 *     [9] manifestProof        entry-wrapped [slotKey, [proofNodes]], or empty list (0xc0) when absent
 *     [10] manifestPreimage    protobuf {@link ClprEndpointManifest}, or empty bytes (0x80) when absent
 * </pre>
 *
 * <p><b>Endpoint-manifest proof:</b> delivery items 9/10 carry the Step-3 proof only when
 * {@link ManifestProofPolicy} decides the local manifest is due to this channel's peer (spec §4.2 Step 1b),
 * mirroring the QBFT bundle constructors; otherwise they are empty placeholders. The delivery is
 * always exactly 11 fields — the verifier reads both manifest items or neither.
 *
 * <p>Real beacon-chain data is fetched from the consensus layer via {@link BeaconApiClient}: the
 * per-period light-client update supplies the attested header + sync aggregate (the latest
 * finality update is used only to learn the chain's current sync-committee period). Under Gloas the
 * finalized light-client header commits to the execution block hash (depth-11 branch, gindex 2856), so
 * the relay resolves it to the canonical EVM header and reads {@code state_root} from there; EIP-1186
 * account/storage proofs are then read from the execution node at that finalized block via
 * {@link EvmJsonRpcClient#ethGetProof}.
 * Storage-slot derivation is shared with the other EVM constructors via
 * {@link org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout}.
 *
 * <p><b>Sync-committee rotation:</b> the attested header is sourced from the per-period light-client
 * update (<code>/eth/v1/beacon/light_client/updates</code>) for the period the remote verifier's trust
 * anchor is on — decoded from the peer's {@code BundleRequest.currentTrustAnchorId} — so it is always
 * signed by a committee the verifier still trusts. When the local chain has advanced past that period,
 * the same update carries the {@code next_sync_committee} (+ branch); the bundle includes them (items
 * 4/5) to advance the anchor exactly one period. Multi-period catch-up happens one step per exchange:
 * the peer's next request reports the advanced anchor.
 *
 * <p><b>Stateless / two-phase:</b> the constructor keeps no per-channel state. Each {@code createBundle}
 * derives the remote anchor period from the request's trust anchor, sources the committee that signed
 * the attested header from the light-client bootstrap at that header's block root, and gates the
 * endpoint-manifest proof on the request's {@code currentEndpointManifestVersion}. The exact
 * trust-anchor-id encoding is owned by the Hiero verifier — see {@link #remotePeriodFromRequest}.
 */
public final class EthereumPosBundleConstructor implements BundleConstructor {

    private static final Logger log = Loggers.getLogger(EthereumPosBundleConstructor.class);

    /**
     * The verifier requires five fixed channel-metadata storage entries, plus a sixth (the last
     * included message's running hash) when the bundle carries outbound messages; it sorts them by
     * slot key. This constant sizes the fixed-slot list; see {@link #channelProofSlots}.
     */
    private static final int STORAGE_PROOF_ENTRY_COUNT = 5;

    /**
     * The finalized execution anchor as it travels on the wire (Gloas / "Glamsterdam", EIP-7732 ePBS): the
     * beacon header, the depth-11 SSZ branch (gindex 2856) folding the execution block hash to
     * {@code beacon.bodyRoot}, and the canonical EVM block header RLP. EIP-7732 removed the execution payload
     * from the beacon block body, so the beacon no longer commits to {@code state_root} directly: the verifier
     * recomputes the branch leaf as {@code keccak256(blockHeaderRlp)} (the execution block hash — which is why
     * it is not sent separately), folds the branch to {@code beacon.bodyRoot}, then reads {@code state_root}
     * out of the (now-bound) header to anchor the EIP-1186 account/storage proofs.
     */
    private record FinalizedExecution(BeaconBlockHeader beacon, List<Bytes> executionBranch, Bytes blockHeaderRlp) {}

    /**
     * The next sync committee as it travels on the wire: the 32-byte SSZ {@code pubkeysRoot} (the
     * intermediate node committing to all 512 member keys) and the aggregate public key in EIP-2537
     * uncompressed form (128 bytes). The 512 explicit keys are never sent — the verifier recomputes the
     * committee root as {@code sha256(pubkeysRoot ‖ htr(compress(aggregate)))}, folds it to the attested
     * {@code state_root} via {@code nextCommitteeBranch}, curve-checks the aggregate, and stores
     * {@code {pubkeysRoot, aggregate}} as the new trust anchor. Later deliveries prove non-signer
     * membership against {@code pubkeysRoot} directly, so the whole key vector stays off-wire.
     */
    private record NextCommittee(Bytes pubkeysRoot, Bytes aggregatePubkey) {}

    /**
     * One finality-gated sync-committee transition. Applied in order, each advances the peer's trusted
     * committee by exactly one period: the attested header (in some period {@code P}) is signed by the
     * committee the verifier trusts at this step, and its beacon state proves both {@code nextCommittee}
     * (committee {@code P+1}) and a finalized header in the same period {@code P} — the gate the verifier
     * enforces before adopting an attested-anchored committee. Both branches fold to the one attested
     * state root.
     *
     * <p>Unlike a delivery, a rotation carries the <b>bare</b> {@code finalizedHeader} (the 5-field
     * {@code BeaconBlockHeader}, not a {@link FinalizedExecution}): the verifier uses only its root and slot
     * — recomputing the root to check the finality branch, and the slot to enforce the in-period finality
     * gate — and never anchors execution state to a rotation, so no execution proof (block-hash branch or
     * EVM header) is sent.
     */
    private record CommitteeRotation(
            BeaconBlockHeader attestedHeader,
            SyncAggregate syncAggregate,
            List<byte[]> nonSignerProofs,
            BeaconBlockHeader finalizedHeader,
            List<Bytes> finalizedBranch,
            NextCommittee nextCommittee,
            List<Bytes> nextCommitteeBranch) {}

    /**
     * The message/state payload, verified against the committee the peer trusts after applying every
     * {@link CommitteeRotation}. Its attested header (and the committee that signed it) sit in the
     * post-rotation period; the finalized header is the anchor for the EIP-1186 account/storage proofs.
     *
     * <p>{@code signatureSlot} is the slot the sync aggregate was produced in — generally
     * {@code attestedHeader.slot + 1}. The verifier selects the signing committee and the BLS domain's fork
     * version from {@code period(signatureSlot)}, which equals {@code period(attestedHeader.slot)} except right
     * at a sync-committee period boundary (the attested header in the last slot of a period, the signature in
     * the next). A rotation never carries it because a committee update is only valid when the two periods
     * already match; a delivery can diverge because it may be sourced from the bare finality update.
     */
    private record MessageDelivery(
            BeaconBlockHeader attestedHeader,
            long signatureSlot,
            SyncAggregate syncAggregate,
            List<byte[]> nonSignerProofs,
            FinalizedExecution finalized,
            List<Bytes> finalizedBranch,
            List<Bytes> clprServiceAccountProof,
            List<EvmStorageMerkleProof> clprServiceStorageProofs,
            Bytes serializedBundleContent,
            @Nullable EvmStorageMerkleProof manifestStorageProof,
            @Nullable Bytes serializedEndpointManifest) {}

    /**
     * A full Ethereum-PoS bundle: zero or more committee rotations applied in order (empty in steady
     * state), then one message delivery verified against the post-rotation committee. {@code delivery} is
     * {@code null} for a <b>rotation-only</b> catch-up bundle (encoded as the single-element top list
     * {@code [rotations]}); such a bundle advances the peer's trusted committee window and nothing else,
     * and the on-chain verifier accepts it as an authority-only result (no message/ack/manifest change).
     */
    private record EthBundlePayload(
            List<CommitteeRotation> rotations, @Nullable MessageDelivery delivery) {}

    /** The optional Step-3 endpoint-manifest proof; {@link #NONE} when none is due or available. */
    private record ManifestProof(
            @Nullable EvmStorageMerkleProof storageProof,
            @Nullable Bytes preimage) {
        private static final ManifestProof NONE = new ManifestProof(null, null);
    }

    /**
     * Default ceiling on committee rotations packed into a single bundle, bounding its assembled size. Set to
     * the on-chain {@code EthMainnetVerifier.MAX_ROTATIONS} (30) so a peer up to 30 periods behind is caught
     * up — and its message delivered against the current finalized block — in a single bundle, with no
     * historical execution state. A peer further behind is caught up over several rotation-only bundles (see
     * {@link #createBundle}); a value above the verifier's limit would make those bundles revert on-chain.
     */
    public static final int DEFAULT_MAX_ROTATIONS_PER_BUNDLE = 30;

    private final Address clprServiceAddress;
    private final EvmJsonRpcClient rpcClient;
    private final BeaconApiClient beaconClient;
    private final ContractStateReader stateReader;
    private final int maxMessagesPerBundle;
    private final int maxRotationsPerBundle;
    private final long maxBundleSize;

    /** Convenience constructor using {@link #DEFAULT_MAX_ROTATIONS_PER_BUNDLE} as the rotation ceiling. */
    public EthereumPosBundleConstructor(
            final Address clprServiceAddress,
            final int maxMessagesPerBundle,
            final EvmJsonRpcClient rpcClient,
            final BeaconApiClient beaconClient,
            final ContractStateReader stateReader) {
        this(
                clprServiceAddress,
                maxMessagesPerBundle,
                rpcClient,
                beaconClient,
                stateReader,
                DEFAULT_MAX_ROTATIONS_PER_BUNDLE);
    }

    public EthereumPosBundleConstructor(
            final Address clprServiceAddress,
            final int maxMessagesPerBundle,
            final EvmJsonRpcClient rpcClient,
            final BeaconApiClient beaconClient,
            final ContractStateReader stateReader,
            final int maxRotationsPerBundle) {
        this(
                clprServiceAddress,
                maxMessagesPerBundle,
                rpcClient,
                beaconClient,
                stateReader,
                maxRotationsPerBundle,
                DEFAULT_MAX_BUNDLE_SIZE);
    }

    public EthereumPosBundleConstructor(
            final Address clprServiceAddress,
            final int maxMessagesPerBundle,
            final EvmJsonRpcClient rpcClient,
            final BeaconApiClient beaconClient,
            final ContractStateReader stateReader,
            final int maxRotationsPerBundle,
            final long maxBundleSize) {
        this.clprServiceAddress = clprServiceAddress;
        this.rpcClient = rpcClient;
        this.beaconClient = beaconClient;
        this.stateReader = stateReader;
        if (maxMessagesPerBundle < 1) {
            throw new IllegalArgumentException("maxMessagesPerBundle must be at least 1");
        }
        this.maxMessagesPerBundle = maxMessagesPerBundle;
        if (maxRotationsPerBundle < 1) {
            throw new IllegalArgumentException("maxRotationsPerBundle must be at least 1");
        }
        this.maxRotationsPerBundle = maxRotationsPerBundle;
        if (maxBundleSize < 1) {
            throw new IllegalArgumentException("maxBundleSize must be at least 1 byte");
        }
        this.maxBundleSize = maxBundleSize;
    }

    /**
     * Thrown inside one build attempt when the bundle is over {@code maxBundleSize} and carries
     * {@code messageCount > 1} messages that are what to shrink: {@link #createBundle} builds again with fewer.
     */
    private static final class BundleTooLarge extends RuntimeException {
        private final int messageCount;

        BundleTooLarge(final int messageCount) {
            super(null, null, false, false);
            this.messageCount = messageCount;
        }
    }

    /**
     * Builds the bundle. When it is over {@code maxBundleSize} what shrinks depends on what made it large, so a
     * peer that is far behind, or a backlog of large messages, still makes progress instead of being sent nothing
     * every cycle:
     *
     * <ul>
     *   <li>rotations are cut inside the attempt ({@link #fitRotationsOnly}), with no rebuild: they are already
     *       built and independent, and a bundle that carries fewer than the peer needs is a rotation-only one;
     *   <li>messages need their proof and content rebuilt, so that is a new attempt with half the messages. It is
     *       tried first when the messages, not the rotations, make the bundle large, so the delivery is not
     *       pushed back a cycle;
     *   <li>only when one rotation (or one message, with no rotation) is still too large is the bundle dropped, with
     *       a warning once per channel.
     * </ul>
     */
    @Override
    public BundleWithConstructionMetadata createBundle(final Bytes channelId, final BundleRequest request) {
        int messageCap = maxMessagesPerBundle;
        while (true) {
            try {
                return buildBundle(channelId, request, messageCap);
            } catch (final BundleTooLarge e) {
                messageCap = Math.max(1, e.messageCount / 2);
                log.debug(
                        "[ETH-POS] Bundle for channel {} is over maxBundleSize {}; retrying with up to {} messages.",
                        channelId.toHex(),
                        maxBundleSize,
                        messageCap);
            }
        }
    }

    /** The first {@code count} rotations as a rotation-only bundle that fits {@code maxBundleSize}. */
    private record FittedRotations(Bytes bytes, int count) {}

    /**
     * The largest prefix of {@code rotations} (halving from all of them) that fits as a rotation-only bundle,
     * with no rebuild. Empty when even one rotation is too large.
     */
    private Optional<FittedRotations> fitRotationsOnly(final List<CommitteeRotation> rotations) {
        for (int count = rotations.size(); count >= 1; count /= 2) {
            final Bytes bytes =
                    Bytes.wrap(PayloadRlpEncoder.encode(new EthBundlePayload(rotations.subList(0, count), null)));
            if (bytes.length() <= maxBundleSize) {
                return Optional.of(new FittedRotations(bytes, count));
            }
        }
        return Optional.empty();
    }

    /** Channels whose too-large bundle has been warned about, until one of theirs fits again. */
    private final Set<String> oversizeWarned = ConcurrentHashMap.newKeySet();

    private BundleWithConstructionMetadata giveUpOversized(final Bytes channelId, final long smallestSize) {
        if (oversizeWarned.add(channelId.toHex())) {
            log.warn(
                    "[ETH-POS] The smallest bundle for channel {} (one rotation, or one message) is {} bytes, over"
                            + " the configured maxBundleSize of {} bytes; not emitting it (a peer submitting it"
                            + " would risk a gas/size blowup). Raise maxBundleSize. Warned once until a bundle"
                            + " fits.",
                    channelId.toHex(),
                    smallestSize,
                    maxBundleSize);
        }
        return new BundleWithConstructionMetadata(Bytes.EMPTY, 0L);
    }

    private BundleWithConstructionMetadata buildBundle(
            final Bytes channelId, final BundleRequest request, final int messageCap) {
        // Nothing to do if the remote side is closed.
        if (ClprChannelStatus.CLOSED.equals(request.currentStatus())) {
            return new BundleWithConstructionMetadata(Bytes.EMPTY, 0L);
        }

        // The latest finality update tells us the current finalized sync-committee period, which — against
        // the peer's anchor period from its request — decides how many committee periods this bundle
        // advances the peer (rotations) before delivering messages.
        final LightClientUpdate finalityUpdate = beaconClient.getFinalityUpdate();
        if (!finalityUpdate.hasFinality()) {
            logBundleCreationError(
                    channelId, null, "Beacon finality update carried no finalized_header; cannot anchor the bundle.");
            return new BundleWithConstructionMetadata(Bytes.EMPTY, 0L);
        }
        final long slotsPerSyncCommitteePeriod = beaconClient.getSlotsPerSyncCommitteePeriod();
        final long currentFinalizedPeriod =
                finalityUpdate.finalizedHeader().beacon().slot() / slotsPerSyncCommitteePeriod;
        final long remotePeriod = remotePeriodFromRequest(request, currentFinalizedPeriod);

        // The peer's trust anchor already covers the window {remotePeriod (current), remotePeriod + 1 (next)}:
        // a delivery signed in either of those two periods needs NO rotation step. The first committee
        // transition the verifier accepts is therefore attested in remotePeriod + 1 (its window.period + 1),
        // installing the committee for remotePeriod + 2 — so the number of rotation steps to reach the current
        // finalized period is (currentFinalizedPeriod - remotePeriod - 1), capped at maxRotationsPerBundle.
        // Each rotation is a finality-gated committee transition sourced from that period's own light-client
        // update (attested + finalized + signed in it), whose committee and finality branches fold to one
        // attested state root.
        final long periodsBehind = Math.max(0L, currentFinalizedPeriod - remotePeriod - 1);
        final int rotationCount = (int) Math.min((long) maxRotationsPerBundle, periodsBehind);
        // The window.period the peer trusts after applying these rotations (its `next` covers +1 beyond).
        final long windowPeriodAfterRotations = remotePeriod + rotationCount;

        final List<CommitteeRotation> rotations = new ArrayList<>(rotationCount);
        if (rotationCount > 0) {
            // Rotations are attested in remotePeriod + 1 .. remotePeriod + rotationCount (window.period + 1
            // at each step), each signed by the committee the verifier already trusts as its `next`.
            final List<LightClientUpdate> committeeUpdates = beaconClient.getUpdates(remotePeriod + 1, rotationCount);
            if (committeeUpdates.size() < rotationCount) {
                log.error(
                        "[ETH-POS] bundle CONSTRUCT anomaly for channel {}: requested {} committee updates from period "
                                + "{} but the beacon node returned {}; cannot advance the remote trust anchor.",
                        channelId.toHex(),
                        rotationCount,
                        remotePeriod + 1,
                        committeeUpdates.size());
                return new BundleWithConstructionMetadata(Bytes.EMPTY, 0L);
            }
            for (int i = 0; i < rotationCount; i++) {
                final Optional<CommitteeRotation> rotation = buildRotation(
                        channelId, committeeUpdates.get(i), remotePeriod + 1 + i, slotsPerSyncCommitteePeriod);
                if (rotation.isEmpty()) {
                    return new BundleWithConstructionMetadata(Bytes.EMPTY, 0L);
                }
                rotations.add(rotation.get());
            }
        }

        // Capped catch-up: the post-rotation window {windowPeriodAfterRotations, +1} is still behind the
        // current finalized period, so a delivery here would have to anchor at a HISTORICAL finalized block —
        // requiring archive execution state and deadlocking a non-archive node (the pinned block only ages).
        // Instead emit a ROTATION-ONLY bundle: the rotations (sourced from beacon light-client updates, no EL
        // state) advance the peer by `rotationCount` periods and nothing else. Subsequent cycles continue the
        // catch-up until the window reaches the current finalized period, where a normal delivery anchors at
        // the current block. The on-chain verifier accepts the delivery-less `[rotations]` payload and returns
        // an authority-only result (anchor advance, no message/ack/manifest change). rotationCount >= 1 holds
        // here: the branch is reached only when rotationCount < periodsBehind, which forces rotationCount to
        // equal the (>= 1) cap.
        if (windowPeriodAfterRotations + 1 < currentFinalizedPeriod) {
            final Optional<FittedRotations> fitted = fitRotationsOnly(rotations);
            if (fitted.isEmpty()) {
                return giveUpOversized(
                        channelId,
                        PayloadRlpEncoder.encode(new EthBundlePayload(rotations.subList(0, 1), null)).length);
            }
            oversizeWarned.remove(channelId.toHex());
            log.info(
                    "bundle CONSTRUCTED {} ROTATION-ONLY remote_period={} rotations={} window_period_after={} "
                            + "current_finalized_period={}",
                    BundleLog.tag(fitted.get().bytes()),
                    remotePeriod,
                    fitted.get().count(),
                    remotePeriod + fitted.get().count(),
                    currentFinalizedPeriod);
            return new BundleWithConstructionMetadata(fitted.get().bytes(), 0L);
        }

        // Past the rotation-only branch the post-rotation window {windowPeriodAfterRotations, +1} reaches the
        // current finalized period, so the delivery always anchors there and the finality update is its
        // freshest finalized source. (A capped catch-up that would need a historical delivery block was
        // already handled by the rotation-only branch above.)
        final long deliveryPeriod = currentFinalizedPeriod;
        final LightClientUpdate deliverySource = finalityUpdate;

        final LightClientHeader attested = deliverySource.attestedHeader();
        final LightClientHeader finalized = deliverySource.finalizedHeader();

        if (!deliverySource.hasFinality()) {
            logBundleCreationError(channelId, null, "Delivery light-client update carries no finalized header.");
            return new BundleWithConstructionMetadata(Bytes.EMPTY, 0L);
        }
        // Resolve the Gloas finalized execution anchor — the block-hash branch (gindex 2856) plus the canonical
        // EVM header — and the finalized EL block number that the channel state, EIP-1186 proofs, and manifest
        // proof all read at.
        final ResolvedFinalized resolved = resolveFinalizedExecution(channelId, finalized);
        if (resolved == null) {
            return new BundleWithConstructionMetadata(Bytes.EMPTY, 0L);
        }
        final long finalizedExecBlock = resolved.blockNumber();
        final String finalizedBlockTag = toBlockTag(finalizedExecBlock);

        final var maybeChannel = BundleBuildSupport.readServeableChannel(stateReader, channelId, finalizedBlockTag);
        if (maybeChannel.isEmpty()) {
            return new BundleWithConstructionMetadata(Bytes.EMPTY, finalizedExecBlock);
        }
        final ClprChannel channel = maybeChannel.get();

        // Sender-side trim: serve messages from the id the peer asked for, up to what we have sent,
        // capped at maxMessagesPerBundle.
        final List<ContractStateReader.QueuedMessage> pending = BundleBuildSupport.pendingMessages(
                stateReader, channelId, channel, request.currentReceivedMessageId(), finalizedBlockTag);
        final List<ContractStateReader.QueuedMessage> messagesToInclude =
                BundleBuildSupport.capMessages(pending, messageCap);

        // Nothing to convey (no messages, no ack) AND no rotation to carry AND no lifecycle status to report
        // → empty payload. A rotation is itself progress (the peer must advance its committee to keep
        // verifying), so it is never suppressed. A CLOSING/DRAINED status-only bundle MUST still land so the
        // peer observes the lifecycle transition and the channel can finish closing (matches QbftBundleConstructor).
        if (BundleBuildSupport.hasNothingToSend(channel, messagesToInclude, rotations.size())) {
            return new BundleWithConstructionMetadata(Bytes.EMPTY, finalizedExecBlock);
        }

        // The committee that SIGNED the delivery's sync aggregate identifies its non-signers. The signer is
        // the committee for period(signatureSlot) — equal to the attested header's period except right at a
        // sync-committee boundary (attested in the last slot of a period, signature in the next) — so the
        // non-signer proofs must be built against it, not the attested-period committee.
        final SyncCommittee signerCommittee =
                signingCommittee(channelId, deliverySource.signatureSlot(), slotsPerSyncCommitteePeriod);
        if (signerCommittee == null) {
            return new BundleWithConstructionMetadata(Bytes.EMPTY, finalizedExecBlock);
        }

        final var maybeLastMessage = messagesToInclude.isEmpty() ? null : messagesToInclude.getLast();
        final Optional<ProofResponse> maybeProof = fetchAndValidateChannelProof(
                channelId, maybeLastMessage, channelProofSlots(channel, messagesToInclude), finalizedBlockTag);
        if (maybeProof.isEmpty()) {
            return new BundleWithConstructionMetadata(Bytes.EMPTY, finalizedExecBlock);
        }
        final ProofResponse proofResp = maybeProof.get();
        final var storageEntries = proofResp.storageProof().stream()
                .map(e -> new EvmStorageMerkleProof(e.key(), e.proof()))
                .toList();

        final ManifestProof manifestProof =
                resolveManifestProof(channelId, request.currentEndpointManifestVersion(), finalizedBlockTag);
        final Bytes serializedContent = BundleBuildSupport.serializeContent(channel, messagesToInclude);
        final List<byte[]> nonSignerProofs = buildNonSignerProofs(signerCommittee, deliverySource.syncAggregate());

        final FinalizedExecution finalizedExecution = resolved.finalizedExecution();
        final MessageDelivery delivery = new MessageDelivery(
                attested.beacon(),
                deliverySource.signatureSlot(),
                deliverySource.syncAggregate(),
                nonSignerProofs,
                finalizedExecution,
                deliverySource.finalityBranch(),
                proofResp.accountProof(),
                storageEntries,
                serializedContent,
                manifestProof.storageProof(),
                manifestProof.preimage());
        final Bytes proofBytes = Bytes.wrap(PayloadRlpEncoder.encode(new EthBundlePayload(rotations, delivery)));
        if (proofBytes.length() > maxBundleSize) {
            final int messageCount = messagesToInclude.size();
            final long rotationsSize =
                    rotations.isEmpty() ? 0 : PayloadRlpEncoder.encode(new EthBundlePayload(rotations, null)).length;
            // Shrink what made the bundle large. Messages first unless the rotations are the bigger part: cutting
            // rotations below what the peer needs turns this into a rotation-only bundle and pushes the delivery
            // back a cycle, which cutting messages does not.
            if (messageCount > 1 && rotationsSize * 2 <= proofBytes.length()) {
                throw new BundleTooLarge(messageCount);
            }
            final Optional<FittedRotations> fitted = fitRotationsOnly(rotations);
            if (fitted.isEmpty()) {
                if (messageCount > 1) {
                    throw new BundleTooLarge(messageCount);
                }
                return giveUpOversized(channelId, proofBytes.length());
            }
            oversizeWarned.remove(channelId.toHex());
            log.info(
                    "bundle CONSTRUCTED {} ROTATION-ONLY (delivery over maxBundleSize) remote_period={} rotations={}"
                            + " of {} current_finalized_period={}",
                    BundleLog.tag(fitted.get().bytes()),
                    remotePeriod,
                    fitted.get().count(),
                    rotations.size(),
                    currentFinalizedPeriod);
            return new BundleWithConstructionMetadata(fitted.get().bytes(), 0L);
        }
        oversizeWarned.remove(channelId.toHex());

        log.info(
                "bundle CONSTRUCTED {} status={} finalizedExecBlock={} attestedSlot={} finalizedSlot={} "
                        + "remote_period={} rotations={} delivery_period={} accountProofNodes={} storageProofEntries={} "
                        + "contentBytes={}",
                BundleLog.tag(proofBytes),
                channel.status(),
                finalizedExecBlock,
                attested.beacon().slot(),
                finalized.beacon().slot(),
                remotePeriod,
                rotationCount,
                deliveryPeriod,
                proofResp.accountProof().size(),
                storageEntries.size(),
                serializedContent.length());
        return new BundleWithConstructionMetadata(proofBytes, finalizedExecBlock);
    }

    /**
     * Builds one {@link CommitteeRotation} from the committee update for {@code expectedPeriod}, enforcing
     * the verifier's rotation gate: the update must carry a next committee AND be finality-backed in-period
     * (period(finalized) == period(attested) == expectedPeriod). Returns empty — having logged — when any
     * check fails. No execution proof is needed: a rotation only proves the committee transition, so the
     * verifier uses the finalized header's root and slot alone (it is sent bare).
     */
    private Optional<CommitteeRotation> buildRotation(
            final Bytes channelId,
            final LightClientUpdate cu,
            final long expectedPeriod,
            final long slotsPerSyncCommitteePeriod) {
        // A committee update is only valid when the finalized header, the attested header, AND the signature
        // all sit in the expected period — the verifier can verify it only with that period's trusted committee.
        final boolean inPeriodFinalized = cu.hasFinality()
                && cu.finalizedHeader().beacon().slot() / slotsPerSyncCommitteePeriod == expectedPeriod
                && cu.attestedHeader().beacon().slot() / slotsPerSyncCommitteePeriod == expectedPeriod
                && cu.signatureSlot() / slotsPerSyncCommitteePeriod == expectedPeriod;
        if (!cu.hasRotation() || !inPeriodFinalized) {
            log.error(
                    "[ETH-POS] bundle CONSTRUCT anomaly for channel {}: the period-{} committee update is unusable for "
                            + "rotation (needs a next_sync_committee and period(finalized)==period(attested)=="
                            + "period(signature)=={}).",
                    channelId.toHex(),
                    expectedPeriod,
                    expectedPeriod);
            return Optional.empty();
        }
        // Signature is in-period (gated above); the signer is the committee for period(signatureSlot).
        final SyncCommittee signerCommittee =
                signingCommittee(channelId, cu.signatureSlot(), slotsPerSyncCommitteePeriod);
        if (signerCommittee == null) {
            return Optional.empty();
        }
        return Optional.of(new CommitteeRotation(
                cu.attestedHeader().beacon(),
                cu.syncAggregate(),
                buildNonSignerProofs(signerCommittee, cu.syncAggregate()),
                cu.finalizedHeader().beacon(),
                cu.finalityBranch(),
                nextCommitteeOf(cu.nextSyncCommittee()),
                cu.nextSyncCommitteeBranch()));
    }

    /**
     * Reduces a full {@link SyncCommittee} to the wire-relevant {@link NextCommittee}: the 32-byte SSZ
     * {@code pubkeysRoot} (committing to all 512 keys) and the aggregate pubkey decompressed to EIP-2537
     * uncompressed form. Decompressing the aggregate here (off-chain) lets the verifier use it directly in
     * the {@code aggregate − Σ(non-signers)} G1 math and only re-compress it to check {@code pubkeysRoot ‖
     * aggregate} against the attested {@code state_root} — sparing it an on-chain G1 decompression.
     */
    private static NextCommittee nextCommitteeOf(final SyncCommittee committee) {
        final byte[] aggregate = HintsLibraryBridge.getInstance()
                .decompressG1ToEip2537(committee.aggregatePubkey().toByteArray());
        if (aggregate == null) {
            throw new IllegalArgumentException("G1 decompression failed for the next sync committee aggregate pubkey");
        }
        return new NextCommittee(committee.pubkeysRoot(), Bytes.wrap(aggregate));
    }

    /** The finalized EL block number plus the fork-shaped {@link FinalizedExecution} anchor for a delivery. */
    private record ResolvedFinalized(long blockNumber, FinalizedExecution finalizedExecution) {}

    /**
     * Resolves the finalized {@link LightClientHeader} into the finalized EL block number and the wire-shaped
     * {@link FinalizedExecution} (Gloas / EIP-7732): self-check the depth-11 block-hash branch, fetch the EVM
     * header the beacon committed by hash, verify {@code keccak256(headerRlp) == blockHash}, and ship
     * {@code [beacon, branch, headerRlp]} — the block hash is omitted from the wire since the verifier
     * re-derives it as {@code keccak256(headerRlp)}; the block number comes from the fetched header. Returns
     * {@code null} — having logged — when any check or fetch fails.
     */
    private @Nullable ResolvedFinalized resolveFinalizedExecution(
            final Bytes channelId, final LightClientHeader finalized) {
        if (!finalized.executionBlockHashBranchVerifies()) {
            logBundleCreationError(
                    channelId, null, "Delivery finalized header's execution-block-hash branch does not verify.");
            return null;
        }
        final BlockHeader elHeader;
        try {
            elHeader = rpcClient.ethGetBlockHeaderByHash(
                    "0x" + finalized.executionBlockHash().toHex());
        } catch (final RuntimeException e) {
            logBundleCreationError(
                    channelId, null, "Failed to fetch the finalized EVM header for the Gloas execution proof: " + e);
            return null;
        }
        final Bytes headerRlp = BlockHeaderRlpCodec.encodeRlp(elHeader);
        if (!Arrays.equals(
                AbiCodec.Keccak256.keccak256(headerRlp.toByteArray()),
                finalized.executionBlockHash().toByteArray())) {
            logBundleCreationError(
                    channelId,
                    null,
                    "EVM header RLP keccak does not match the beacon-committed execution block hash "
                            + "(fork/header-encoding mismatch).");
            return null;
        }
        return new ResolvedFinalized(
                elHeader.number().longValueExact(),
                new FinalizedExecution(finalized.beacon(), List.copyOf(finalized.executionBranch()), headerRlp));
    }

    /**
     * Decodes the remote verifier's current sync-committee period from the request's trust-anchor id (a
     * big-endian unsigned integer, like the QBFT bundle constructors' block-number anchor id). Falls back to
     * {@code currentPeriod} when the request carries no trust anchor — e.g. the first exchange after channel
     * bring-up, before the peer has reported one.
     *
     * <p><b>Gap:</b> the exact trust-anchor-id byte layout is owned by the Hiero-native
     * {@code EthereumSyncCommitteeProofVerifier}; this decode assumes it is the period as a big-endian
     * integer. Cross-check against {@code clpr-hiero} — a mismatch sources the attested header from the
     * wrong period and the bundle will not verify.
     */
    private long remotePeriodFromRequest(final BundleRequest request, final long currentPeriod) {
        final Bytes anchor = request.currentTrustAnchorId();
        if (anchor == null || anchor.length() == 0 || anchor.length() > Long.BYTES) {
            return currentPeriod;
        }
        try {
            return new BigInteger(1, anchor.toByteArray()).longValueExact();
        } catch (final ArithmeticException e) {
            // An 8-byte anchor with the high bit set exceeds Long.MAX_VALUE. The request is untrusted, so fall
            // back to the current period rather than failing bundle construction (matches the QBFT decoders).
            return currentPeriod;
        }
    }

    /**
     * The sync committee that actually <b>signed</b> the aggregate — the committee for
     * {@code period(signatureSlot)}, which the non-signer proofs (and the verifier's {@code apk}) must be built
     * against.
     *
     * <p>Sourced relative to the finalized checkpoint, NOT via a bootstrap at the attested header: a beacon
     * node serves {@code light_client/bootstrap} only for finalized block roots (nimbus returns 404 for an
     * arbitrary attested header). The committee for the finalized period is the finalized bootstrap's
     * {@code current_sync_committee}; any other period {@code X}'s committee is the {@code next_sync_committee}
     * of the period-{@code (X-1)} committee update (the only light-client object that carries
     * {@code next_sync_committee}). Returns {@code null} — having logged — if the committee cannot be sourced.
     */
    private @Nullable SyncCommittee signingCommittee(
            final Bytes channelId, final long signatureSlot, final long slotsPerSyncCommitteePeriod) {
        final long signaturePeriod = signatureSlot / slotsPerSyncCommitteePeriod;
        try {
            final LightClientBootstrap finalizedBootstrap =
                    beaconClient.getBootstrap(beaconClient.getFinalizedBlockRootHex());
            final long finalizedPeriod = finalizedBootstrap.header().beacon().slot() / slotsPerSyncCommitteePeriod;
            if (signaturePeriod == finalizedPeriod) {
                return finalizedBootstrap.currentSyncCommittee();
            }
            final long updatePeriod = signaturePeriod - 1;
            if (updatePeriod < 0) {
                logBundleCreationError(
                        channelId,
                        null,
                        "Cannot source the signing sync committee for period " + signaturePeriod
                                + ": it is not the finalized period " + finalizedPeriod
                                + " and has no preceding committee update.");
                return null;
            }
            final List<LightClientUpdate> updates = beaconClient.getUpdates(updatePeriod, 1);
            final SyncCommittee committee =
                    updates.isEmpty() ? null : updates.getFirst().nextSyncCommittee();
            if (committee == null) {
                logBundleCreationError(
                        channelId,
                        null,
                        "No next_sync_committee available from the period-" + updatePeriod
                                + " update to source the signing committee for period " + signaturePeriod + ".");
                return null;
            }
            return committee;
        } catch (final Exception e) {
            logBundleCreationError(channelId, null, "Could not source the signing sync committee: " + e.getMessage());
            return null;
        }
    }

    /**
     * Five channel-metadata slots, always present (the verifier sorts by key, so order here is not
     * load-bearing), plus a sixth slot proving the last included message's running hash, present only
     * when {@code messagesToInclude} is non-empty — mirroring the QBFT bundle constructors and the
     * on-chain verifier's {@code _channelMetadataSlots}/{@code _verifyChannelStorage}.
     */
    private static List<BigInteger> channelProofSlots(
            final ClprChannel channel, final List<ContractStateReader.QueuedMessage> messagesToInclude) {
        final var slotsToProve = new ArrayList<BigInteger>(STORAGE_PROOF_ENTRY_COUNT);
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_STATUS_AND_NEXT_MSG_ID));
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_RECEIVED_MSG_ID));
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_SENT_RUNNING_HASH));
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_RECEIVED_RUNNING_HASH));
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_ENDPOINT_MANIFEST_VERSION));
        if (!messagesToInclude.isEmpty()) {
            slotsToProve.add(calculateMsgRunningHashStorageSlot(
                    channel.channelId(), messagesToInclude.getLast().messageId()));
        }
        return slotsToProve;
    }

    /**
     * Fetches the EIP-1186 proof for {@code slotsToProve} at {@code attestedBlockTag} and validates
     * it: a non-empty account proof, exactly {@code slotsToProve.size()} storage entries, and every
     * entry carrying a non-empty proof. Empty — having already logged the failure — otherwise.
     */
    private Optional<ProofResponse> fetchAndValidateChannelProof(
            final Bytes connectionId,
            final ContractStateReader.@Nullable QueuedMessage maybeLastMessage,
            final List<BigInteger> slotsToProve,
            final String attestedBlockTag) {
        final var slotsHex = slotsToProve.stream().map(EvmUtils::toSlotHex).toArray(String[]::new);
        final ProofResponse proofResp =
                rpcClient.ethGetProof(clprServiceAddress.toHexString(), slotsHex, attestedBlockTag);

        if (proofResp.accountProof().isEmpty()) {
            logBundleCreationError(connectionId, maybeLastMessage, "Account proof is empty.");
            return Optional.empty();
        }
        if (proofResp.storageProof().size() != slotsToProve.size()) {
            logBundleCreationError(
                    connectionId,
                    maybeLastMessage,
                    String.format(
                            "Storage proof is missing some slots (expected %s, but got %s).",
                            slotsToProve.size(), proofResp.storageProof().size()));
            return Optional.empty();
        }
        if (proofResp.storageProof().stream().anyMatch(e -> e.proof().isEmpty())) {
            logBundleCreationError(connectionId, maybeLastMessage, "Some storage proofs are empty.");
            return Optional.empty();
        }
        return Optional.of(proofResp);
    }

    /**
     * Resolves the optional Step-3 endpoint-manifest proof (spec §4.2 Step 1b): attach only when our
     * LOCAL manifest is ahead of the version the peer has cached of it. That decision is shared across
     * bundle formats in {@link ManifestProofPolicy} so no codec can forget it — here we only supply the
     * Ethereum-PoS-specific proof once the policy says a manifest is due. Proven at the same
     * beacon-attested block as the rest of the bundle, via a separate {@code ethGetProof} call so
     * {@link #fetchAndValidateChannelProof} stays simple. Returns {@link ManifestProof#NONE} when no
     * manifest is due or the proof could not be fetched.
     */
    private ManifestProof resolveManifestProof(
            final Bytes connectionId, final long peerKnownManifestVersion, final String attestedBlockTag) {
        final Optional<ClprEndpointManifest> manifestDue =
                ManifestProofPolicy.manifestToAttach(stateReader, peerKnownManifestVersion, attestedBlockTag);
        if (manifestDue.isEmpty()) {
            return ManifestProof.NONE;
        }
        final ClprEndpointManifest manifest = manifestDue.get();
        try {
            final var manifestProofResp = rpcClient.ethGetProof(
                    clprServiceAddress.toHexString(),
                    new String[] {EvmUtils.toSlotHex(EvmUtils.wrapToUint256(ENDPOINT_MANIFEST_COMMITMENT_SLOT))},
                    attestedBlockTag);
            if (manifestProofResp.storageProof().isEmpty()
                    || manifestProofResp.storageProof().get(0).proof().isEmpty()) {
                return ManifestProof.NONE;
            }
            final var manifestSp = manifestProofResp.storageProof().get(0);
            return new ManifestProof(
                    new EvmStorageMerkleProof(manifestSp.key(), manifestSp.proof()),
                    ClprEndpointManifest.PROTOBUF.toBytes(manifest));
        } catch (final Exception e) {
            log.warn(
                    "manifest proof unavailable for channel {} (localVersion={}): {}",
                    connectionId.toHex(),
                    manifest.version(),
                    e.getMessage());
            return ManifestProof.NONE;
        }
    }

    /**
     * Builds the non-signer proof list: one entry per non-signing committee member. Each entry is
     * {@code uncompressedG1(128) ‖ merkleProof(depth × 32)} — the member's EIP-2537 uncompressed G1 pubkey
     * followed by the SSZ Merkle inclusion branch of their pubkey leaf in the pubkeys-vector tree. The
     * committee size (and thus the branch depth = log2(size) and the entry length) is taken from the
     * committee itself, so both the mainnet 512-member and the minimal-preset 32-member cases work.
     */
    private static List<byte[]> buildNonSignerProofs(final SyncCommittee committee, final SyncAggregate aggregate) {
        // Single source of truth shared with the config-proof path: a config-seed committee and a bundle
        // rotation/delivery committee encode their non-signers identically (the on-chain verifier reads both
        // the same way).
        return EthereumPosConfigProofCodec.buildNonSignerProofs(committee, aggregate);
    }

    private void logBundleCreationError(
            final Bytes connectionId,
            final ContractStateReader.@Nullable QueuedMessage lastMessage,
            final String extraInfo) {
        log.error(
                "[ETH-POS] Failed to create a proof for connection ID {} and last message ID {}. {}",
                connectionId.toHex(),
                lastMessage != null ? lastMessage.messageId() : "<ack-only>",
                extraInfo);
    }

    private static final class PayloadRlpEncoder {

        /**
         * Top level: {@code [ [rotation...], delivery ]} — the ordered rotations then the message delivery —
         * or, for a rotation-only catch-up bundle ({@code delivery == null}), the single-element list
         * {@code [ [rotation...] ]}. The delivery item is OMITTED, not an empty placeholder: the verifier's
         * {@code decodeBundlePayload} distinguishes a one-item payload from a two-item one and rejects a
         * two-item payload whose delivery is empty.
         */
        static byte[] encode(final EthBundlePayload p) {
            final byte[][] rotationElems = p.rotations().stream()
                    .map(PayloadRlpEncoder::encodeRotation)
                    .toArray(byte[][]::new);
            if (p.delivery() == null) {
                return rlpList(rlpList(rotationElems));
            }
            return rlpList(rlpList(rotationElems), encodeDelivery(p.delivery()));
        }

        /**
         * A committee rotation: {@code [attestedHeader, syncAggregate, nonSignerProofs, finalizedHeader,
         * finalityBranch, nextCommittee, nextCommitteeBranch]}. {@code finalizedHeader} is the <b>bare</b>
         * 5-field beacon header (the verifier uses only its root and slot); the committee branch and finality
         * branch fold to the one attested state root.
         */
        private static byte[] encodeRotation(final CommitteeRotation r) {
            return rlpList(
                    encodeBeaconHeader(r.attestedHeader()),
                    encodeSyncAggregate(r.syncAggregate()),
                    encodeNonSignerProofs(r.nonSignerProofs()),
                    encodeBeaconHeader(r.finalizedHeader()),
                    rlpList(encodeByteList(r.finalizedBranch())),
                    encodeNextCommittee(r.nextCommittee()),
                    rlpList(encodeByteList(r.nextCommitteeBranch())));
        }

        /**
         * The message delivery, always a fixed 11-element list: the transition fields {@code [attestedHeader,
         * signatureSlot, syncAggregate, nonSignerProofs, finalizedExecution, finalityBranch]}, then
         * {@code [accountProof, storageProof, bundleContent]}, then the {@code [manifestProof, manifestPreimage]}
         * pair. When no endpoint-manifest proof is attached the pair is the empty placeholders {@code 0xc0}
         * (empty list) and {@code 0x80} (empty bytes) — the verifier requires exactly 11 fields and reads both
         * or neither. {@code signatureSlot} lets the verifier select the signing committee and BLS domain by
         * {@code period(signatureSlot)} rather than the attested header's period (they differ at a boundary).
         */
        private static byte[] encodeDelivery(final MessageDelivery d) {
            final byte[] attestedHeader = encodeBeaconHeader(d.attestedHeader());
            final byte[] syncAggregate = encodeSyncAggregate(d.syncAggregate());
            final byte[] signatureSlot = rlpBigInt(BigInteger.valueOf(d.signatureSlot()));
            final byte[] nonSignerProofs = encodeNonSignerProofs(d.nonSignerProofs());
            // Finalized execution, as [beaconHeader, executionBranch(11), blockHeaderRlp], plus the
            // finality_branch proving it is the finalized checkpoint under the attested header's state root.
            final byte[] finalizedExecution = encodeFinalizedExecution(d.finalized());
            final byte[] finalizedBranch = rlpList(encodeByteList(d.finalizedBranch()));
            final byte[] accountProof = rlpList(d.clprServiceAccountProof().stream()
                    .map(b -> rlpBytes(b.toByteArray()))
                    .toArray(byte[][]::new));
            final byte[] storageProof = rlpList(d.clprServiceStorageProofs().stream()
                    .map(EvmStorageMerkleProof::encodeRlp)
                    .toArray(byte[][]::new));
            final byte[] bundleContent = rlpBytes(d.serializedBundleContent().toByteArray());

            final boolean hasManifest = d.manifestStorageProof() != null && d.serializedEndpointManifest() != null;
            // Entry-wrapped ([slotKey, [nodes]]) when present, matching the QBFT codec's manifest-commitment
            // shape; otherwise the verifier's required empty placeholders (0xc0 list, 0x80 bytes).
            final byte[] manifestProofElem =
                    hasManifest ? rlpList(encodeStorageEntry(d.manifestStorageProof())) : rlpList();
            final byte[] manifestPreimageElem =
                    hasManifest ? rlpBytes(d.serializedEndpointManifest().toByteArray()) : rlpBytes(new byte[0]);

            return rlpList(
                    attestedHeader,
                    signatureSlot,
                    syncAggregate,
                    nonSignerProofs,
                    finalizedExecution,
                    finalizedBranch,
                    accountProof,
                    storageProof,
                    bundleContent,
                    manifestProofElem,
                    manifestPreimageElem);
        }

        private static byte[] encodeSyncAggregate(final SyncAggregate a) {
            return rlpList(
                    rlpBytes(a.bits().toByteArray()), rlpBytes(a.signature().toByteArray()));
        }

        private static byte[] encodeNonSignerProofs(final List<byte[]> nonSignerProofs) {
            return rlpList(nonSignerProofs.stream().map(AbiCodec::rlpBytes).toArray(byte[][]::new));
        }

        /** RLP-encodes a beacon block header as {@code [slot, proposerIndex, parentRoot, stateRoot, bodyRoot]}. */
        private static byte[] encodeBeaconHeader(final BeaconBlockHeader h) {
            return rlpList(
                    rlpBigInt(BigInteger.valueOf(h.slot())),
                    rlpBigInt(BigInteger.valueOf(h.proposerIndex())),
                    rlpBytes(h.parentRoot().toByteArray()),
                    rlpBytes(h.stateRoot().toByteArray()),
                    rlpBytes(h.bodyRoot().toByteArray()));
        }

        /**
         * RLP-encodes a {@link FinalizedExecution} (Gloas) as {@code [beaconHeader, executionBranch(11),
         * blockHeaderRlp]} — the beacon header, the depth-11 branch, and the canonical EVM header RLP the
         * verifier keccak-checks (the leaf = {@code keccak256(blockHeaderRlp)}) and reads {@code state_root}
         * out of. The execution block hash itself is not sent.
         */
        private static byte[] encodeFinalizedExecution(final FinalizedExecution f) {
            // [beacon, executionBranch, blockHeaderRlp] — the execution block hash is NOT sent; the verifier
            // re-derives it as keccak256(blockHeaderRlp) and uses that as the depth-11 branch leaf.
            return rlpList(
                    encodeBeaconHeader(f.beacon()),
                    rlpList(encodeByteList(f.executionBranch())),
                    rlpBytes(f.blockHeaderRlp().toByteArray()));
        }

        private static byte[] encodeStorageEntry(final EvmStorageMerkleProof e) {
            return rlpList(
                    rlpBytes(leftPad32(e.key()).toByteArray()),
                    rlpList(e.proof().stream()
                            .map(b -> rlpBytes(b.toByteArray()))
                            .toArray(byte[][]::new)));
        }

        /**
         * RLP-encodes the next sync committee as {@code [pubkeysRoot, aggregatePubkey]} — the 32-byte SSZ
         * root of the 512-pubkey vector and the aggregate in EIP-2537 uncompressed form. The verifier
         * recomputes {@code sha256(pubkeysRoot ‖ htr(compress(aggregate)))} and folds it to the attested
         * {@code state_root}, so the 512 explicit keys never travel on the wire.
         */
        private static byte[] encodeNextCommittee(final NextCommittee c) {
            return rlpList(
                    rlpBytes(c.pubkeysRoot().toByteArray()),
                    rlpBytes(c.aggregatePubkey().toByteArray()));
        }

        /** RLP-encodes a list of byte strings as the elements of a list (each via {@code rlpBytes}). */
        private static byte[][] encodeByteList(final List<Bytes> items) {
            return items.stream().map(b -> rlpBytes(b.toByteArray())).toArray(byte[][]::new);
        }
    }
}
