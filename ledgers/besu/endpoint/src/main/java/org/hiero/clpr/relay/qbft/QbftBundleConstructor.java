// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpBytes;
import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpList;
import static org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient.toBlockTag;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import com.swirlds.logging.api.Logger;
import com.swirlds.logging.api.Loggers;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.hiero.clpr.BundleRequest;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.relay.core.BundleBuildSupport;
import org.hiero.clpr.relay.core.BundleConstructor;
import org.hiero.clpr.relay.core.BundleLog;
import org.hiero.clpr.relay.core.BundleWithConstructionMetadata;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.evm.common.BlockHeaderRlpCodec;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.EvmStorageMerkleProof;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.jspecify.annotations.Nullable;

/**
 * A {@link BundleConstructor} for Besu QBFT chains in "header" validator-selection mode, feeding the
 * on-chain {@code QbftHeaderModeVerifier} (trust-anchor mode {@code 0}) in {@code clpr-smart-contracts}.
 *
 * <p>In this mode every block header lists the full validator set in its {@code extraData}, and Besu
 * changes that set by at most one member per block. The peer verifier's trust anchor therefore holds a
 * hash of the trusted set plus the number of the block whose header listed it (the trust anchor id, a
 * block number, 8 bytes big-endian). A bundle carries, in field 1, {@code [trustedSet, hops[]]}:
 *
 * <ul>
 *   <li>{@code trustedSet} — the full validator list behind the anchor's {@code setCommitment}, which the
 *       verifier re-hashes. It is sent as an empty list ({@code 0xc0}) when there are no hops and the
 *       current header lists the anchor's set, which is the cheaper steady-state case;
 *   <li>{@code hops} — one header for every <em>change block</em> between the anchor block and the current
 *       block, ascending, each moving the trusted set by exactly one member. The verifier checks each hop
 *       against the set it trusted before it, so none may be skipped, except that a change in the
 *       current block itself needs no hop.
 * </ul>
 *
 * <p>Hops are located by bisection on {@code extraData.validators} using only {@code eth_getBlockByNumber}
 * (no {@code qbft_*} RPC methods are needed). Besu applies one change per block, so two adjacent headers
 * never differ by more than one member, and the bisection always lands on a valid single-step hop.
 *
 * <p>Hops ride in the same bundle as messages. This constructor and
 * {@link QbftContractModeBundleConstructor} are independent: a channel keeps one validator-selection mode
 * and one verifier for its full life, so a relay never switches between them for the same channel.
 */
public final class QbftBundleConstructor implements BundleConstructor {

    private record HeaderModeBundlePayload(
            List<Address> trustedSet,
            List<BlockHeader> hops,
            BlockHeader currentBlockHeader,
            List<Bytes> clprServiceAccountProof,
            List<EvmStorageMerkleProof> clprServiceStorageProofs,
            Bytes serializedBundleContent,
            @Nullable EvmStorageMerkleProof manifestStorageProof,
            @Nullable Bytes serializedEndpointManifest) {}

    private static final Logger log = Loggers.getLogger(QbftBundleConstructor.class);

    private final EvmJsonRpcClient rpcClient;
    private final QbftChannelProofs channelProofs;
    private final ContractStateReader stateReader;
    private final CommitmentLevel commitmentLevel;
    /** Default cap on the hops in one bundle; a peer further behind catches up over several bundles. */
    public static final int DEFAULT_MAX_HOPS_PER_BUNDLE = 25;

    private final int maxMessagesPerBundle;
    private final int maxHopsPerBundle;
    private final long maxBundleSize;

    public QbftBundleConstructor(
            final Address clprServiceAddress,
            final QbftBundleLimits limits,
            final EvmJsonRpcClient rpcClient,
            final ContractStateReader stateReader,
            final CommitmentLevel commitmentLevel) {
        this.rpcClient = rpcClient;
        this.stateReader = stateReader;
        this.channelProofs = new QbftChannelProofs(clprServiceAddress, rpcClient, stateReader);
        this.commitmentLevel = commitmentLevel;

        this.maxMessagesPerBundle = limits.maxMessagesPerBundle();
        this.maxHopsPerBundle = limits.maxHopsPerBundle();
        this.maxBundleSize = limits.maxBundleSize();
    }

