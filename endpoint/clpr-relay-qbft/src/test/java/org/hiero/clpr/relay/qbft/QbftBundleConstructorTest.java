// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hiero.clpr.relay.evm.common.ByteUtils.ZERO_HASH;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.NavigableMap;
import java.util.Optional;
import java.util.TreeMap;
import org.hiero.clpr.BundleRequest;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprEndpointManifest;
import org.hiero.clpr.ClprLedgerConfiguration;
import org.hiero.clpr.ClprMessagePayload;
import org.hiero.clpr.ClprMessageValue;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.ByteUtils;
import org.hiero.clpr.relay.evm.common.EvmUtils;
import org.hiero.clpr.relay.evm.common.RlpReader;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout;
import org.hiero.clpr.relay.evm.common.testfixtures.TestEvmJsonRpcClient;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Tests {@link QbftBundleConstructor}: anchor handling, hop discovery and payload shape. */
class QbftBundleConstructorTest {

    static final Bytes CHANNEL_ID = Bytes.wrap(new byte[32]);
    static final Address A = addr(0xa1);
    static final Address B = addr(0xb2);
    static final Address C = addr(0xc3);
    static final Address D = addr(0xd4);
    static final Address E = addr(0xe5);
    static final Address F = addr(0xf6);
    static final Address G = addr(0x07);

    private static Address addr(final int n) {
        return Address.fromHexString("0x" + String.format("%02x", n).repeat(20));
    }

    /**
     * A JSON-RPC stub whose block headers list the validator set that is effective at each block, the way a
     * Besu header-mode chain does: the set is read from each header's own {@code extraData}.
     */
    private static class StubRpcClient extends TestEvmJsonRpcClient {
        private final NavigableMap<Long, List<Address>> setsByEffectiveBlock = new TreeMap<>();

        /** The block number a symbolic tag (the commitment-level head read) resolves to. */
        long head;

        int headerCalls;
        int proofCallCount;

        /** When set, every header's {@code extraData} is this value instead of a validator list. */
        Bytes forcedExtraData;

        void setEffectiveFrom(final long blockNumber, final List<Address> members) {
            setsByEffectiveBlock.put(blockNumber, members);
        }

        @Override
        public BlockHeader ethGetBlockHeaderByNumber(final String blockTag) {
            headerCalls++;
            final long number = blockTag.startsWith("0x") ? Long.decode(blockTag) : head;
            return blockHeaderAtNumber(number);
        }

        /** Proven values by requested slot key; any other slot proves {@code 0xCAFE}. */
        final Map<String, Bytes> slotValues = new HashMap<>();

        String[] lastProofStorageKeys;
        String lastProofBlockTag;

        @Override
        public ProofResponse ethGetProof(final String address, final String[] storageKeys, final String blockTag) {
            proofCallCount++;
            lastProofStorageKeys = storageKeys;
            lastProofBlockTag = blockTag;
            final var entries = new ArrayList<ProofResponse.StorageProofEntry>(storageKeys.length);
            for (final String key : storageKeys) {
                entries.add(new ProofResponse.StorageProofEntry(
                        ByteUtils.fromPrefixedHex(key),
                        slotValues.getOrDefault(key, ByteUtils.fromPrefixedHex("0xCAFE")),
                        List.of(ByteUtils.fromPrefixedHex("0xf8518080"))));
            }
            return new ProofResponse(List.of(ByteUtils.fromPrefixedHex("0xf8518080")), entries);
        }

        private BlockHeader blockHeaderAtNumber(final long number) {
            final Bytes extraData;
            if (forcedExtraData != null) {
                extraData = forcedExtraData;
            } else {
                final var floor = setsByEffectiveBlock.floorEntry(number);
                if (floor == null) {
                    throw new IllegalStateException("no validator set known at or before block " + number);
                }
                extraData = extraDataListing(floor.getValue());
            }
            return new BlockHeader(
                    ZERO_HASH,
                    ZERO_HASH,
                    Address.ZERO,
                    ZERO_HASH,
                    ZERO_HASH,
                    ZERO_HASH,
                    ZERO_HASH,
                    BigInteger.ZERO,
                    BigInteger.valueOf(number),
                    BigInteger.ZERO,
                    BigInteger.ZERO,
                    BigInteger.ZERO,
                    extraData,
                    ZERO_HASH,
                    ZERO_HASH,
                    BigInteger.ZERO,
                    ZERO_HASH,
                    BigInteger.ZERO,
                    BigInteger.ZERO,
                    ZERO_HASH,
                    ZERO_HASH,
                    null, // blockAccessListHash (EIP-7928) — pre-Amsterdam test header
                    null, // slotNumber (EIP-7732) — pre-Amsterdam test header
                    ZERO_HASH);
        }
    }

