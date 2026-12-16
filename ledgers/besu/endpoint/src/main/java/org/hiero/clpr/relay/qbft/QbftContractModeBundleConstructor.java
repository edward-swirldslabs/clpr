// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpBytes;
import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpList;
import static org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient.toBlockTag;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import com.swirlds.logging.api.Logger;
import com.swirlds.logging.api.Loggers;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.List;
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
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ContractProof;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ProvenValidatorSet;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ValidatorSet;
import org.jspecify.annotations.Nullable;

/**
 * A {@link BundleConstructor} for Besu QBFT chains running "contract" validator-selection mode
 * — where the validator set is held by a validator smart contract (e.g. the Consensys
 * <a href="https://github.com/Consensys/validator-smart-contracts">validator-smart-contracts</a>
 * reference implementation) rather than encoded in every block header's {@code extraData}.
 *
 * <p>Feeds the on-chain {@code QbftContractModeVerifier} (mode {@code 1}) in
 * {@code clpr-smart-contracts}. This is a sibling to {@link QbftBundleConstructor} (Besu's
 * "header" validator-selection mode, mode {@code 0}), not an extension of it: the two modes produce
 * structurally different bundle proofs, and per {@code qbft-contract-mode.md} (the sibling
 * contracts repo's wire-format note) a channel keeps one mode for its full life, so a relay never
 * needs to pick between them for the same channel. The channel-slots and endpoint-manifest proof
 * steps, the trust-anchor-id decoding and the outer RLP envelope are the same for both modes and live
 * in {@link QbftChannelProofs}.
 *
 * <p>The trust anchor id is a QBFT block number (8 bytes, big-endian, as in header mode): every bundle
 * must resend the full validator member list behind the anchor's on-chain {@code setCommitment}
 * hash (the anchor stores only the hash, not the list), plus one "hop" — a change-block header and
 * a proof of the validator contract's array at that block — for every rotation the peer's anchor
 * must cross to reach the current block. Rotation ("hop") boundaries are located with a bisection
 * search between the anchor block and the block before the current one, since — unlike header
 * mode, where a rotation is announced in every intervening header — a validator-contract rotation
 * leaves no trace in blocks other than the one it happened in.
 *
 * <p>In the two-phase sync protocol a bundle is built ad hoc from the peer's {@link BundleRequest}: the
 * requested message range, the peer verifier's current trust anchor ({@code currentTrustAnchorId} — the
 * block number above, which drives the rotation walk), and the endpoint-manifest version the peer holds
 * of us ({@code currentEndpointManifestVersion}, which gates the local manifest proof).
 *
 * <p>Requires the JSON-RPC node to serve {@code eth_getProof} for historical blocks back to the
 * peer's trust anchor (an archive node); see {@code docs/configuration.md}'s
 * {@code localNetworks[].qbftContractMode} section for this and the peer-chain gas-sizing
 * requirement.
 */
public final class QbftContractModeBundleConstructor implements BundleConstructor {

    /**
     * One validator-set rotation the peer's verifier must cross between its trust-anchor block and
     * the current block — an entry of {@code hops[]} in {@code qbft-contract-mode.md} §4. The
     * verifier checks the change block's seals against the old set (the one-block lag means the
     * change block is still sealed by it), then adopts the new set proven from that block's state;
     * once it has crossed hops, it returns a new trust anchor.
     *
     * @param header        the change block — the last block sealed by the old set
     * @param contractProof the validator contract's array (the new set) under {@code header}'s state root
     */
    private record Hop(BlockHeader header, ContractProof contractProof, Bytes storageRoot) {}

    private record ContractModeBundlePayload(
            List<Address> trustedSet,
            List<Hop> hops,
            ContractProof currentContractProof,
            BlockHeader currentBlockHeader,
            List<Bytes> clprServiceAccountProof,
            List<EvmStorageMerkleProof> clprServiceStorageProofs,
            Bytes serializedBundleContent,
            @Nullable EvmStorageMerkleProof manifestStorageProof,
            @Nullable Bytes serializedEndpointManifest) {}