    @Override
    public BundleWithConstructionMetadata createBundle(final Bytes channelId, final BundleRequest request) {
        // Read the local head at the configured commitment level (QBFT proves against the head: every
        // block is final once sealed, so there is no lag to back off).
        final BlockHeader head = rpcClient.ethGetBlockHeaderByNumber(commitmentLevel.toBlockTag());
        final long blockNum = head.number().longValueExact();

        if (ClprChannelStatus.CLOSED.equals(request.currentStatus())) {
            // Nothing to do if the remote side is closed
            return new BundleWithConstructionMetadata(Bytes.EMPTY, blockNum);
        }

        // Without a trust anchor id that is a block number there is nothing the peer's verifier could check a
        // bundle against, and guessing its trusted set would only produce a bundle it rejects.
        final Optional<Long> decodedAnchor = QbftChannelProofs.decodeAnchorBlock(request.currentTrustAnchorId());
        if (decodedAnchor.isEmpty()) {
            QbftChannelProofs.logUndecodableAnchor(channelId, request.currentTrustAnchorId());
            return new BundleWithConstructionMetadata(Bytes.EMPTY, blockNum);
        }
        // The verifier requires the current block to be strictly after the peer's anchor block, so there is
        // nothing to prove until the head moves past it. Decided before any channel read.
        final long anchor = decodedAnchor.get();
        if (anchor >= blockNum) {
            QbftChannelProofs.logAnchorNotBeforeHead(channelId, anchor, blockNum);
            return new BundleWithConstructionMetadata(Bytes.EMPTY, blockNum);
        }

        final String blockTag = toBlockTag(blockNum);
        final var maybeChannel = BundleBuildSupport.readServeableChannel(stateReader, channelId, blockTag);
        if (maybeChannel.isEmpty()) {
            return new BundleWithConstructionMetadata(Bytes.EMPTY, blockNum);
        }
        final ClprChannel channel = maybeChannel.get();

        // Resolve the hops that walk the peer from its anchor, and the block the bundle is proven at. That is the
        // head unless the walk is truncated at maxHopsPerBundle, in which case it is the next change block.
        final HopPlan plan = planHops(channelId, head, anchor);

        final var proven = channelProofs.channelAtProvenBlock(
                channelId,
                channel,
                blockTag,
                blockNum,
                plan.currentHeader().number().longValueExact());
        if (proven.isEmpty()) {
            return new BundleWithConstructionMetadata(Bytes.EMPTY, blockNum);
        }
        final var pending = channelProofs.pendingMessages(channelId, request.currentReceivedMessageId(), proven.get());

        final Bytes payload = buildBundlePayload(
                        plan, channelId, proven.get(), pending, request.currentEndpointManifestVersion())
                .orElse(Bytes.EMPTY);
        return new BundleWithConstructionMetadata(payload, blockNum);
    }

    /**
     * The hops to send, the trusted set behind the peer's anchor, and the block the bundle is proven at.
     *
     * @param currentHeader the block the bundle is proven at: the head, or the next change block when the walk
     *     was truncated at {@code maxHopsPerBundle}
     * @param currentSet the validator set listed by {@code currentHeader}
     * @param anchorBlock the block of the peer's trust anchor
     */
    private record HopPlan(
            BlockHeader currentHeader,
            List<Address> currentSet,
            List<Address> trustedSet,
            List<BlockHeader> hops,
            long anchorBlock) {}

