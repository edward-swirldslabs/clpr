// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpBytes;
import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpList;
import static org.hiero.clpr.relay.evm.common.ByteUtils.leftPad32;
import static org.hiero.clpr.relay.evm.common.EvmUtils.toSlotHex;
import static org.hiero.clpr.relay.evm.common.EvmUtils.wrapToUint256;
import static org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient.toBlockTag;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_ENDPOINT_MANIFEST_VERSION;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_RECEIVED_MSG_ID;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_RECEIVED_RUNNING_HASH;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_SENT_RUNNING_HASH;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CH_OFFSET_STATUS_AND_NEXT_MSG_ID;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.ENDPOINT_MANIFEST_COMMITMENT_SLOT;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.calculateChannelFieldStorageSlot;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.calculateMsgRunningHashStorageSlot;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import com.swirlds.logging.api.Logger;
import com.swirlds.logging.api.Loggers;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprEndpointManifest;
import org.hiero.clpr.relay.core.BundleBuildSupport;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.core.ManifestProofPolicy;
import org.hiero.clpr.relay.evm.common.BlockHeaderRlpCodec;
import org.hiero.clpr.relay.evm.common.ByteUtils;
import org.hiero.clpr.relay.evm.common.EvmUtils;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.EvmStorageMerkleProof;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.jspecify.annotations.Nullable;

/**
 * The parts of a QBFT bundle that do not depend on how the validator set is proven, shared by
 * {@link QbftBundleConstructor} (header mode) and {@link QbftContractModeBundleConstructor} (contract mode):
 * the channel-state slots to prove and their checks, the endpoint-manifest proof, the queue metadata, the
 * trust-anchor-id decoding and the steps around the channel read, and the RLP envelope around the
 * validator-source element.
 *
 * <p>Both verifiers read these the same way ({@code QbftVerifierBase._verifyStorageAndContent} in
 * {@code clpr-smart-contracts}), so a change to what they require is made here once.
 */
final class QbftChannelProofs {

    private static final Logger log = Loggers.getLogger(QbftChannelProofs.class);

    /** A channel proof the verifier would reject, with the reason. */
    static final class InvalidChannelProof extends Exception {
        InvalidChannelProof(final String message) {
            super(message);
        }
    }

    /** A trust anchor id is the 8-byte big-endian number of the block whose validator set the peer trusts. */
    private static final int ENCODED_TRUST_ANCHOR_ID_LENGTH = Long.BYTES;

    /**
     * A channel as read at the block a bundle is proven at, and that block's tag.
     *
     * @param authorityOnly the channel does not exist at that block, so {@code channel} is an empty placeholder
     *     and the bundle can only advance the peer's trust anchor (no messages, no endpoint manifest)
     */
    record ProvenChannel(ClprChannel channel, String tag, boolean authorityOnly) {}

    /** The local endpoint-manifest proof and the manifest preimage it commits to. */
    record ManifestProof(EvmStorageMerkleProof storageProof, Bytes preimage) {}

    private final Address clprServiceAddress;
    private final EvmJsonRpcClient rpcClient;
    private final ContractStateReader stateReader;

    QbftChannelProofs(
            final Address clprServiceAddress, final EvmJsonRpcClient rpcClient, final ContractStateReader stateReader) {
        this.clprServiceAddress = clprServiceAddress;
        this.rpcClient = rpcClient;
        this.stateReader = stateReader;
    }

    /**
     * Whether the proof must include the last included message's own running-hash slot.
     *
     * <p>When the bundle ends at the sender's latest message ({@code nextMessageId - 1}) the verifier infers
     * the last message from the proven channel slots: {@code sentRunningHash} authenticates it, so no separate
     * slot is needed. Only a bundle that stops short of that (truncated by {@code maxMessagesPerBundle})
     * proves the last message's running-hash slot, which is how the verifier locates where the bundle ends.
     */
    static boolean provesLastMessageSlot(
            final ClprChannel channel, final List<ContractStateReader.QueuedMessage> messagesToInclude) {
        if (messagesToInclude.isEmpty()) {
            return false;
        }
        final boolean endsAtLatestMessage =
                messagesToInclude.getLast().messageId().equals(BigInteger.valueOf(channel.nextMessageId() - 1));
        return !endsAtLatestMessage;
    }

