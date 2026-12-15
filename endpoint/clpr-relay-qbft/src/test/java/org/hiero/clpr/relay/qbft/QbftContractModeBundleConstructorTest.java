// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.assertj.core.api.Assertions.assertThat;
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
import org.hiero.clpr.relay.core.ParsedBundle;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.ByteUtils;
import org.hiero.clpr.relay.evm.common.EvmUtils;
import org.hiero.clpr.relay.evm.common.RlpReader;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.EvmStorageMerkleProof;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout;
import org.hiero.clpr.relay.evm.common.testfixtures.TestEvmJsonRpcClient;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ContractProof;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ProvenValidatorSet;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ValidatorSet;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class QbftContractModeBundleConstructorTest {

    /** Models on-chain validator-array state: the set effective at or after each registered block. */
    private static class FakeValidatorSource implements ValidatorContractProofSource {
        private final NavigableMap<Long, List<Address>> setsByEffectiveBlock = new TreeMap<>();
        /** The validator contract's storage root effective from each block; empty means the source reports none. */
        private final NavigableMap<Long, Bytes> storageRootsByEffectiveBlock = new TreeMap<>();

        int callCount;
        int accountOnlyCallCount;

        void setEffectiveFrom(final long blockNumber, final List<Address> members) {
            setsByEffectiveBlock.put(blockNumber, members);
        }

        void setStorageRootFrom(final long blockNumber, final int rootSeed) {
            storageRootsByEffectiveBlock.put(blockNumber, distinctRoot(rootSeed));
        }

        private static Bytes distinctRoot(final int seed) {
            final byte[] root = new byte[32];
            root[31] = (byte) seed;
            return Bytes.wrap(root);
        }

        private Bytes storageRootAt(final long blockNumber) {
            final var floor = storageRootsByEffectiveBlock.floorEntry(blockNumber);
            return floor == null ? Bytes.EMPTY : floor.getValue();
        }

        private ContractProof contractProof(final List<EvmStorageMerkleProof> storageProof) {
            return new ContractProof(
                    Address.fromHexString("0x" + "ee".repeat(20)),
                    List.of(ByteUtils.fromPrefixedHex("0xf8518080")),
                    Bytes.wrap(AbiCodec.encodeUint256(BigInteger.TWO)),
                    storageProof);
        }

        @Override
        public Optional<AccountOnlyProof> proveAccountOnly(final BigInteger blockNumber) {
            accountOnlyCallCount++;
            final Bytes root = storageRootAt(blockNumber.longValueExact());
            return root.length() == 0
                    ? Optional.empty()
                    : Optional.of(new AccountOnlyProof(contractProof(List.of()), root));
        }

        @Override
        public ProvenValidatorSet proveValidatorSet(final BigInteger blockNumber) {
            callCount++;
            final var floor = setsByEffectiveBlock.floorEntry(blockNumber.longValueExact());
            if (floor == null) {
                throw new IllegalStateException("no validator set known at or before block " + blockNumber);
            }
            final var proof = new ContractProof(
                    Address.fromHexString("0x" + "ee".repeat(20)),
                    List.of(ByteUtils.fromPrefixedHex("0xf8518080")),
                    Bytes.wrap(AbiCodec.encodeUint256(BigInteger.TWO)),
                    List.of(new EvmStorageMerkleProof(
                            ByteUtils.leftPad32(ByteUtils.fromPrefixedHex("0x02")),
                            List.of(ByteUtils.fromPrefixedHex("0xf8518080")))));
            return new ProvenValidatorSet(
                    new ValidatorSet(floor.getValue()), proof, storageRootAt(blockNumber.longValueExact()));
        }
    }

    private static class StubRpcClient extends TestEvmJsonRpcClient {
        /** The block number a symbolic tag (the commitment-level head read) resolves to. */
        long head;

        int proofCallCount;
        String[] lastProofStorageKeys;

        /** Proven values by requested slot key; any other slot proves {@code 0xCAFE}. */
        final Map<String, Bytes> slotValues = new HashMap<>();

        @Override
        public BlockHeader ethGetBlockHeaderByNumber(final String blockTag) {
            return blockHeaderAtNumber(blockTag.startsWith("0x") ? Long.decode(blockTag) : head);
        }

        @Override
        public ProofResponse ethGetProof(final String address, final String[] storageKeys, final String blockTag) {
            proofCallCount++;
            lastProofStorageKeys = storageKeys;
            return channelProof(storageKeys);
        }

        private static BlockHeader blockHeaderAtNumber(final long number) {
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
                    Bytes.EMPTY,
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

        private ProofResponse channelProof(final String[] storageKeys) {
            final var entries = new ArrayList<ProofResponse.StorageProofEntry>(storageKeys.length);
            for (final String key : storageKeys) {
                entries.add(new ProofResponse.StorageProofEntry(
                        ByteUtils.fromPrefixedHex(key),
                        slotValues.getOrDefault(key, ByteUtils.fromPrefixedHex("0xCAFE")),
                        List.of(ByteUtils.fromPrefixedHex("0xf8518080"))));
            }
            return new ProofResponse(List.of(ByteUtils.fromPrefixedHex("0xf8518080")), entries);
        }
    }

    /**
     * A {@link ContractStateReader} returning a fixed channel and no queued messages; the local endpoint
     * manifest is the interface default (empty), so no manifest proof is ever attached.
     */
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

    static final Bytes CHANNEL_ID = Bytes.wrap(new byte[32]);
    static final Address ADDR_A = Address.fromHexString("0x" + "aa".repeat(20));
    static final Address ADDR_B = Address.fromHexString("0x" + "bb".repeat(20));

    /** A distinct, deterministic single-byte-repeated address, for scenarios needing several. */
    private static Address addr(final int n) {
        return Address.fromHexString("0x" + String.format("%02x", n).repeat(20));
    }

    StubRpcClient rpcClient;
    StubStateReader stateReader;
    FakeValidatorSource validatorSource;
    QbftContractModeBundleConstructor constructor;

    @BeforeEach
    void setUp() {
        rpcClient = new StubRpcClient();
        stateReader = new StubStateReader();
        validatorSource = new FakeValidatorSource();
        constructor = newConstructor(QbftContractModeBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE);
    }

    private QbftContractModeBundleConstructor newConstructor(final long maxBundleSize) {
        return newConstructor(10, maxBundleSize);
    }

    private QbftContractModeBundleConstructor newConstructor(final int maxMessagesPerBundle, final long maxBundleSize) {
        return newConstructor(
                maxMessagesPerBundle, QbftContractModeBundleConstructor.DEFAULT_MAX_HOPS_PER_BUNDLE, maxBundleSize);
    }

    private QbftContractModeBundleConstructor newConstructorWithMaxHops(final int maxHopsPerBundle) {
        return newConstructor(10, maxHopsPerBundle, QbftContractModeBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE);
    }

    private QbftContractModeBundleConstructor newConstructor(
            final int maxMessagesPerBundle, final int maxHopsPerBundle, final long maxBundleSize) {
        return new QbftContractModeBundleConstructor(
                Address.fromHexString("0x" + "cc".repeat(20)),
                validatorSource,
                new QbftBundleLimits(maxMessagesPerBundle, maxHopsPerBundle, maxBundleSize),
                rpcClient,
                stateReader,
                CommitmentLevel.LATEST);
    }

    private static Bytes encodedTrustAnchorId(final long blockNumber) {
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

    /**
     * Builds a bundle for {@link #ackingChannel()} with the local head at {@code head}, for a peer whose
     * {@link BundleRequest} reports {@code remoteTrustAnchorId} as its current trust anchor. Returns
     * {@link Bytes#EMPTY} when the constructor has nothing to send.
     */
    private Bytes bundleAt(final long head, final Bytes remoteTrustAnchorId) {
        return bundleAt(head, ackingChannel(), remoteTrustAnchorId);
    }

    private Bytes bundleAt(final long head, final ClprChannel channel, final Bytes remoteTrustAnchorId) {
        rpcClient.head = head;
        stateReader.channel = Optional.of(channel);
        return constructor
                .createBundle(CHANNEL_ID, request(remoteTrustAnchorId))
                .bundlePayload();
    }

    private static BundleRequest request(final Bytes remoteTrustAnchorId) {
        return BundleRequest.newBuilder()
                .currentReceivedMessageId(0L)
                .currentTrustAnchorId(remoteTrustAnchorId)
                .currentEndpointManifestVersion(0L)
                .build();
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
        final var request = request(encodedTrustAnchorId(0))
                .copyBuilder()
                .currentEndpointManifestVersion(peerVersion)
                .build();
        return constructor.createBundle(CHANNEL_ID, request).bundlePayload();
    }

    // ── RLP field decoding helpers ──────────────────────────────────────────────

    private static List<Bytes> validatorSourceItems(final Bytes proofBytes) {
        final var outer = RlpReader.splitList(proofBytes);
        return RlpReader.splitList(outer.get(1));
    }

    private static List<Bytes> hopItems(final Bytes proofBytes) {
        return RlpReader.splitList(validatorSourceItems(proofBytes).get(1));
    }

    private static int hopCount(final Bytes proofBytes) {
        return hopItems(proofBytes).size();
    }

    private static List<Address> trustedSet(final Bytes proofBytes) {
        final var trustedSetItems =
                RlpReader.splitList(validatorSourceItems(proofBytes).get(0));
        return trustedSetItems.stream()
                .map(item -> new Address(RlpReader.bytesValue(item).toByteArray()))
                .toList();
    }

    /** Asserts {@code wrapped} is an RLP byte string whose payload is a 4-item list. */
    private static void assertWrappedContractProofShape(final Bytes wrapped) {
        final Bytes inner = RlpReader.bytesValue(wrapped);
        assertThat(RlpReader.splitList(inner)).hasSize(4);
    }

    /** The number of storage-proof entries in the current block's contract proof. */
    private static int currentStorageEntryCount(final Bytes proofBytes) {
        final Bytes contractProof =
                RlpReader.bytesValue(validatorSourceItems(proofBytes).get(2));
        return RlpReader.splitList(RlpReader.splitList(contractProof).get(3)).size();
    }

    /** The block number of the bundle's current header (proof field 0). */
    private static long provenBlockNumber(final Bytes proofBytes) {
        return headerBlockNumber(RlpReader.splitList(proofBytes).get(0));
    }

    private static long headerBlockNumber(final Bytes headerRaw) {
        final var fields = RlpReader.splitList(headerRaw);
        return new BigInteger(1, RlpReader.bytesValue(fields.get(8)).toByteArray()).longValueExact();
    }

    private static long hopBlockNumber(final Bytes proofBytes, final int hopIndex) {
        final var hop = RlpReader.splitList(hopItems(proofBytes).get(hopIndex));
        return headerBlockNumber(hop.get(0));
    }

    // ── tests ────────────────────────────────────────────────────────────────

    @Test
    void anchorEqualsCurrentBlockIsSkippedEntirely() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(100));

        // The verifier requires the current block strictly after the anchor block
        // (CurrentHeaderBehindWalk otherwise), so an anchor == current bundle must never be built.
        assertThat(payload).isEqualTo(Bytes.EMPTY);
        assertThat(validatorSource.callCount).isZero();
        assertThat(rpcClient.proofCallCount).isZero();
        // This is the normal state right after a bundle lands, so it is decided before any channel read.
        assertThat(stateReader.channelReadTags).isEmpty();
    }

    @Test
    void noHopsWhenValidatorSetUnchangedAcrossRange() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopCount(payload)).isZero();
        assertThat(trustedSet(payload)).containsExactly(ADDR_A);
    }

    @Test
    void findsExactRotationBlockViaBisection() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(50, List.of(ADDR_B));

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopCount(payload)).isEqualTo(1);
        assertThat(hopBlockNumber(payload, 0)).isEqualTo(50);
        assertThat(trustedSet(payload)).containsExactly(ADDR_A);
    }

    @Test
    void rotationExactlyAtCurrentBlockProducesNoHop() {
        // The verifier's own quorum/harvest check (not this hop search) is what reacts to a change at
        // the current block itself; a hop must never name the current block (rule: a hop is always
        // strictly before it — see findHops's javadoc on the one-block lag).
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(100, List.of(ADDR_B));

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopCount(payload)).isZero();
    }

    @Test
    void rotationAtCurrentMinusOneProducesHopThere() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(99, List.of(ADDR_B));

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopCount(payload)).isEqualTo(1);
        assertThat(hopBlockNumber(payload, 0)).isEqualTo(99);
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
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));

        final Bytes payload = bundleAt(100, sendingChannel(4, 0x33), encodedTrustAnchorId(0));

        // The last message is nextMessageId - 1, so sentRunningHash authenticates it: no sixth slot.
        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.lastProofStorageKeys).hasSize(5);
        assertThat(storageProofEntryCount(payload)).isEqualTo(5);
        assertThat(new QbftProofCodec(CHANNEL_ID).decodeBundle(payload).messages())
                .hasSize(3);
    }

    @Test
    void bundleTruncatedBeforeTheLatestMessageProvesTheLastIncludedMessagesSlot() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));
        constructor = newConstructor(2, QbftContractModeBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE);
        rpcClient.slotValues.put(messageSlotKey(2), hash(0x22));

        final Bytes payload = bundleAt(100, sendingChannel(4, 0x33), encodedTrustAnchorId(0));

        // Messages 1 and 2 only: the verifier must be told where the bundle ends, by proving message 2's slot.
        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.lastProofStorageKeys).hasSize(6).contains(messageSlotKey(2));
        assertThat(storageProofEntryCount(payload)).isEqualTo(6);
        assertThat(new QbftProofCodec(CHANNEL_ID).decodeBundle(payload).messages())
                .hasSize(2);
    }

    @Test
    void truncatedBundleWhoseProvenHashDisagreesIsNotEmitted() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));
        constructor = newConstructor(2, QbftContractModeBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE);
        rpcClient.slotValues.put(messageSlotKey(2), hash(0x99)); // the chain disagrees with the queue we read

        assertThat(bundleAt(100, sendingChannel(4, 0x33), encodedTrustAnchorId(0)))
                .isEqualTo(Bytes.EMPTY);
    }

    @Test
    void bundleEndingAtTheLatestMessageIsNotEmittedWhenSentRunningHashDisagrees() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));

        // Without the sixth slot the verifier would take sentRunningHash (0x77) as message 3's hash and reject.
        assertThat(bundleAt(100, sendingChannel(4, 0x77), encodedTrustAnchorId(0)))
                .isEqualTo(Bytes.EMPTY);
    }

    @Test
    void rotationUndoneWithinTheRangeProducesNoHop() {
        // A -> B at 30, then B -> A again at 60, both before the current block. Bisection only ever
        // anchors on a block whose set differs from the known one, and the set just before the current
        // block equals the anchor's, so the excursion is skipped. That is safe: the verifier checks the
        // current header against the set it already trusts (A), which is exactly the set that seals it.
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(30, List.of(ADDR_B));
        validatorSource.setEffectiveFrom(60, List.of(ADDR_A));

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopCount(payload)).isZero();
        assertThat(trustedSet(payload)).containsExactly(ADDR_A);
    }

    @Test
    void bundleOverMaxBundleSizeIsNotEmitted() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(50, List.of(ADDR_B));
        constructor = newConstructor(1);

        // The unconstrained bundle exists (see findsExactRotationBlockViaBisection); with a 1-byte ceiling
        // it must be withheld rather than handed to a peer whose submitBundle could not afford it.
        assertThat(bundleAt(100, encodedTrustAnchorId(0))).isEqualTo(Bytes.EMPTY);
    }

    @Test
    void bundleWithinMaxBundleSizeIsEmitted() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(50, List.of(ADDR_B));
        final Bytes unconstrained = bundleAt(100, encodedTrustAnchorId(0));
        constructor = newConstructor(unconstrained.length());

        // The ceiling is inclusive: a bundle exactly at it is still emitted.
        assertThat(bundleAt(100, encodedTrustAnchorId(0))).isEqualTo(unconstrained);
    }

    @Test
    void rotationUndoneAtCurrentBlockStillNeedsEarlierHop() {
        // A -> B at 50 (inside the searched range), then B -> A again exactly at current = 100 (outside
        // it, per the one-block lag): only the first rotation is a hop.
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(50, List.of(ADDR_B));
        validatorSource.setEffectiveFrom(100, List.of(ADDR_A));

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopCount(payload)).isEqualTo(1);
        assertThat(hopBlockNumber(payload, 0)).isEqualTo(50);
    }

    @Test
    void sixRotationsProduceSixHopsWhenTheHopCapAllowsIt() {
        // Six DISTINCT sets (not alternating A/B) so no pair of rotations can cancel out and leave the
        // range-endpoint shortcut in findFirstChangeBlock blind to the rotations between them.
        validatorSource.setEffectiveFrom(0, List.of(addr(0)));
        validatorSource.setEffectiveFrom(10, List.of(addr(1)));
        validatorSource.setEffectiveFrom(20, List.of(addr(2)));
        validatorSource.setEffectiveFrom(30, List.of(addr(3)));
        validatorSource.setEffectiveFrom(40, List.of(addr(4)));
        validatorSource.setEffectiveFrom(50, List.of(addr(5)));
        validatorSource.setEffectiveFrom(60, List.of(addr(6)));
        constructor = newConstructorWithMaxHops(6);

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopCount(payload)).isEqualTo(6);
        final var hopBlocks = new ArrayList<Long>();
        for (int i = 0; i < hopCount(payload); i++) {
            hopBlocks.add(hopBlockNumber(payload, i));
        }
        assertThat(hopBlocks).containsExactly(10L, 20L, 30L, 40L, 50L, 60L);
    }

    @Test
    void anAnchorThatIsNotABlockNumberSendsNothingAndReadsNothing() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        final List<Bytes> notBlockNumbers = List.of(
                Bytes.EMPTY, // the peer has no trust anchor installed yet
                Bytes.wrap(new byte[7]),
                Bytes.wrap(new byte[9]),
                Bytes.wrap(new byte[32]),
                Bytes.wrap(new byte[] {-1, -1, -1, -1, -1, -1, -1, -1})); // 8 bytes, but above Long.MAX_VALUE

        for (final Bytes anchor : notBlockNumbers) {
            assertThat(bundleAt(100, anchor)).as("anchor %s", anchor).isEqualTo(Bytes.EMPTY);
        }
        assertThat(validatorSource.callCount).isZero();
        assertThat(rpcClient.proofCallCount).isZero();
        assertThat(bundleAt(100, encodedTrustAnchorId(0))).isNotEqualTo(Bytes.EMPTY);
    }

    @Test
    void remoteAnchorAheadOfCurrentBlockSkipsWithoutCallingValidatorSource() {
        final Bytes payload = bundleAt(10, encodedTrustAnchorId(20));

        assertThat(payload).isEqualTo(Bytes.EMPTY);
        assertThat(validatorSource.callCount).isZero();
        assertThat(rpcClient.proofCallCount).isZero();
    }

    @Test
    void activeChannelWithNothingToDeliverAndNoRotationSkipsBundle() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        final var channel = ackingChannel().copyBuilder().receivedMessageId(0L).build();

        final Bytes payload = bundleAt(1, channel, encodedTrustAnchorId(0));

        assertThat(payload).isEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.proofCallCount).isZero();
    }

    @Test
    void closedPeerSkipsBundleWithoutReadingChannelState() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        rpcClient.head = 100;
        stateReader.channel = Optional.of(ackingChannel());
        final BundleRequest closedPeer = request(encodedTrustAnchorId(0))
                .copyBuilder()
                .currentStatus(ClprChannelStatus.CLOSED)
                .build();

        final var bundle = constructor.createBundle(CHANNEL_ID, closedPeer);

        assertThat(bundle.bundlePayload()).isEqualTo(Bytes.EMPTY);
        assertThat(bundle.constructedAtHeight()).isEqualTo(100L);
        assertThat(validatorSource.callCount).isZero();
    }

    @Test
    void pendingOrUnknownChannelSkipsBundle() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));

        final Bytes pending = bundleAt(
                100,
                ackingChannel().copyBuilder().status(ClprChannelStatus.PENDING).build(),
                encodedTrustAnchorId(0));
        stateReader.channel = Optional.empty();
        final Bytes unknown = constructor
                .createBundle(CHANNEL_ID, request(encodedTrustAnchorId(0)))
                .bundlePayload();

        assertThat(pending).isEqualTo(Bytes.EMPTY);
        assertThat(unknown).isEqualTo(Bytes.EMPTY);
        assertThat(validatorSource.callCount).isZero();
    }

    @Test
    void aClosingOrDrainedChannelIsSentEvenWithNothingElseToCarry() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        final var idle = ackingChannel().copyBuilder().receivedMessageId(0L).build();

        // An ACTIVE channel with nothing to carry is not sent (see nothingToSendProducesNoBundle).
        for (final var status : List.of(ClprChannelStatus.CLOSING, ClprChannelStatus.DRAINED)) {
            final Bytes payload =
                    bundleAt(100, idle.copyBuilder().status(status).build(), encodedTrustAnchorId(0));

            assertThat(payload).as("status %s", status).isNotEqualTo(Bytes.EMPTY);
            assertThat(hopCount(payload)).isZero();
        }
    }

    @Test
    void aManifestNewerThanThePeersRidesAlongAsTheSixthAndSeventhFields() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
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
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        stateReader.manifest = manifestAtVersion5();

        assertThat(RlpReader.splitList(bundleForPeerHoldingManifestVersion(5L))).hasSize(5);
    }

    @Test
    void noManifestIsSentWhileItHasNoServiceAddress() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        stateReader.manifest = ClprEndpointManifest.newBuilder().version(5L).build();

        assertThat(RlpReader.splitList(bundleForPeerHoldingManifestVersion(0L))).hasSize(5);
    }

    @Test
    void aTruncatedWalkReadsTheQueuedMessagesAtTheBlockItProves() {
        sixRotations();
        constructor = newConstructorWithMaxHops(2);
        stateReader.queued = List.of(message(1, 0x11), message(2, 0x22), message(3, 0x33));

        final Bytes payload = bundleAt(100, sendingChannel(4, 0x33), encodedTrustAnchorId(0));

        assertThat(provenBlockNumber(payload)).isEqualTo(30L);
        // The messages are read where the proof is made (block 30, 0x1e), not at the head (0x64).
        assertThat(stateReader.queuedReadTags).containsExactly("0x1e");
    }

    @Test
    void ackOnlyBundleProvesFiveChannelSlots() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));

        final Bytes payload = bundleAt(1, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(rpcClient.lastProofStorageKeys).hasSize(5);
    }

    @Test
    void encodedProofIsAnRlpListWithWellShapedContractProofs() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(1, List.of(ADDR_B));

        final Bytes payload = bundleAt(2, encodedTrustAnchorId(0));

        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        final byte[] encoded = payload.toByteArray();
        assertThat(encoded[0] & 0xFF).isGreaterThanOrEqualTo(0xC0);
        assertThat(RlpReader.splitList(Bytes.wrap(encoded))).hasSize(5);

        // Field 1 item 2 (the current contract proof) is a byte string wrapping a 4-item list.
        final var validatorSourceItems = validatorSourceItems(payload);
        assertWrappedContractProofShape(validatorSourceItems.get(2));

        // With a rotation at block 1, there is exactly one hop, whose item 1 is wrapped the same way.
        assertThat(hopCount(payload)).isEqualTo(1);
        final var hop = RlpReader.splitList(hopItems(payload).get(0));
        assertThat(hop).hasSize(2);
        assertWrappedContractProofShape(hop.get(1));

        // Every trusted-set item is a bare 20-byte address.
        for (final Bytes item : RlpReader.splitList(validatorSourceItems.get(0))) {
            assertThat(RlpReader.bytesValue(item).length()).isEqualTo(20);
        }
    }

    @Test
    void bundleDecodesWithQbftProofCodec() {
        // Contract mode shares header mode's outer tuple (QbftVerifierBase's PAYLOAD_*_INDEX constants
        // in clpr-smart-contracts serve both verifiers); only field 1 differs, and QbftProofCodec
        // passes that through opaquely — so the receiving relay decodes it with the same codec.
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(50, List.of(ADDR_B));
        final ClprChannel channel = ackingChannel();

        final Bytes payload = bundleAt(100, channel, encodedTrustAnchorId(0));

        final QbftProofCodec codec = new QbftProofCodec(CHANNEL_ID);
        final ParsedBundle parsed = codec.decodeBundle(payload);
        assertThat(parsed.metadata().nextMessageId()).isEqualTo(channel.nextMessageId());
        assertThat(parsed.metadata().receivedMessageId()).isEqualTo(channel.receivedMessageId());
        assertThat(parsed.metadata().status()).isEqualTo(channel.status());
        assertThat(parsed.messages()).isEmpty();
        // Nothing to trim: the bundle is submitted byte-identical, hop included.
        assertThat(codec.parseBundle(payload, 0L).rawBundleBytes()).isEqualTo(payload);
    }

    // ── skip-array: the verifier needs only the account proof while the validator contract's storage is unchanged

    @Test
    void unchangedStorageRootSinceTheAnchorSendsTheAccountProofOnly() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setStorageRootFrom(0, 7);

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(10));

        assertThat(hopCount(payload)).isZero();
        assertThat(currentStorageEntryCount(payload)).isZero();
        // The trusted set is still sent in full: the on-chain anchor stores only its hash.
        assertThat(trustedSet(payload)).containsExactly(ADDR_A);
    }

    @Test
    void storageRootMovedWithTheSetUnchangedStillSendsTheFullArray() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setStorageRootFrom(0, 7);
        validatorSource.setStorageRootFrom(50, 8); // an unrelated write to the validator contract

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(10));

        assertThat(hopCount(payload)).isZero();
        assertThat(currentStorageEntryCount(payload)).isEqualTo(1);
    }

    @Test
    void anUnchangedStorageRootSkipsFetchingTheArrayWhileLookingForChangeBlocks() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setStorageRootFrom(0, 7);

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(10));

        assertThat(hopCount(payload)).isZero();
        // Only the anchor's own array is fetched: the probe of the range and the current proof both see the
        // anchor's storage root and so need no array.
        assertThat(validatorSource.callCount).isEqualTo(1);
    }

    @Test
    void aRootMovedByAnUnrelatedWriteIsFollowedByAnArrayCompareDuringTheSearch() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setStorageRootFrom(0, 7);
        validatorSource.setStorageRootFrom(50, 8);
        validatorSource.setEffectiveFrom(70, List.of(ADDR_B));
        validatorSource.setStorageRootFrom(70, 9);

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(10));

        // The unrelated write at 50 differs in root but not in set; the search must still find the real change.
        assertThat(hopCount(payload)).isEqualTo(1);
        assertThat(hopBlockNumber(payload, 0)).isEqualTo(70);
    }

    @Test
    void afterAHopTheCurrentProofIsComparedWithTheLastHopsStorageRoot() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(50, List.of(ADDR_B));
        validatorSource.setStorageRootFrom(0, 7);
        validatorSource.setStorageRootFrom(50, 8); // the rotation; unchanged afterwards

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(10));

        assertThat(hopBlockNumber(payload, 0)).isEqualTo(50);
        assertThat(currentStorageEntryCount(payload)).isZero();
    }

    @Test
    void afterAHopAStorageRootMoveSinceTheHopSendsTheFullArray() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));
        validatorSource.setEffectiveFrom(50, List.of(ADDR_B));
        validatorSource.setStorageRootFrom(0, 7);
        validatorSource.setStorageRootFrom(50, 8);
        validatorSource.setStorageRootFrom(80, 9);

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(10));

        assertThat(hopCount(payload)).isEqualTo(1);
        assertThat(currentStorageEntryCount(payload)).isEqualTo(1);
    }

    @Test
    void aSourceThatReportsNoStorageRootAlwaysSendsTheFullArray() {
        validatorSource.setEffectiveFrom(0, List.of(ADDR_A));

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(10));

        assertThat(currentStorageEntryCount(payload)).isEqualTo(1);
    }

    // ── capped catch-up ─────────────────────────────────────────────────────────

    /** Six distinct sets, one rotation every ten blocks from block 10. */
    private void sixRotations() {
        validatorSource.setEffectiveFrom(0, List.of(addr(0)));
        for (int i = 1; i <= 6; i++) {
            validatorSource.setEffectiveFrom(i * 10L, List.of(addr(i)));
        }
    }

    @Test
    void walkTruncatedAtTheHopCapIsProvenAtTheNextChangeBlock() {
        sixRotations();
        constructor = newConstructorWithMaxHops(2);

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        // Two hops (blocks 10 and 20), then the next change block, 30, as the current block: it is sealed by
        // the set the walk now trusts, and its state holds the next set.
        assertThat(hopBlockNumber(payload, 0)).isEqualTo(10L);
        assertThat(hopBlockNumber(payload, 1)).isEqualTo(20L);
        assertThat(hopCount(payload)).isEqualTo(2);
        assertThat(provenBlockNumber(payload)).isEqualTo(30L);
        assertThat(trustedSet(payload)).containsExactly(addr(0));
        // The channel is read at the head (to decide whether to build) and again at the block proven.
        assertThat(stateReader.channelReadTags).containsExactly("0x64", "0x1e");
    }

    @Test
    void theNextBundleAfterATruncatedOneContinuesFromTheMovedAnchor() {
        sixRotations();
        constructor = newConstructorWithMaxHops(2);

        // The peer's anchor moved to block 30 (set addr(3)); the next change blocks are 40 and 50.
        final Bytes payload = bundleAt(100, encodedTrustAnchorId(30));

        assertThat(hopCount(payload)).isEqualTo(2);
        assertThat(hopBlockNumber(payload, 0)).isEqualTo(40L);
        assertThat(hopBlockNumber(payload, 1)).isEqualTo(50L);
        assertThat(provenBlockNumber(payload)).isEqualTo(60L);
        assertThat(trustedSet(payload)).containsExactly(addr(3));
    }

    @Test
    void aWalkWithinTheCapIsProvenAtTheHead() {
        sixRotations();
        constructor = newConstructorWithMaxHops(6);

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        assertThat(hopCount(payload)).isEqualTo(6);
        assertThat(provenBlockNumber(payload)).isEqualTo(100L);
        assertThat(stateReader.channelReadTags).containsExactly("0x64");
    }

    @Test
    void aTruncatedWalkSendsTheHopsAloneWhenTheChannelDoesNotExistAtTheCatchUpBlock() {
        sixRotations();
        constructor = newConstructorWithMaxHops(2);
        stateReader.channelAtTag.put("0x1e", Optional.empty());
        stateReader.manifest = manifestAtVersion5();

        final Bytes payload = bundleAt(100, encodedTrustAnchorId(0));

        // An authority-only bundle: the hops, proven at the catch-up block, with the (zeroed) channel slots, no
        // messages and no endpoint manifest, so the peer's anchor still advances.
        assertThat(payload).isNotEqualTo(Bytes.EMPTY);
        assertThat(hopCount(payload)).isEqualTo(2);
        assertThat(provenBlockNumber(payload)).isEqualTo(30L);
        assertThat(storageProofEntryCount(payload)).isEqualTo(5);
        assertThat(RlpReader.splitList(payload)).hasSize(5);
    }
}