    private HopPlan planHops(final Bytes channelId, final BlockHeader head, final long anchorBlock) {
        final HeaderCache headers = new HeaderCache(head);
        final long headNumber = head.number().longValueExact();
        final List<Address> headSet = headers.validators(headNumber);
        final List<Address> trustedSet = headers.validators(anchorBlock);
        final HopWalk walk = findHops(headers, anchorBlock, trustedSet, headNumber, headSet);
        if (walk.currentBlock() != headNumber) {
            log.info(
                    "Channel {} catch-up truncated at {} hops: proving at change block {} instead of head {}; the"
                            + " peer's anchor will move there and the next bundle continues from it.",
                    channelId.toHex(),
                    walk.hops().size(),
                    walk.currentBlock(),
                    headNumber);
        }
        return new HopPlan(
                headers.header(walk.currentBlock()),
                headers.validators(walk.currentBlock()),
                trustedSet,
                walk.hops(),
                anchorBlock);
    }

    /** The hops found, and the block they walk to: the head, or the next change block if the cap was reached. */
    private record HopWalk(List<BlockHeader> hops, long currentBlock) {}

    /**
     * Builds the header-mode proof payload for {@code channel} at {@code currentBlockHeader}, including
     * {@code pendingMessages} (already trimmed to the requested start). The hops and the peer's trust anchor
     * come from {@code plan}, and the local endpoint-manifest proof is gated on {@code peerManifestVersion}.
     * Returns empty when there is nothing to send (no messages, acks, hops, or lifecycle status) or when proof
     * assembly fails.
     */
    private Optional<Bytes> buildBundlePayload(
            final HopPlan plan,
            final Bytes channelId,
            final QbftChannelProofs.ProvenChannel proven,
            final List<ContractStateReader.QueuedMessage> pendingMessages,
            final long peerManifestVersion) {

        final ClprChannel channel = proven.channel();

        final BlockHeader currentBlockHeader = plan.currentHeader();
        final long current = currentBlockHeader.number().longValueExact();
        final var currentBlockTag = toBlockTag(current);

        log.info(
                "bundle CONSTRUCT attempt (header mode) next={} acked={} recv={} status={} block={}"
                        + " remote_anchor_block={}",
                channel.nextMessageId(),
                channel.ackedMessageId(),
                channel.receivedMessageId(),
                channel.status(),
                current,
                plan.anchorBlock());

        // Step 1: the trusted set behind the anchor and the hops were resolved by planHops.
        final List<Address> currentSet = plan.currentSet();
        final List<Address> trustedSet = plan.trustedSet();
        final List<BlockHeader> hops = plan.hops();

        final var messagesToInclude = BundleBuildSupport.capMessages(pendingMessages, maxMessagesPerBundle);

        if (BundleBuildSupport.hasNothingToSend(channel, messagesToInclude, hops.size())) {
            log.debug(
                    "bundle CONSTRUCT skip (header mode: no pending messages, ACKs, hops or lifecycle status)"
                            + " status={} block={}",
                    channel.status(),
                    current);
            return Optional.empty();
        }

        final var hasMessages = !messagesToInclude.isEmpty();
        final var maybeLastMessage = hasMessages ? messagesToInclude.getLast() : null;

        // Step 2: prove the channel-state slots (and, if present, the last message's running hash).
        log.info(
                "bundle CONSTRUCT proof (header mode) msgs=[{}] msg_count={} hops={} trustedSetSize={} block={}",
                hasMessages
                        ? (messagesToInclude.getFirst().messageId() + ".."
                                + messagesToInclude.getLast().messageId())
                        : "",
                messagesToInclude.size(),
                hops.size(),
                trustedSet.size(),
                current);

        final ProofResponse proofResp;
        try {
            proofResp = channelProofs.proveChannel(channel, messagesToInclude, currentBlockTag);
        } catch (final QbftChannelProofs.InvalidChannelProof e) {
            QbftChannelProofs.logBundleCreationError("header mode", channelId, maybeLastMessage, e.getMessage());
            return Optional.empty();
        }

        // Step 3 (optional): local endpoint-manifest proof, gated on the version the peer's request reports
        // holding of our manifest.
        // An authority-only bundle must carry no manifest, so none is attached then.
        final Optional<QbftChannelProofs.ManifestProof> manifest = proven.authorityOnly()
                ? Optional.empty()
                : channelProofs.manifestProof(channelId, peerManifestVersion, currentBlockTag);
        final EvmStorageMerkleProof manifestStorageProof =
                manifest.map(QbftChannelProofs.ManifestProof::storageProof).orElse(null);
        final Bytes manifestPreimage =
                manifest.map(QbftChannelProofs.ManifestProof::preimage).orElse(null);

        // Step 4: assemble the bundle.
        final Bytes serializedContent = BundleBuildSupport.serializeContent(channel, messagesToInclude);

        // The shortcut: when nothing was crossed and the current header lists the anchor's set, the verifier
        // reads the trusted set from the current header itself, so the (larger) list is omitted.
        final boolean omitTrustedSet = hops.isEmpty() && trustedSet.equals(currentSet);
        final var proofPackage = new HeaderModeBundlePayload(
                omitTrustedSet ? List.of() : trustedSet,
                hops,
                currentBlockHeader,
                proofResp.accountProof(),
                QbftChannelProofs.storageProofs(proofResp),
                serializedContent,
                manifestStorageProof,
                manifestPreimage);
        final var proofPackageBytes = Bytes.wrap(PayloadRlpEncoder.encode(proofPackage));

        if (!QbftChannelProofs.fitsMaxBundleSize("header mode", channelId, proofPackageBytes, maxBundleSize, "")) {
            return Optional.empty();
        }

        log.info(
                "bundle CONSTRUCTED (header mode) {} status={} block={} blockHash={} hops={} trustedSetSize={}"
                        + " trustedSetOmitted={} accountProofNodes={} storageProofEntries={} contentBytes={}",
                BundleLog.tag(proofPackageBytes),
                channel.status(),
                current,
                currentBlockHeader.blockHash(),
                hops.size(),
                trustedSet.size(),
                omitTrustedSet,
                proofResp.accountProof().size(),
                proofResp.storageProof().size(),
                serializedContent.length());

        return Optional.of(proofPackageBytes);
    }