    private static final Logger log = Loggers.getLogger(QbftContractModeBundleConstructor.class);

    private final EvmJsonRpcClient rpcClient;
    private final QbftChannelProofs channelProofs;
    private final ContractStateReader stateReader;
    private final CommitmentLevel commitmentLevel;
    private final ValidatorContractProofSource validatorSource;
    /**
     * Default cap on the hops in one bundle. Lower than header mode's because every contract-mode hop re-proves
     * the whole validator array.
     */
    public static final int DEFAULT_MAX_HOPS_PER_BUNDLE = 5;

    private final int maxMessagesPerBundle;
    private final int maxHopsPerBundle;
    private final long maxBundleSize;

    public QbftContractModeBundleConstructor(
            final Address clprServiceAddress,
            final ValidatorContractProofSource validatorSource,
            final QbftBundleLimits limits,
            final EvmJsonRpcClient rpcClient,
            final ContractStateReader stateReader,
            final CommitmentLevel commitmentLevel) {
        this.validatorSource = validatorSource;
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
        // Read the local head at the configured commitment level (contract mode proves against the head —
        // no lag, like header mode).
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
        // nothing to prove until the head moves past it. Decided before any channel or validator read.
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
     * The trusted set behind the peer's anchor, the hops to send, and the block the bundle is proven at.
     *
     * @param currentHeader the block the bundle is proven at: the head, or the next change block when the walk
     *     was truncated at {@code maxHopsPerBundle}
     * @param anchorBlock the block of the peer's trust anchor
     */
    private record HopPlan(
            BlockHeader currentHeader, ProvenValidatorSet trustedProven, List<Hop> hops, long anchorBlock) {}

    /** The hops found, and the block they walk to: the head, or the next change block if the cap was reached. */
    private record HopWalk(List<Hop> hops, BigInteger currentBlock) {}

    /**
     * Resolves the trusted set behind the peer's anchor (resent in full every bundle: the on-chain anchor stores
     * only its hash) and the hops that walk the peer forward. The anchor is before the head: createBundle sends
     * nothing otherwise.
     */
    private HopPlan planHops(final Bytes channelId, final BlockHeader head, final long anchor) {
        final long headNumber = head.number().longValueExact();
        final ProvenValidatorSet trustedProven = validatorSource.proveValidatorSet(BigInteger.valueOf(anchor));
        final HopWalk walk = findHops(
                BigInteger.valueOf(anchor),
                head.number().subtract(BigInteger.ONE),
                trustedProven.set(),
                trustedProven.storageRoot(),
                head.number());
        BlockHeader currentHeader = head;
        if (!walk.currentBlock().equals(head.number())) {
            log.info(
                    "Channel {} catch-up truncated at {} hops: proving at change block {} instead of head {}; the"
                            + " peer's anchor will move there and the next bundle continues from it.",
                    channelId.toHex(),
                    walk.hops().size(),
                    walk.currentBlock(),
                    headNumber);
            currentHeader = rpcClient.ethGetBlockHeaderByNumber(
                    toBlockTag(walk.currentBlock().longValueExact()));
        }
        return new HopPlan(currentHeader, trustedProven, walk.hops(), anchor);
    }

    /**
     * Builds the contract-mode proof payload for {@code channel} at the plan's current block, including
     * {@code pendingMessages} (already trimmed to the requested start). The rotation hops and the peer's trust
     * anchor come from {@code plan}, and the local endpoint-manifest proof is gated on
     * {@code peerManifestVersion} (the version the peer holds of our manifest, from its request). Returns empty
     * when there is nothing to send (no messages, acks, rotation hops, or lifecycle status) or when proof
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
        final BigInteger currentBlockNumber = currentBlockHeader.number();
        final var currentBlockTag = toBlockTag(currentBlockNumber.longValueExact());

        log.info(
                "bundle CONSTRUCT attempt (contract mode) next={} acked={} recv={} status={} block={}"
                        + " remote_anchor_block={}",
                channel.nextMessageId(),
                channel.ackedMessageId(),
                channel.receivedMessageId(),
                channel.status(),
                currentBlockNumber,
                plan.anchorBlock());

        // Step 1: the trusted set behind the anchor and the hops were resolved by planHops.
        final ProvenValidatorSet trustedProven = plan.trustedProven();
        final ValidatorSet trustedSet = trustedProven.set();
        final List<Hop> hops = plan.hops();
        final ContractProof currentContractProof = proveCurrent(
                currentBlockNumber,
                hops.isEmpty() ? trustedProven.storageRoot() : hops.getLast().storageRoot());

        final var messagesToInclude = BundleBuildSupport.capMessages(pendingMessages, maxMessagesPerBundle);

        if (BundleBuildSupport.hasNothingToSend(channel, messagesToInclude, hops.size())) {
            log.debug(
                    "bundle CONSTRUCT skip (no pending messages, ACKs or rotation hops) status={} block={}",
                    channel.status(),
                    currentBlockNumber);
            return Optional.empty();
        }

        final var hasMessages = !messagesToInclude.isEmpty();
        final var maybeLastMessage = hasMessages ? messagesToInclude.getLast() : null;

        // Step 2: prove the channel-state slots (and, if present, the last message's running hash).
        log.info(
                "bundle CONSTRUCT proof (contract mode) msgs=[{}] msg_count={} hops={} block={}",
                messagesToInclude.isEmpty()
                        ? ""
                        : (messagesToInclude.getFirst().messageId() + ".."
                                + messagesToInclude.getLast().messageId()),
                messagesToInclude.size(),
                hops.size(),
                currentBlockNumber);

        final ProofResponse proofResp;
        try {
            proofResp = channelProofs.proveChannel(channel, messagesToInclude, currentBlockTag);
        } catch (final QbftChannelProofs.InvalidChannelProof e) {
            QbftChannelProofs.logBundleCreationError("contract mode", channelId, maybeLastMessage, e.getMessage());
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

        final var proofPackage = new ContractModeBundlePayload(
                trustedSet.members(),
                hops,
                currentContractProof,
                currentBlockHeader,
                proofResp.accountProof(),
                QbftChannelProofs.storageProofs(proofResp),
                serializedContent,
                manifestStorageProof,
                manifestPreimage);
        final var proofPackageBytes = serializeBundlePayload(proofPackage);

        // Every hop re-proves the whole validator array, so a peer far behind a rotation-heavy chain can
        // produce a very large bundle; refuse to emit one the peer's submitBundle could not afford.
        final String detail = " (" + hops.size() + " hops, trusted set of "
                + trustedSet.members().size() + ")";
        if (!QbftChannelProofs.fitsMaxBundleSize(
                "contract mode", channelId, proofPackageBytes, maxBundleSize, detail)) {
            return Optional.empty();
        }

        log.info(
                "bundle CONSTRUCTED (contract mode) {} status={} block={} blockHash={} hops={} trustedSetSize={}"
                        + " accountProofNodes={} storageProofEntries={} contentBytes={}",
                BundleLog.tag(proofPackageBytes),
                channel.status(),
                currentBlockNumber,
                currentBlockHeader.blockHash(),
                hops.size(),
                trustedSet.members().size(),
                proofResp.accountProof().size(),
                proofResp.storageProof().size(),
                serializedContent.length());

        return Optional.of(proofPackageBytes);
    }

    /**
     * Locates the validator-contract rotations strictly after {@code trustedSetBlock} and up to
     * {@code toBlock} (the caller passes {@code current - 1}: the block whose state seals the
     * current block, per the one-block lag below) that bisection actually finds, in ascending
     * order, at most {@code maxHopsPerBundle} of them. A partial walk cannot simply stop and prove the head:
     * the walked set would be short of what actually seals it ({@code QuorumNotReached}). So when change blocks
     * remain after the cap, the walk ends at the next change block instead ({@link HopWalk#currentBlock()}),
     * which is sealed by the set the walk already trusts, and the bundle is proven there. The peer's anchor
     * moves to that block and a later bundle continues. The configured {@code maxBundleSize} stays as a
     * backstop: a bundle that grows past it is not emitted.
     *
     * <p>Besu's contract-mode consensus lags the seal by exactly one block: the state of a change
     * block N already holds the new set, but block N is still sealed by the OLD set, and only block
     * N+1 is sealed by the new one (qbft-contract-mode.md §1). So a rotation's change block is found
     * by bisection — a plain binary search for the first block whose read set differs from
     * {@code knownSet} — in O(log(range)) probes per hop, and each found change block is itself the
     * hop.
     *
     * <p>Bisection can skip a rotation that is later undone within the searched range (e.g. A→B then
     * B→A before {@code toBlock}) — harmless, since only the set that actually seals the next
     * examined block matters, not the full history of every intervening block.
     */
    private HopWalk findHops(
            final BigInteger trustedSetBlock,
            final BigInteger toBlock,
            final ValidatorSet trustedSet,
            final Bytes trustedStorageRoot,
            final BigInteger headNumber) {
        final List<Hop> hops = new ArrayList<>();
        BigInteger searchFrom = trustedSetBlock;
        ValidatorSet knownSet = trustedSet;
        Bytes knownStorageRoot = trustedStorageRoot;
        while (true) {
            final BigInteger changeBlock = findFirstChangeBlock(searchFrom, toBlock, knownSet, knownStorageRoot);
            if (changeBlock == null) {
                break;
            }
            if (hops.size() == maxHopsPerBundle) {
                // The cap is reached with change blocks still ahead. The next one is sealed by the set the walk
                // now trusts and its state holds the next set, so it is a valid current block: prove the bundle
                // there, and the peer's anchor moves to it for the next bundle to continue from.
                return new HopWalk(hops, changeBlock);
            }
            final ProvenValidatorSet proven = validatorSource.proveValidatorSet(changeBlock);
            final var header = this.rpcClient.ethGetBlockHeaderByNumber(toBlockTag(changeBlock.longValueExact()));
            hops.add(new Hop(header, proven.proof(), proven.storageRoot()));
            knownSet = proven.set();
            knownStorageRoot = proven.storageRoot();
            searchFrom = changeBlock;
        }
        return new HopWalk(hops, headNumber);
    }

    /**
     * Binary search for the smallest block in {@code (searchFromExclusive, toInclusive]} whose
     * validator set differs from {@code knownSet}, or {@code null} if none does.
     */
    @Nullable
    private BigInteger findFirstChangeBlock(
            final BigInteger searchFromExclusive,
            final BigInteger toInclusive,
            final ValidatorSet knownSet,
            final Bytes knownStorageRoot) {
        if (searchFromExclusive.compareTo(toInclusive) >= 0) {
            return null;
        }
        if (holdsKnownSet(toInclusive, knownSet, knownStorageRoot)) {
            return null;
        }
        BigInteger lo = searchFromExclusive;
        BigInteger hi = toInclusive;
        while (hi.subtract(lo).compareTo(BigInteger.ONE) > 0) {
            final BigInteger mid = lo.add(hi).shiftRight(1);
            if (holdsKnownSet(mid, knownSet, knownStorageRoot)) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        return hi;
    }

    /**
     * Whether the validator array at {@code block} equals {@code knownSet}. An account-only proof is one cheap
     * {@code eth_getProof} with no storage slots; a storage root equal to {@code knownStorageRoot} means equal
     * storage and so an equal array, with no need to fetch it. A different root proves nothing (other storage
     * in the contract can move it), so the array is then fetched and compared.
     */
    private boolean holdsKnownSet(final BigInteger block, final ValidatorSet knownSet, final Bytes knownStorageRoot) {
        if (knownStorageRoot.length() == 32) {
            final var accountOnly = validatorSource.proveAccountOnly(block);
            if (accountOnly.isPresent() && accountOnly.get().storageRoot().equals(knownStorageRoot)) {
                return true;
            }
        }
        return validatorSource.proveValidatorSet(block).set().equals(knownSet);
    }

    /**
     * The validator contract's proof at the current block. When its storage root equals the one the verifier
     * last proved, the array is unchanged and the verifier needs only the account proof
     * ({@code QbftContractValidatorSource.resolveSetIfChanged} in {@code clpr-smart-contracts}); otherwise the
     * full array is proven. The known root is the anchor's, or the last hop's when hops are sent.
     */
    private ContractProof proveCurrent(final BigInteger currentBlockNumber, final Bytes knownStorageRoot) {
        if (knownStorageRoot.length() == 32) {
            final var accountOnly = validatorSource.proveAccountOnly(currentBlockNumber);
            if (accountOnly.isPresent() && accountOnly.get().storageRoot().equals(knownStorageRoot)) {
                log.debug(
                        "validator storage unchanged at block {}: sending the account proof only", currentBlockNumber);
                return accountOnly.get().proof();
            }
        }
        return validatorSource.proveValidatorSet(currentBlockNumber).proof();
    }

    private static Bytes serializeBundlePayload(final ContractModeBundlePayload bundlePayload) {
        return Bytes.wrap(PayloadRlpEncoder.encodeContractModeBundlePayload(bundlePayload));
    }

    /**
     * RLP-encodes the Contract-mode bundle payload matching {@code QbftContractModeVerifier}'s
     * expected wire shape: a top-level 5 (or 7, with a manifest update) element tuple
     * {@code [currentBlockHeader, validatorSource, accountProof, storageProof, bundleContent,
     * manifestProof?, manifestPreimage?]}, where {@code validatorSource} is itself
     * {@code [trustedSet, hops[], contractProof]} and a hop is {@code [blockHeader, contractProof]}.
     * A {@code contractProof} (the 4-item {@code [validatorContract, accountProof, arraySlot,
     * storageProof]} list) is always additionally wrapped as an RLP byte string — the verifier
     * strips that envelope in place before reading the list.
     */
    private static final class PayloadRlpEncoder {
        static byte[] encodeContractModeBundlePayload(final ContractModeBundlePayload payload) {
            return QbftChannelProofs.encodeEnvelope(
                    payload.currentBlockHeader(),
                    encodeValidatorSource(payload),
                    payload.clprServiceAccountProof(),
                    payload.clprServiceStorageProofs(),
                    payload.serializedBundleContent(),
                    payload.manifestStorageProof(),
                    payload.serializedEndpointManifest());
        }

        private static byte[] encodeValidatorSource(final ContractModeBundlePayload payload) {
            final byte[] trustedSetElem = rlpList(
                    payload.trustedSet().stream().map(a -> rlpBytes(a.value())).toArray(byte[][]::new));
            final byte[] hopsElem = rlpList(
                    payload.hops().stream().map(PayloadRlpEncoder::encodeHop).toArray(byte[][]::new));
            final byte[] currentContractProofElem =
                    ValidatorContractProofRlp.encodeWrapped(payload.currentContractProof());
            return rlpList(trustedSetElem, hopsElem, currentContractProofElem);
        }

        private static byte[] encodeHop(final Hop hop) {
            return rlpList(
                    BlockHeaderRlpCodec.encodeRlpBytes(hop.header()),
                    ValidatorContractProofRlp.encodeWrapped(hop.contractProof()));
        }
    }
}