    /** {@code RLP([vanity, validators, vote, round, committedSeals])} listing {@code members}. */
    private static Bytes extraDataListing(final List<Address> members) {
        return Bytes.wrap(AbiCodec.rlpList(
                AbiCodec.rlpBytes(new byte[32]),
                AbiCodec.rlpList(
                        members.stream().map(a -> AbiCodec.rlpBytes(a.value())).toArray(byte[][]::new)),
                AbiCodec.rlpBytes(new byte[0]),
                AbiCodec.rlpBytes(new byte[0]),
                AbiCodec.rlpList(AbiCodec.rlpBytes(new byte[65]))));
    }

    /** A {@link ContractStateReader} returning a fixed channel and no queued messages. */
    private static final class StubStateReader implements ContractStateReader {
        Optional<ClprChannel> channel = Optional.empty();
        List<QueuedMessage> queued = List.of();

        /** Per-tag override of {@link #channel}, for a channel that has no state at an earlier block. */
        final Map<String, Optional<ClprChannel>> channelAtTag = new HashMap<>();

        final List<String> channelReadTags = new ArrayList<>();
        final List<String> queuedReadTags = new ArrayList<>();

        /** The local endpoint manifest served to the manifest-proof policy. */
        ClprEndpointManifest manifest = ClprEndpointManifest.DEFAULT;

        @Override
        public ClprEndpointManifest readEndpointManifest(final String blockTag) {
            return manifest;
        }

        @Override
        public Optional<ClprChannel> readChannelState(final Bytes id, final String blockTag) {
            channelReadTags.add(blockTag);
            return channelAtTag.getOrDefault(blockTag, channel);
        }

        @Override
        public List<QueuedMessage> readQueuedMessages(
                final Bytes id, final long fromId, final long toId, final String blockTag) {
            queuedReadTags.add(blockTag);
            return queued.stream()
                    .filter(m -> m.messageId().longValueExact() >= fromId
                            && m.messageId().longValueExact() < toId)
                    .toList();
        }

        @Override
        public ClprLedgerConfiguration readLedgerConfiguration(final CommitmentLevel commitmentLevel) {
            return ClprLedgerConfiguration.DEFAULT;
        }
    }

    StubRpcClient rpcClient;
    StubStateReader stateReader;
    QbftBundleConstructor constructor;

    @BeforeEach
    void setUp() {
        rpcClient = new StubRpcClient();
        stateReader = new StubStateReader();
        constructor = newConstructor(QbftBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE);
    }

    private QbftBundleConstructor newConstructor(final long maxBundleSize) {
        return newConstructor(10, maxBundleSize);
    }

    private QbftBundleConstructor newConstructor(final int maxMessagesPerBundle, final long maxBundleSize) {
        return newConstructor(maxMessagesPerBundle, QbftBundleConstructor.DEFAULT_MAX_HOPS_PER_BUNDLE, maxBundleSize);
    }

    private QbftBundleConstructor newConstructorWithMaxHops(final int maxHopsPerBundle) {
        return newConstructor(10, maxHopsPerBundle, QbftBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE);
    }

    private QbftBundleConstructor newConstructor(
            final int maxMessagesPerBundle, final int maxHopsPerBundle, final long maxBundleSize) {
        return new QbftBundleConstructor(
                Address.fromHexString("0x" + "cc".repeat(20)),
                new QbftBundleLimits(maxMessagesPerBundle, maxHopsPerBundle, maxBundleSize),
                rpcClient,
                stateReader,
                CommitmentLevel.LATEST);
    }

    private static Bytes anchorId(final long blockNumber) {
        return Bytes.wrap(ByteBuffer.allocate(Long.BYTES).putLong(blockNumber).array());
    }

    /** An ACTIVE channel with nothing queued but an inbound message to acknowledge. */
    private static ClprChannel ackingChannel() {
        return ClprChannel.newBuilder()
                .channelId(CHANNEL_ID)
                .nextMessageId(1L)
                .sentRunningHash(Bytes.wrap(new byte[32]))
                .receivedMessageId(1L)
                .receivedRunningHash(Bytes.wrap(new byte[32]))
                .status(ClprChannelStatus.ACTIVE)
                .build();
    }