    /**
     * Locates the change blocks after {@code anchorBlock} that the peer's verifier must cross, in ascending
     * order, as the headers to send as hops.
     *
     * <p>The verifier lets the current block itself change the trusted set by one member (add, remove, or no
     * change), so the walk stops as soon as the set at {@code current} is within one member of the set the
     * verifier would then trust. Until then, each iteration bisects {@code (searchFrom, current]} for the first
     * block whose set differs from the known set. The invariant holds throughout: the set at the low end equals
     * {@code known} and the set at the high end does not. When the two ends are adjacent, the high end's header
     * differs from {@code known} by exactly one member (Besu applies one change per block), so it is a valid hop.
     *
     * <p>Bisection can skip a rotation that is later undone within the range (A to B to A): only a set that
     * differs from the known one ever becomes a hop, and the set at {@code current} is what the verifier checks
     * the final header against.
     *
     * <p>At most {@code maxHopsPerBundle} hops are returned. If change blocks remain after that, the walk ends at
     * the next change block instead of the head ({@link HopWalk#currentBlock()}), so a peer that is far behind
     * catches up over several bundles rather than being sent one that is too large to deliver.
     */
    private HopWalk findHops(
            final HeaderCache headers,
            final long anchorBlock,
            final List<Address> trustedSet,
            final long current,
            final List<Address> currentSet) {
        final List<BlockHeader> hops = new ArrayList<>();
        List<Address> known = trustedSet;
        long searchFrom = anchorBlock;
        while (changeCount(known, currentSet) > 1) {
            long lo = searchFrom;
            long hi = current;
            while (hi - lo > 1) {
                final long mid = lo + ((hi - lo) >>> 1);
                if (headers.validators(mid).equals(known)) {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            if (hi >= current) {
                // The set at block current-1 equals `known` yet the set at `current` differs from it by more
                // than one member: two adjacent headers differ by more than Besu allows. No valid hop chain
                // exists, so fail loudly rather than emit a bundle the verifier must reject.
                throw new IllegalStateException("Blocks " + lo + " and " + hi
                        + " list validator sets that differ by more than one member; cannot build header-mode hops"
                        + " from anchor block " + anchorBlock + " to current block " + current);
            }
            if (hops.size() == maxHopsPerBundle) {
                // The cap is reached with change blocks still ahead. Block hi is the next one: its set differs
                // from the set after the last hop by exactly one member, which the verifier lets the current
                // block do on its own. Prove the bundle there; the peer's anchor moves to hi and the next
                // bundle continues from it.
                return new HopWalk(hops, hi);
            }
            hops.add(headers.header(hi));
            known = headers.validators(hi);
            searchFrom = hi;
        }
        return new HopWalk(hops, current);
    }

    /**
     * The number of members that differ between two sorted, de-duplicated validator lists (added plus
     * removed): {@code 0} for equal sets, {@code 1} for a single add or remove.
     */
    static int changeCount(final List<Address> a, final List<Address> b) {
        int i = 0;
        int j = 0;
        int differing = 0;
        while (i < a.size() && j < b.size()) {
            final int cmp = Arrays.compareUnsigned(a.get(i).value(), b.get(j).value());
            if (cmp == 0) {
                i++;
                j++;
            } else if (cmp < 0) {
                differing++;
                i++;
            } else {
                differing++;
                j++;
            }
        }
        return differing + (a.size() - i) + (b.size() - j);
    }

    /** Headers and their validator lists fetched during one bundle build, so no block is read twice. */
    private final class HeaderCache {
        private final Map<Long, BlockHeader> headers = new HashMap<>();
        private final Map<Long, List<Address>> validators = new HashMap<>();

        HeaderCache(final BlockHeader seed) {
            headers.put(seed.number().longValueExact(), seed);
        }

        BlockHeader header(final long blockNumber) {
            return headers.computeIfAbsent(blockNumber, n -> rpcClient.ethGetBlockHeaderByNumber(toBlockTag(n)));
        }

        /** The block's validator list, sorted and de-duplicated. */
        List<Address> validators(final long blockNumber) {
            return validators.computeIfAbsent(blockNumber, n -> {
                try {
                    return QbftExtraData.decode(header(n).extraData()).sortedValidators();
                } catch (final IllegalArgumentException e) {
                    throw new IllegalStateException(
                            "Block " + n + " does not carry a header-mode QBFT validator list in its extraData;"
                                    + " is this network configured for the right validator-selection mode?",
                            e);
                }
            });
        }
    }

    /**
     * RLP-encodes the header-mode bundle payload matching {@code QbftHeaderModeVerifier}'s expected wire shape:
     * a top-level 5 (or 7, with a manifest update) element tuple {@code [currentBlockHeader, validatorSource,
     * accountProof, storageProof, bundleContent, manifestProof?, manifestPreimage?]}, where
     * {@code validatorSource} is {@code [trustedSet, hops[]]} and each hop is a bare block header.
     */
    private static final class PayloadRlpEncoder {
        static byte[] encode(final HeaderModeBundlePayload payload) {
            return QbftChannelProofs.encodeEnvelope(
                    payload.currentBlockHeader(),
                    encodeValidatorSource(payload),
                    payload.clprServiceAccountProof(),
                    payload.clprServiceStorageProofs(),
                    payload.serializedBundleContent(),
                    payload.manifestStorageProof(),
                    payload.serializedEndpointManifest());
        }

        private static byte[] encodeValidatorSource(final HeaderModeBundlePayload payload) {
            // An empty trusted set encodes as 0xc0, the verifier's "use the current header's own list" shortcut.
            final byte[] trustedSetElem = rlpList(
                    payload.trustedSet().stream().map(a -> rlpBytes(a.value())).toArray(byte[][]::new));
            final byte[] hopsElem = rlpList(payload.hops().stream()
                    .map(BlockHeaderRlpCodec::encodeRlpBytes)
                    .toArray(byte[][]::new));
            return rlpList(trustedSetElem, hopsElem);
        }
    }
}