    /**
     * Proves the channel-state slots (and, when needed, the last message's running hash) at {@code blockTag}
     * and checks the result the way the verifier will.
     *
     * @throws InvalidChannelProof if the node's proof is incomplete, or its values disagree with the queue we
     *     read, so the peer's verifier would reject the bundle
     */
    ProofResponse proveChannel(
            final ClprChannel channel,
            final List<ContractStateReader.QueuedMessage> messagesToInclude,
            final String blockTag)
            throws InvalidChannelProof {
        final boolean provesLastMessageSlot = provesLastMessageSlot(channel, messagesToInclude);
        final var slotsToProve = new ArrayList<BigInteger>(6);
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_STATUS_AND_NEXT_MSG_ID));
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_RECEIVED_MSG_ID));
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_SENT_RUNNING_HASH));
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_RECEIVED_RUNNING_HASH));
        slotsToProve.add(calculateChannelFieldStorageSlot(channel.channelId(), CH_OFFSET_ENDPOINT_MANIFEST_VERSION));
        if (provesLastMessageSlot) {
            slotsToProve.add(calculateMsgRunningHashStorageSlot(
                    channel.channelId(), messagesToInclude.getLast().messageId()));
        }

        final var slotsToProveHex =
                slotsToProve.stream().map(EvmUtils::toSlotHex).toArray(String[]::new);
        final var proofResp = rpcClient.ethGetProof(clprServiceAddress.toHexString(), slotsToProveHex, blockTag);

        if (proofResp.accountProof().isEmpty()) {
            throw new InvalidChannelProof("Account proof is empty.");
        }
        if (proofResp.storageProof().size() != slotsToProve.size()) {
            throw new InvalidChannelProof(String.format(
                    "Storage proof is missing some slots (expected %s, but got %s).",
                    slotsToProve.size(), proofResp.storageProof().size()));
        }
        if (proofResp.storageProof().stream().anyMatch(e -> e.proof().isEmpty())) {
            throw new InvalidChannelProof("Some storage proofs are empty.");
        }

        if (provesLastMessageSlot) {
            final var lastMessage = messagesToInclude.getLast();
            final var lastMessageRunningHashSlotBytes = leftPad32(ByteUtils.fromPrefixedHex(
                    toSlotHex(calculateMsgRunningHashStorageSlot(channel.channelId(), lastMessage.messageId()))));
            final var lastMessageRunningHashProof = proofResp.storageProof().stream()
                    .filter(e -> leftPad32(e.key()).equals(lastMessageRunningHashSlotBytes))
                    .findFirst();
            if (lastMessageRunningHashProof.isEmpty()) {
                throw new InvalidChannelProof("Last message's runningHashAfterProcessing proof is missing.");
            }
            final var provenValue = leftPad32(lastMessageRunningHashProof.get().value());
            final var expectedValue = leftPad32(lastMessage.value().runningHashAfterProcessing());
            if (!provenValue.equals(expectedValue)) {
                throw new InvalidChannelProof(String.format(
                        "Last message's runningHashAfterProcessing proof value does not match expected value"
                                + " (expected %s, but proof contains %s).",
                        expectedValue.toHex(), provenValue.toHex()));
            }
        } else if (!messagesToInclude.isEmpty()) {
            // The bundle ends at the sender's latest message, so the verifier takes sentRunningHash as the last
            // message's running hash. Check that here: a mismatch means our queue read and the channel slot
            // disagree, and the peer's verifier would reject the bundle.
            final var sentRunningHash = leftPad32(channel.sentRunningHash());
            final var lastMessageRunningHash =
                    leftPad32(messagesToInclude.getLast().value().runningHashAfterProcessing());
            if (!sentRunningHash.equals(lastMessageRunningHash)) {
                throw new InvalidChannelProof(String.format(
                        "Channel sentRunningHash does not match the last message's runningHashAfterProcessing"
                                + " (sentRunningHash %s, last message %s).",
                        sentRunningHash.toHex(), lastMessageRunningHash.toHex()));
            }
        }
        return proofResp;
    }

    /**
     * The local endpoint-manifest proof, when one is due. {@link ManifestProofPolicy} decides (spec §4.2 Step
     * 1b), gated on the version the peer's request reports holding of our manifest. A failure to fetch the proof
     * is logged and yields none, so the rest of the bundle still goes out.
     */
    Optional<ManifestProof> manifestProof(
            final Bytes channelId, final long peerManifestVersion, final String blockTag) {
        final Optional<ClprEndpointManifest> manifestDue =
                ManifestProofPolicy.manifestToAttach(stateReader, peerManifestVersion, blockTag);
        if (manifestDue.isEmpty()) {
            return Optional.empty();
        }
        final ClprEndpointManifest manifest = manifestDue.get();
        try {
            final var manifestProofResp = rpcClient.ethGetProof(
                    clprServiceAddress.toHexString(),
                    new String[] {toSlotHex(wrapToUint256(ENDPOINT_MANIFEST_COMMITMENT_SLOT))},
                    blockTag);
            if (!manifestProofResp.storageProof().isEmpty()
                    && !manifestProofResp.storageProof().get(0).proof().isEmpty()) {
                final var manifestSp = manifestProofResp.storageProof().get(0);
                return Optional.of(new ManifestProof(
                        new EvmStorageMerkleProof(manifestSp.key(), manifestSp.proof()),
                        ClprEndpointManifest.PROTOBUF.toBytes(manifest)));
            }
        } catch (final Exception e) {
            log.warn(
                    "manifest proof unavailable for channel {} (localVersion={}): {}",
                    channelId.toHex(),
                    manifest.version(),
                    e.getMessage());
        }
        return Optional.empty();
    }

    /** The node's storage proof entries as the bundle's storage-proof items. */
    static List<EvmStorageMerkleProof> storageProofs(final ProofResponse proofResp) {
        return proofResp.storageProof().stream()
                .map(e -> new EvmStorageMerkleProof(e.key(), e.proof()))
                .toList();
    }

    /** The anchor block number from a trust anchor id (8 bytes, big-endian), or empty if it is not one. */
    static Optional<Long> decodeAnchorBlock(final Bytes trustAnchorId) {
        if (trustAnchorId.length() != ENCODED_TRUST_ANCHOR_ID_LENGTH) {
            return Optional.empty();
        }
        try {
            return Optional.of(new BigInteger(1, trustAnchorId.toByteArray()).longValueExact());
        } catch (final ArithmeticException e) {
            return Optional.empty();
        }
    }

    /**
     * Logs why nothing is sent when the request's trust anchor id is not a block number. An empty id is a normal
     * state: the peer has no trust anchor installed yet (the contract requires the anchor and its id to be both
     * set or both empty), so there is nothing its verifier could check a bundle against. Any other id is a
     * malformed one, which a QBFT peer never sends.
     */
    static void logUndecodableAnchor(final Bytes channelId, final Bytes trustAnchorId) {
        if (trustAnchorId.length() == 0) {
            log.debug(
                    "Channel {}: the peer has no trust anchor id yet; nothing to prove until it has one.",
                    channelId.toHex());
        } else {
            log.warn(
                    "Channel {}: the peer's trust anchor id ({} bytes) is not a block number (expected {} bytes,"
                            + " big-endian); sending nothing.",
                    channelId.toHex(),
                    trustAnchorId.length(),
                    ENCODED_TRUST_ANCHOR_ID_LENGTH);
        }
    }

    /**
     * Logs why nothing is sent when the peer's anchor is not before the head. An anchor equal to the head is
     * the normal state right after a bundle lands, before the next block is sealed. Only an anchor
     * <em>ahead</em> of the head is suspicious: the node this relay reads from is behind the chain the peer saw.
     */
    static void logAnchorNotBeforeHead(final Bytes channelId, final long anchor, final long head) {
        if (anchor == head) {
            log.debug(
                    "Channel {}: peer's trust anchor is the current block {}; waiting for the next block (the"
                            + " verifier needs the current block strictly after the anchor).",
                    channelId.toHex(),
                    head);
        } else {
            log.warn(
                    "Channel {}: the peer's trust anchor is block {}, but our JSON RPC says the current block is {}."
                            + " The verifier requires the current block to be strictly after the anchor. Either our"
                            + " JSON RPC node is lagging behind the chain the peer saw, or the peer's anchor comes"
                            + " from a different chain (e.g. a re-genesised testnet); if the anchor stays ahead of"
                            + " the head, suspect the latter.",
                    channelId.toHex(),
                    anchor,
                    head);
        }
    }

    /**
     * The channel at the block the bundle is proven at. That is the head, whose state {@code atHead} was read
     * at, unless a hop cap truncated the catch-up: then the bundle is proven at an earlier block, so the channel
     * state (and the messages and every proof after it) is read there, because the verifier checks them against
     * that block's state root.
     *
     * @return the channel and its block tag; an authority-only placeholder when the channel does not exist at that
     *     block; empty when it exists there but is still pending
     */
    Optional<ProvenChannel> channelAtProvenBlock(
            final Bytes channelId,
            final ClprChannel atHead,
            final String headTag,
            final long headBlock,
            final long provenBlock) {
        if (provenBlock == headBlock) {
            return Optional.of(new ProvenChannel(atHead, headTag, false));
        }
        final String provenTag = toBlockTag(provenBlock);
        final var atProvenBlock = stateReader.readChannelState(channelId, provenTag);
        if (atProvenBlock.isEmpty()) {
            // The channel was opened after the catch-up block. The proof of its (zeroed) slots at that block
            // still verifies, and all-zero queue metadata with a new trust anchor is an authority-only result:
            // the Service moves the peer's anchor and nothing else. Sending nothing would truncate at this same
            // block every cycle and never advance the peer.
            log.info(
                    "Channel {} does not exist at catch-up block {}; sending the hops alone to advance the peer's"
                            + " trust anchor.",
                    channelId.toHex(),
                    provenTag);
            return Optional.of(new ProvenChannel(
                    ClprChannel.newBuilder().channelId(channelId).build(), provenTag, true));
        }
        if (ClprChannelStatus.PENDING.equals(atProvenBlock.get().status())) {
            log.warn(
                    "Channel {} has no active state at catch-up block {}; sending nothing this cycle.",
                    channelId.toHex(),
                    provenTag);
            return Optional.empty();
        }
        return Optional.of(new ProvenChannel(atProvenBlock.get(), provenTag, false));
    }

    /** Sender-side trim: the messages from the id the peer asked for, up to what the channel has sent. */
    List<ContractStateReader.QueuedMessage> pendingMessages(
            final Bytes channelId, final long peerReceivedMessageId, final ProvenChannel proven) {
        return BundleBuildSupport.pendingMessages(
                stateReader, channelId, proven.channel(), peerReceivedMessageId, proven.tag());
    }

    /** Logs a channel proof the relay could not build; {@code mode} names the QBFT validator-selection mode. */
    static void logBundleCreationError(
            final String mode,
            final Bytes channelId,
            final ContractStateReader.@Nullable QueuedMessage lastMessage,
            final String extraInfo) {
        log.error(
                "[QBFT {}] Failed to create a proof for channel ID {} and last message ID {}. {}",
                mode,
                channelId.toHex(),
                lastMessage != null ? lastMessage.messageId() : "<ack-only>",
                extraInfo);
    }

    /**
     * Whether the assembled bundle fits {@code maxBundleSize}. A bundle over it is not emitted: a peer submitting
     * it would risk a gas/size blowup.
     *
     * @param mode the QBFT validator-selection mode, for the log
     * @param detail what else to say about the oversized bundle (such as its hops), or empty
     */
    static boolean fitsMaxBundleSize(
            final String mode,
            final Bytes channelId,
            final Bytes bundle,
            final long maxBundleSize,
            final String detail) {
        if (bundle.length() <= maxBundleSize) {
            return true;
        }
        log.warn(
                "[QBFT {}] Assembled bundle proof for channel {} is {} bytes{}, over the configured maxBundleSize of"
                        + " {} bytes; not emitting it (a peer submitting it would risk a gas/size blowup). Lower"
                        + " maxMessagesPerBundle or raise maxBundleSize.",
                mode,
                channelId.toHex(),
                bundle.length(),
                detail,
                maxBundleSize);
        return false;
    }

    /**
     * The top-level RLP tuple both verifiers read: {@code [currentBlockHeader, validatorSource, accountProof,
     * storageProof, bundleContent, manifestProof?, manifestPreimage?]}, five elements, or seven when the
     * bundle updates the peer's view of our endpoint manifest. Only {@code validatorSource} differs by mode,
     * so the caller encodes it. The manifest proof is entry-wrapped ({@code [slotKey, [nodes]]}), the shape
     * the verifier's {@code verifyProvenSlots} expects.
     */
    static byte[] encodeEnvelope(
            final BlockHeader currentBlockHeader,
            final byte[] validatorSourceElem,
            final List<Bytes> accountProof,
            final List<EvmStorageMerkleProof> storageProofs,
            final Bytes serializedBundleContent,
            @Nullable final EvmStorageMerkleProof manifestStorageProof,
            @Nullable final Bytes serializedEndpointManifest) {
        final byte[] blockHeaderElem = BlockHeaderRlpCodec.encodeRlpBytes(currentBlockHeader);
        final byte[] accountProofElem = rlpList(
                accountProof.stream().map(b -> rlpBytes(b.toByteArray())).toArray(byte[][]::new));
        final byte[] storageProofsElem = rlpList(
                storageProofs.stream().map(EvmStorageMerkleProof::encodeRlp).toArray(byte[][]::new));
        final byte[] contentElem = rlpBytes(serializedBundleContent.toByteArray());

        if (manifestStorageProof != null && serializedEndpointManifest != null) {
            return rlpList(
                    blockHeaderElem,
                    validatorSourceElem,
                    accountProofElem,
                    storageProofsElem,
                    contentElem,
                    rlpList(manifestStorageProof.encodeRlp()),
                    rlpBytes(serializedEndpointManifest.toByteArray()));
        }
        return rlpList(blockHeaderElem, validatorSourceElem, accountProofElem, storageProofsElem, contentElem);
    }
}