    /** An ACTIVE channel with nothing to send or acknowledge: only a hop could justify a bundle. */
    private static ClprChannel idleChannel() {
        return ClprChannel.newBuilder()
                .channelId(CHANNEL_ID)
                .nextMessageId(1L)
                .sentRunningHash(Bytes.wrap(new byte[32]))
                .receivedMessageId(0L)
                .receivedRunningHash(Bytes.wrap(new byte[32]))
                .status(ClprChannelStatus.ACTIVE)
                .build();
    }

    private Bytes bundleAt(final long head, final Bytes remoteAnchorId) {
        return bundleAt(head, ackingChannel(), remoteAnchorId);
    }

    private Bytes bundleAt(final long head, final ClprChannel channel, final Bytes remoteAnchorId) {
        rpcClient.head = head;
        stateReader.channel = Optional.of(channel);
        final var request = BundleRequest.newBuilder()
                .currentReceivedMessageId(0L)
                .currentTrustAnchorId(remoteAnchorId)
                .currentEndpointManifestVersion(0L)
                .build();
        return constructor.createBundle(CHANNEL_ID, request).bundlePayload();
    }

    /** The local manifest at version 5 with a service address: one a peer holding an older version is owed. */
    private static ClprEndpointManifest manifestAtVersion5() {
        return ClprEndpointManifest.newBuilder()
                .version(5L)
                .serviceAddress(Bytes.wrap(new byte[20]))
                .build();
    }

    private Bytes bundleForPeerHoldingManifestVersion(final long peerVersion) {
        rpcClient.head = 100;
        stateReader.channel = Optional.of(ackingChannel());
        final var request = BundleRequest.newBuilder()
                .currentReceivedMessageId(0L)
                .currentTrustAnchorId(anchorId(0))
                .currentEndpointManifestVersion(peerVersion)
                .build();
        return constructor.createBundle(CHANNEL_ID, request).bundlePayload();
    }

    // ── RLP field decoding helpers ──────────────────────────────────────────────

    private static List<Bytes> validatorSourceItems(final Bytes proofBytes) {
        return RlpReader.splitList(RlpReader.splitList(proofBytes).get(1));
    }

    private static List<Address> trustedSet(final Bytes proofBytes) {
        return RlpReader.splitList(validatorSourceItems(proofBytes).get(0)).stream()
                .map(item -> new Address(RlpReader.bytesValue(item).toByteArray()))
                .toList();
    }

    private static List<Bytes> hopItems(final Bytes proofBytes) {
        return RlpReader.splitList(validatorSourceItems(proofBytes).get(1));
    }

    private static List<Long> hopBlockNumbers(final Bytes proofBytes) {
        return hopItems(proofBytes).stream()
                .map(QbftBundleConstructorTest::headerBlockNumber)
                .toList();
    }

    /** The block number of the bundle's current header (proof field 0). */
    private static long provenBlockNumber(final Bytes proofBytes) {
        return headerBlockNumber(RlpReader.splitList(proofBytes).get(0));
    }

    private static long headerBlockNumber(final Bytes headerRaw) {
        final var fields = RlpReader.splitList(headerRaw);
        return new BigInteger(1, RlpReader.bytesValue(fields.get(8)).toByteArray()).longValueExact();
    }

    // ── anchor handling ───────────────────────────────────────────────────────────

    @Test
    void anchorEqualToCurrentBlockIsSkippedEntirely() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));

        final Bytes payload = bundleAt(100, anchorId(100));

        // The verifier requires the current block strictly after the anchor block (CurrentHeaderBehindWalk).
        // This is the normal state right after a bundle lands, so it is decided before any channel or proof read.
        assertThat(payload).isEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.proofCallCount).isZero();
        assertThat(stateReader.channelReadTags).isEmpty();
    }

    @Test
    void anchorAfterCurrentBlockIsSkipped() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));

        assertThat(bundleAt(100, anchorId(150))).isEqualTo(Bytes.EMPTY);
    }

    @Test
    void anAnchorThatIsNotABlockNumberSendsNothing() {
        // The channel is ready to send (it owes an ACK), so an empty bundle can only come from the anchor check.
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        final List<Bytes> notBlockNumbers = List.of(
                Bytes.EMPTY, // the peer has no trust anchor installed yet
                Bytes.wrap(new byte[7]),
                Bytes.wrap(new byte[9]),
                Bytes.wrap(new byte[32]),
                Bytes.wrap(new byte[] {-1, -1, -1, -1, -1, -1, -1, -1})); // 8 bytes, but above Long.MAX_VALUE

        for (final Bytes anchor : notBlockNumbers) {
            assertThat(bundleAt(100, anchor)).as("anchor %s", anchor).isEqualTo(Bytes.EMPTY);
        }
        assertThat(bundleAt(100, anchorId(0))).isNotEqualTo(Bytes.EMPTY);
    }

    // ── trusted set and the 0xc0 shortcut ───────────────────────────────────────

    @Test
    void unchangedSetOmitsTheTrustedListWithTheEmptyListShortcut() {
        rpcClient.setEffectiveFrom(0, List.of(C, A, B));

        final Bytes payload = bundleAt(100, anchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopItems(payload)).isEmpty();
        assertThat(trustedSet(payload)).isEmpty();
        // The raw RLP item really is the one-byte empty list the verifier looks for.
        assertThat(validatorSourceItems(payload).get(0)).isEqualTo(Bytes.wrap(new byte[] {(byte) 0xc0}));
    }

    @Test
    void singleChangeBeforeCurrentNeedsNoHopAndSendsTheAnchorsSet() {
        // One member added mid-range: the verifier lets the current block itself move the set by one
        // member, so no hop is needed, but the trusted list must now be sent in full.
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(50, List.of(A, B, C, D));

        final Bytes payload = bundleAt(100, anchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopItems(payload)).isEmpty();
        assertThat(trustedSet(payload)).containsExactly(A, B, C);
    }

    @Test
    void trustedSetIsTheAnchorBlocksSetSortedAscending() {
        rpcClient.setEffectiveFrom(0, List.of(C, A, B));
        rpcClient.setEffectiveFrom(50, List.of(C, A, B, D));

        assertThat(trustedSet(bundleAt(100, anchorId(0)))).containsExactly(A, B, C);
    }

    // ── hop discovery ─────────────────────────────────────────────────────────────

    @Test
    void twoChangesNeedOneHopAtTheFirstChangeBlock() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(50, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(70, List.of(A, B, C, D, E));

        final Bytes payload = bundleAt(100, anchorId(0));

        assertThat(hopBlockNumbers(payload)).containsExactly(50L);
        assertThat(trustedSet(payload)).containsExactly(A, B, C);
    }

    @Test
    void threeChangesNeedTwoHopsInAscendingOrder() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(30, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(60, List.of(A, B, C, D, E));
        rpcClient.setEffectiveFrom(90, List.of(A, B, C, D, E, F));

        assertThat(hopBlockNumbers(bundleAt(100, anchorId(0)))).containsExactly(30L, 60L);
    }

    @Test
    void changeAtCurrentMinusOneIsAHopAndChangeAtCurrentIsNot() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(99, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(100, List.of(A, B, C, D, E));

        // Two members differ at the current block; the first change (99) is the hop and the change at the
        // current block is left to the verifier's check of the current header.
        assertThat(hopBlockNumbers(bundleAt(100, anchorId(0)))).containsExactly(99L);
    }

    @Test
    void removalsAreFoundLikeAdditions() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C, D, E));
        rpcClient.setEffectiveFrom(40, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(80, List.of(A, B, C));

        assertThat(hopBlockNumbers(bundleAt(100, anchorId(0)))).containsExactly(40L);
    }

    @Test
    void rotationUndoneBeforeCurrentNeedsNoHops() {
        // C leaves at 40 and returns at 60: the set at the current block equals the anchor's, so the
        // verifier needs nothing, and the 0xc0 shortcut applies.
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(40, List.of(A, B));
        rpcClient.setEffectiveFrom(60, List.of(A, B, C));

        final Bytes payload = bundleAt(100, anchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopItems(payload)).isEmpty();
        assertThat(trustedSet(payload)).isEmpty();
    }

    @Test
    void locatesTheHopWithLogarithmicHeaderReads() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(777_777, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(900_000, List.of(A, B, C, D, E));

        final Bytes payload = bundleAt(1_000_000, anchorId(0));

        assertThat(hopBlockNumbers(payload)).containsExactly(777_777L);
        // head + anchor + current + about 2 * log2(1e6) bisection probes, never a linear scan.
        assertThat(rpcClient.headerCalls).isLessThan(60);
    }

    @Test
    void readsEachBlocksHeaderAtMostOncePerBundle() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(30, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(60, List.of(A, B, C, D, E));
        rpcClient.setEffectiveFrom(90, List.of(A, B, C, D, E, F));

        bundleAt(100, anchorId(0));

        // 1 head read in createBundle, then the cache serves every repeated block in the hop search.
        // Distinct blocks touched: anchor, current, and the bisection midpoints. A loose upper bound keeps
        // the test stable while still catching an uncached implementation.
        assertThat(rpcClient.headerCalls).isLessThan(40);
    }

    // ── when a bundle is built ────────────────────────────────────────────────────

    @Test
    void hopsAloneJustifyABundleForAnOtherwiseIdleChannel() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(50, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(70, List.of(A, B, C, D, E));

        final Bytes payload = bundleAt(100, idleChannel(), anchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopBlockNumbers(payload)).containsExactly(50L);
    }

    @Test
    void pendingOrUnknownChannelSkipsBundle() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));

        final Bytes pending = bundleAt(
                100,
                ackingChannel().copyBuilder().status(ClprChannelStatus.PENDING).build(),
                anchorId(0));
        stateReader.channel = Optional.empty();
        final var request =
                BundleRequest.newBuilder().currentTrustAnchorId(anchorId(0)).build();
        final Bytes unknown = constructor.createBundle(CHANNEL_ID, request).bundlePayload();

        assertThat(pending).isEqualTo(Bytes.EMPTY);
        assertThat(unknown).isEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.proofCallCount).isZero();
    }

    @Test
    void ackOnlyBundleProvesFiveChannelSlots() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));

        final Bytes payload = bundleAt(100, anchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.lastProofStorageKeys).hasSize(5);
        assertThat(new QbftProofCodec(CHANNEL_ID).decodeBundle(payload).messages())
                .isEmpty();
    }

    @Test
    void aClosingOrDrainedChannelIsSentEvenWithNothingElseToCarry() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));

        for (final var status : List.of(ClprChannelStatus.CLOSING, ClprChannelStatus.DRAINED)) {
            final Bytes payload =
                    bundleAt(100, idleChannel().copyBuilder().status(status).build(), anchorId(0));

            assertThat(payload).as("status %s", status).isNotEqualTo(Bytes.EMPTY);
            assertThat(hopItems(payload)).isEmpty();
        }
    }

    @Test
    void aManifestNewerThanThePeersRidesAlongAsTheSixthAndSeventhFields() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        stateReader.manifest = manifestAtVersion5();

        final Bytes payload = bundleForPeerHoldingManifestVersion(4L);

        final var fields = RlpReader.splitList(payload);
        assertThat(fields).hasSize(7);

        // The manifest proof is entry-wrapped, [[slotKey, [nodes]]], the shape the verifier's verifyProvenSlots
        // reads, and not a flat list of node strings.
        final var manifestEntries = RlpReader.splitList(fields.get(5));
        assertThat(manifestEntries).hasSize(1);
        final var manifestEntry = RlpReader.splitList(manifestEntries.get(0));
        assertThat(manifestEntry).hasSize(2);
        assertThat(RlpReader.bytesValue(manifestEntry.get(0)).length()).isEqualTo(32);
        assertThat(manifestEntry.get(1).getByte(0) & 0xFF).isGreaterThanOrEqualTo(0xC0);
        assertThat(RlpReader.bytesValue(fields.get(6)))
                .isEqualTo(ClprEndpointManifest.PROTOBUF.toBytes(manifestAtVersion5()));
    }

    @Test
    void noManifestIsSentToAPeerThatAlreadyHoldsTheCurrentOne() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        stateReader.manifest = manifestAtVersion5();

        assertThat(RlpReader.splitList(bundleForPeerHoldingManifestVersion(5L))).hasSize(5);
    }

    @Test
    void noManifestIsSentWhileItHasNoServiceAddress() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        stateReader.manifest = ClprEndpointManifest.newBuilder().version(5L).build();

        assertThat(RlpReader.splitList(bundleForPeerHoldingManifestVersion(0L))).hasSize(5);
    }

    @Test
    void aTruncatedWalkReadsTheQueuedMessagesAtTheBlockItProves() {
        fourChangeBlocks();
        constructor = newConstructorWithMaxHops(2);
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));

        final Bytes payload = bundleAt(100, sendingChannel(4, 0x33), anchorId(0));

        assertThat(provenBlockNumber(payload)).isEqualTo(70L);
        // The messages are read where the proof is made (block 70, 0x46), not at the head (0x64).
        assertThat(stateReader.queuedReadTags).containsExactly("0x46");
    }

    @Test
    void aBundleWithHopsDecodesWithQbftProofCodec() {
        // Header mode's field 1 is [trustedSet, hops[]]; QbftProofCodec passes it through opaquely, so the
        // receiving relay decodes a bundle carrying a hop with the same codec.
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(50, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(70, List.of(A, B, C, D, E));
        final ClprChannel channel = ackingChannel();

        final Bytes payload = bundleAt(100, channel, anchorId(0));

        assertThat(hopBlockNumbers(payload)).containsExactly(50L);
        final var codec = new QbftProofCodec(CHANNEL_ID);
        final var parsed = codec.decodeBundle(payload);
        assertThat(parsed.metadata().nextMessageId()).isEqualTo(channel.nextMessageId());
        assertThat(parsed.metadata().receivedMessageId()).isEqualTo(channel.receivedMessageId());
        assertThat(parsed.metadata().status()).isEqualTo(channel.status());
        assertThat(parsed.messages()).isEmpty();
        // Nothing to trim: the bundle is submitted byte-identical, hop included.
        assertThat(codec.parseBundle(payload, 0L).rawBundleBytes()).isEqualTo(payload);
    }

    @Test
    void nothingToSendProducesNoBundle() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));

        assertThat(bundleAt(100, idleChannel(), anchorId(0))).isEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.proofCallCount).isZero();
    }

    @Test
    void closedRemoteStatusProducesNoBundle() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.head = 100;
        stateReader.channel = Optional.of(ackingChannel());
        final var request = BundleRequest.newBuilder()
                .currentStatus(ClprChannelStatus.CLOSED)
                .currentTrustAnchorId(anchorId(0))
                .build();

        assertThat(constructor.createBundle(CHANNEL_ID, request).bundlePayload())
                .isEqualTo(Bytes.EMPTY);
    }

    // ── payload shape ─────────────────────────────────────────────────────────────

    @Test
    void payloadIsTheFiveFieldTupleWithATwoItemValidatorSource() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));

        final Bytes payload = bundleAt(100, anchorId(0));

        final var outer = RlpReader.splitList(payload);
        assertThat(outer).hasSize(5);
        assertThat(headerBlockNumber(outer.get(0))).isEqualTo(100L);
        // [trustedSet, hops]: exactly two items, the shape QbftHeaderModeVerifier requires.
        assertThat(validatorSourceItems(payload)).hasSize(2);
    }

    @Test
    void hopsAreBareHeadersNotWrappedProofs() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(50, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(70, List.of(A, B, C, D, E));

        final Bytes payload = bundleAt(100, anchorId(0));

        // Unlike contract mode ([header, contractProof]), a header-mode hop is the header list itself,
        // with the full Prague field count the codec rebuilds (21 fields).
        assertThat(RlpReader.splitList(hopItems(payload).get(0))).hasSize(21);
    }

    // ── capped catch-up ─────────────────────────────────────────────────────────────

    /** Change blocks at 30, 50, 70 and 90, each adding one validator to {A, B, C}. */
    private void fourChangeBlocks() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(30, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(50, List.of(A, B, C, D, E));
        rpcClient.setEffectiveFrom(70, List.of(A, B, C, D, E, F));
        rpcClient.setEffectiveFrom(90, List.of(A, B, C, D, E, F, G));
    }

    @Test
    void walkTruncatedAtTheHopCapIsProvenAtTheNextChangeBlock() {
        fourChangeBlocks();
        constructor = newConstructorWithMaxHops(2);

        final Bytes payload = bundleAt(100, anchorId(0));

        // Two hops, then block 70 as the current header: its set differs from the set after the last hop
        // ({A..E}) by exactly one member, which the verifier allows of the current block.
        assertThat(hopBlockNumbers(payload)).containsExactly(30L, 50L);
        assertThat(provenBlockNumber(payload)).isEqualTo(70L);
        assertThat(trustedSet(payload)).containsExactly(A, B, C);
        // Every proof is read at the block the bundle is proven at, not at the head.
        assertThat(rpcClient.lastProofBlockTag).isEqualTo("0x46");
        assertThat(stateReader.channelReadTags).containsExactly("0x64", "0x46");
    }

    @Test
    void theNextBundleAfterATruncatedOneContinuesFromTheMovedAnchor() {
        fourChangeBlocks();
        constructor = newConstructorWithMaxHops(2);

        // The peer's anchor moved to block 70, where its set became {A..F}: one change from the head's set.
        final Bytes payload = bundleAt(100, anchorId(70));

        assertThat(hopBlockNumbers(payload)).isEmpty();
        assertThat(provenBlockNumber(payload)).isEqualTo(100L);
        assertThat(trustedSet(payload)).containsExactly(A, B, C, D, E, F);
    }

    @Test
    void aWalkWithinTheCapIsProvenAtTheHead() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(30, List.of(A, B, C, D));
        rpcClient.setEffectiveFrom(60, List.of(A, B, C, D, E));
        rpcClient.setEffectiveFrom(90, List.of(A, B, C, D, E, F));
        constructor = newConstructorWithMaxHops(2);

        final Bytes payload = bundleAt(100, anchorId(0));

        assertThat(hopBlockNumbers(payload)).containsExactly(30L, 60L);
        assertThat(provenBlockNumber(payload)).isEqualTo(100L);
        assertThat(stateReader.channelReadTags).containsExactly("0x64");
    }

    @Test
    void aTruncatedWalkSendsTheHopsAloneWhenTheChannelDoesNotExistAtTheCatchUpBlock() {
        fourChangeBlocks();
        constructor = newConstructorWithMaxHops(2);
        stateReader.channelAtTag.put("0x46", Optional.empty());
        stateReader.manifest = ClprEndpointManifest.newBuilder().version(5L).build();

        final Bytes payload = bundleAt(100, anchorId(0));

        // An authority-only bundle: the hops, proven at the catch-up block, with the (zeroed) channel slots, no
        // messages and no endpoint manifest, so the peer's anchor still advances.
        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopBlockNumbers(payload)).hasSize(2);
        assertThat(provenBlockNumber(payload)).isEqualTo(0x46L);
        assertThat(storageProofEntryCount(payload)).isEqualTo(5);
        assertThat(RlpReader.splitList(payload)).hasSize(5);
        assertThat(new QbftProofCodec(CHANNEL_ID).decodeBundle(payload).messages())
                .isEmpty();
    }

    @Test
    void aTruncatedWalkSendsNothingWhenTheChannelIsPendingAtTheCatchUpBlock() {
        fourChangeBlocks();
        constructor = newConstructorWithMaxHops(2);
        stateReader.channelAtTag.put(
                "0x46",
                Optional.of(ackingChannel()
                        .copyBuilder()
                        .status(ClprChannelStatus.PENDING)
                        .build()));

        assertThat(bundleAt(100, anchorId(0))).isEqualTo(Bytes.EMPTY);
    }

    // ── size guard and error context ────────────────────────────────────────────────

    @Test
    void bundleOverMaxBundleSizeIsNotEmitted() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        constructor = newConstructor(1);

        assertThat(bundleAt(100, anchorId(0))).isEqualTo(Bytes.EMPTY);
    }

    @Test
    void headerWithoutAValidatorListFailsWithBlockContext() {
        rpcClient.forcedExtraData = Bytes.wrap(AbiCodec.rlpBytes(new byte[32]));

        assertThatThrownBy(() -> bundleAt(100, anchorId(0)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Block 100 does not carry a header-mode QBFT validator list");
    }

    @Test
    void adjacentHeadersDifferingByMoreThanOneMemberFailLoudly() {
        // Besu never produces this; the test pins the failure mode instead of emitting an invalid hop.
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        rpcClient.setEffectiveFrom(100, List.of(A, D, E));

        assertThatThrownBy(() -> bundleAt(100, anchorId(0)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("differ by more than one member");
    }

    // ── the last-message slot (G11) ────────────────────────────────────────────────

    private static Bytes hash(final int fill) {
        final byte[] bytes = new byte[32];
        Arrays.fill(bytes, (byte) fill);
        return Bytes.wrap(bytes);
    }

    private static ContractStateReader.QueuedMessage message(final long id, final int hashFill) {
        return new ContractStateReader.QueuedMessage(
                BigInteger.valueOf(id),
                ClprMessageValue.newBuilder()
                        .payload(ClprMessagePayload.DEFAULT)
                        .runningHashAfterProcessing(hash(hashFill))
                        .build());
    }

    /** An ACTIVE channel that has sent messages 1 to {@code nextMessageId - 1}, the last hashing to {@code sentFill}. */
    private static ClprChannel sendingChannel(final long nextMessageId, final int sentFill) {
        return ClprChannel.newBuilder()
                .channelId(CHANNEL_ID)
                .nextMessageId(nextMessageId)
                .sentRunningHash(hash(sentFill))
                .receivedMessageId(0L)
                .receivedRunningHash(Bytes.wrap(new byte[32]))
                .status(ClprChannelStatus.ACTIVE)
                .build();
    }

    private static String messageSlotKey(final long id) {
        return EvmUtils.toSlotHex(
                ClprServiceStorageLayout.calculateMsgRunningHashStorageSlot(CHANNEL_ID, BigInteger.valueOf(id)));
    }

    private static int storageProofEntryCount(final Bytes payload) {
        return RlpReader.splitList(RlpReader.splitList(payload).get(3)).size();
    }

    @Test
    void bundleEndingAtTheLatestMessageProvesOnlyTheFiveChannelSlots() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));

        final Bytes payload = bundleAt(100, sendingChannel(4, 0x33), anchorId(0));

        // The last message is nextMessageId - 1, so sentRunningHash authenticates it: no sixth slot.
        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.lastProofStorageKeys).hasSize(5);
        assertThat(storageProofEntryCount(payload)).isEqualTo(5);
        assertThat(new QbftProofCodec(CHANNEL_ID).decodeBundle(payload).messages())
                .hasSize(3);
    }

    @Test
    void bundleTruncatedBeforeTheLatestMessageProvesTheLastIncludedMessagesSlot() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));
        constructor = newConstructor(2, QbftBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE);
        rpcClient.slotValues.put(messageSlotKey(2), hash(0x22));

        final Bytes payload = bundleAt(100, sendingChannel(4, 0x33), anchorId(0));

        // Messages 1 and 2 only: the verifier must be told where the bundle ends, by proving message 2's slot.
        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.lastProofStorageKeys).hasSize(6).contains(messageSlotKey(2));
        assertThat(storageProofEntryCount(payload)).isEqualTo(6);
        assertThat(new QbftProofCodec(CHANNEL_ID).decodeBundle(payload).messages())
                .hasSize(2);
    }

    @Test
    void truncatedBundleWhoseProvenHashDisagreesIsNotEmitted() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));
        constructor = newConstructor(2, QbftBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE);
        rpcClient.slotValues.put(messageSlotKey(2), hash(0x99)); // the chain disagrees with the queue we read

        assertThat(bundleAt(100, sendingChannel(4, 0x33), anchorId(0))).isEqualTo(Bytes.EMPTY);
    }

    @Test
    void bundleEndingAtTheLatestMessageIsNotEmittedWhenSentRunningHashDisagrees() {
        rpcClient.setEffectiveFrom(0, List.of(A, B, C));
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));

        // Without the sixth slot the verifier would take sentRunningHash (0x77) as message 3's hash and reject.
        assertThat(bundleAt(100, sendingChannel(4, 0x77), anchorId(0))).isEqualTo(Bytes.EMPTY);
    }

    // ── changeCount ───────────────────────────────────────────────────────────────

    @Test
    void changeCountCountsAddedPlusRemovedMembers() {
        assertThat(QbftBundleConstructor.changeCount(List.of(A, B), List.of(A, B)))
                .isZero();
        assertThat(QbftBundleConstructor.changeCount(List.of(A, B), List.of(A, B, C)))
                .isEqualTo(1);
        assertThat(QbftBundleConstructor.changeCount(List.of(A, B, C), List.of(A, B)))
                .isEqualTo(1);
        // One removed and one added is two changes, not one.
        assertThat(QbftBundleConstructor.changeCount(List.of(A, B), List.of(A, C)))
                .isEqualTo(2);
        assertThat(QbftBundleConstructor.changeCount(List.of(A, B, C), List.of(D, E)))
                .isEqualTo(5);
    }
}
