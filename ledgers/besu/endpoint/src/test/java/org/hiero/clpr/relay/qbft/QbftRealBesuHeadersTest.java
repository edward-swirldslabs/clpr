// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.hiero.clpr.BundleRequest;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprLedgerConfiguration;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.evm.common.BlockHeaderRlpCodec;
import org.hiero.clpr.relay.evm.common.ByteUtils;
import org.hiero.clpr.relay.evm.common.RlpReader;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.hiero.clpr.relay.evm.common.testfixtures.TestEvmJsonRpcClient;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

/**
 * Checks the relay's header handling against <b>real</b> Besu QBFT headers: 12 consecutive blocks captured from
 * a four-validator chain in header validator-selection mode, with two validators voted out along the way (see
 * {@code besu-headers/README.md} for how the fixture was produced and how to regenerate it).
 *
 * <p>The synthetic tests elsewhere only prove the code agrees with itself. These prove it agrees with what a
 * node actually emits: the RLP we rebuild from the node's JSON is byte-identical to the header the validators
 * sealed over, the validator list we decode is the one Besu reports, and a bundle built over the real chain
 * carries the real hop. The committed seals are not signature-checked here; the e2e suite does that against
 * the on-chain verifier.
 */
class QbftRealBesuHeadersTest {

    /** The blocks at which the real chain first lists a smaller validator set, per the fixture. */
    private static final long FIRST_BLOCK_WITH_THREE_VALIDATORS = 8;

    private static final long FIRST_BLOCK_WITH_TWO_VALIDATORS = 11;

    private record RealBlock(long number, BlockHeader header, Bytes rawRlp, List<Address> validators) {}

    private static final List<RealBlock> CHAIN = new ArrayList<>();
    private static final Map<Long, RealBlock> BY_NUMBER = new HashMap<>();

    @BeforeAll
    static void loadFixture() throws IOException {
        try (InputStream in = QbftRealBesuHeadersTest.class.getResourceAsStream("/besu-headers/chain.json")) {
            assertThat(in)
                    .as("fixture besu-headers/chain.json is on the test classpath")
                    .isNotNull();
            final JsonNode root = new ObjectMapper().readTree(in);
            for (final JsonNode block : root.get("blocks")) {
                final List<Address> validators = new ArrayList<>();
                block.get("validators").forEach(v -> validators.add(Address.fromHexString(v.asText())));
                final RealBlock real = new RealBlock(
                        block.get("number").asLong(),
                        EvmJsonRpcClient.blockHeaderFromJson(block.get("json")),
                        ByteUtils.fromPrefixedHex(block.get("rawRlp").asText()),
                        sorted(validators));
                CHAIN.add(real);
                BY_NUMBER.put(real.number(), real);
            }
        }
    }

    private static List<Address> sorted(final List<Address> members) {
        return new QbftExtraData(members).sortedValidators();
    }

    // ── the codec and the decoder against the real node ───────────────────────────

    @Test
    void fixtureIsTheChainThisTestAssumes() {
        assertThat(CHAIN).hasSize(12);
        assertThat(CHAIN.getFirst().number()).isEqualTo(2);
        assertThat(CHAIN.getLast().number()).isEqualTo(13);
        assertThat(BY_NUMBER.get(FIRST_BLOCK_WITH_THREE_VALIDATORS - 1).validators())
                .hasSize(4);
        assertThat(BY_NUMBER.get(FIRST_BLOCK_WITH_THREE_VALIDATORS).validators())
                .hasSize(3);
        assertThat(BY_NUMBER.get(FIRST_BLOCK_WITH_TWO_VALIDATORS - 1).validators())
                .hasSize(3);
        assertThat(BY_NUMBER.get(FIRST_BLOCK_WITH_TWO_VALIDATORS).validators()).hasSize(2);
    }

    @Test
    void codecReproducesTheNodesRawHeaderForEveryBlock() {
        for (final RealBlock block : CHAIN) {
            assertThat(BlockHeaderRlpCodec.encodeRlp(block.header()))
                    .as("header RLP rebuilt from the node's JSON for block " + block.number())
                    .isEqualTo(block.rawRlp());
        }
    }

    @Test
    void realHeadersCarryTheFullPragueFieldCount() {
        for (final RealBlock block : CHAIN) {
            assertThat(RlpReader.splitList(block.rawRlp()))
                    .as("fields in the raw header of block " + block.number())
                    .hasSize(21);
        }
    }

    @Test
    void decodedValidatorsMatchWhatBesuReportsForEveryBlock() {
        for (final RealBlock block : CHAIN) {
            assertThat(QbftExtraData.decode(block.header().extraData()).sortedValidators())
                    .as("validators decoded from the extraData of block " + block.number())
                    .isEqualTo(block.validators());
        }
    }

    @Test
    void everyRealHeaderCarriesAtLeastAQuorumOfCommittedSeals() {
        for (final RealBlock block : CHAIN) {
            final List<Bytes> extra = RlpReader.splitList(block.header().extraData());
            final int seals = RlpReader.splitList(extra.get(4)).size();
            final int n = block.validators().size();
            assertThat(seals)
                    .as("committed seals in block " + block.number() + " (set of " + n + ")")
                    .isGreaterThanOrEqualTo((2 * n + 2) / 3);
        }
    }

    @Test
    void adjacentRealHeadersNeverDifferByMoreThanOneMemberAndChangeWhereExpected() {
        final List<Long> changeBlocks = new ArrayList<>();
        for (int i = 1; i < CHAIN.size(); i++) {
            final RealBlock previous = CHAIN.get(i - 1);
            final RealBlock block = CHAIN.get(i);
            final int changes = QbftBundleConstructor.changeCount(previous.validators(), block.validators());
            assertThat(changes)
                    .as("members changed between block " + previous.number() + " and " + block.number())
                    .isLessThanOrEqualTo(1);
            if (changes > 0) {
                changeBlocks.add(block.number());
            }
        }
        assertThat(changeBlocks).containsExactly(FIRST_BLOCK_WITH_THREE_VALIDATORS, FIRST_BLOCK_WITH_TWO_VALIDATORS);
    }

    // ── the constructor over the real chain ───────────────────────────────────────

    /** Serves the real fixture by block number; the head tag resolves to {@code head}. */
    private static final class RealChainRpc extends TestEvmJsonRpcClient {
        long head;

        @Override
        public BlockHeader ethGetBlockHeaderByNumber(final String blockTag) {
            final long number = blockTag.startsWith("0x") ? Long.decode(blockTag) : head;
            final RealBlock block = BY_NUMBER.get(number);
            if (block == null) {
                throw new AssertionError("block " + number + " is not in the fixture");
            }
            return block.header();
        }

        @Override
        public ProofResponse ethGetProof(final String address, final String[] storageKeys, final String blockTag) {
            final List<ProofResponse.StorageProofEntry> entries = new ArrayList<>();
            for (final String key : storageKeys) {
                entries.add(new ProofResponse.StorageProofEntry(
                        ByteUtils.fromPrefixedHex(key),
                        ByteUtils.fromPrefixedHex("0xCAFE"),
                        List.of(ByteUtils.fromPrefixedHex("0xf8518080"))));
            }
            return new ProofResponse(List.of(ByteUtils.fromPrefixedHex("0xf8518080")), entries);
        }
    }

    private static final Bytes CHANNEL_ID = Bytes.wrap(new byte[32]);

    private static final class AckingStateReader implements ContractStateReader {
        @Override
        public Optional<ClprChannel> readChannelState(final Bytes id, final String blockTag) {
            return Optional.of(ClprChannel.newBuilder()
                    .channelId(CHANNEL_ID)
                    .nextMessageId(1L)
                    .sentRunningHash(Bytes.wrap(new byte[32]))
                    .receivedMessageId(1L)
                    .receivedRunningHash(Bytes.wrap(new byte[32]))
                    .status(ClprChannelStatus.ACTIVE)
                    .build());
        }

        @Override
        public List<QueuedMessage> readQueuedMessages(
                final Bytes id, final long fromId, final long toId, final String blockTag) {
            return List.of();
        }

        @Override
        public ClprLedgerConfiguration readLedgerConfiguration(final CommitmentLevel commitmentLevel) {
            return ClprLedgerConfiguration.DEFAULT;
        }
    }

    private static Bytes bundle(final long anchorBlock, final long headBlock) {
        final RealChainRpc rpc = new RealChainRpc();
        rpc.head = headBlock;
        final var constructor = new QbftBundleConstructor(
                Address.fromHexString("0x" + "cc".repeat(20)),
                new QbftBundleLimits(
                        10,
                        QbftBundleConstructor.DEFAULT_MAX_HOPS_PER_BUNDLE,
                        QbftBundleConstructor.DEFAULT_MAX_BUNDLE_SIZE),
                rpc,
                new AckingStateReader(),
                CommitmentLevel.LATEST);
        final var request = BundleRequest.newBuilder()
                .currentReceivedMessageId(0L)
                .currentTrustAnchorId(Bytes.wrap(
                        ByteBuffer.allocate(Long.BYTES).putLong(anchorBlock).array()))
                .currentEndpointManifestVersion(0L)
                .build();
        return constructor.createBundle(CHANNEL_ID, request).bundlePayload();
    }

    private static List<Bytes> validatorSource(final Bytes payload) {
        return RlpReader.splitList(RlpReader.splitList(payload).get(1));
    }

    private static List<Address> trustedSet(final Bytes payload) {
        return RlpReader.splitList(validatorSource(payload).get(0)).stream()
                .map(item -> new Address(RlpReader.bytesValue(item).toByteArray()))
                .toList();
    }

    private static List<Bytes> hops(final Bytes payload) {
        return RlpReader.splitList(validatorSource(payload).get(1));
    }

    @Test
    void bundleOverTheRealChainCarriesTheRealChangeBlockAsItsHop() {
        // Anchored while four validators sealed (block 7), head after both removals (block 13): the set is two
        // members away, so the first change block (8, listing three) is the hop.
        final Bytes payload = bundle(7, 13);

        assertThat(hops(payload)).hasSize(1);
        assertThat(trustedSet(payload)).isEqualTo(BY_NUMBER.get(7L).validators());
        // The bytes in the bundle are exactly what Besu's validators sealed over, not just equivalent.
        assertThat(hops(payload).getFirst()).isEqualTo(BY_NUMBER.get(8L).rawRlp());
        assertThat(RlpReader.splitList(payload).getFirst())
                .isEqualTo(BY_NUMBER.get(13L).rawRlp());
    }

    @Test
    void bundleAnchoredBeforeAnyChangeStillNeedsOnlyTheFirstChangeBlock() {
        final Bytes payload = bundle(2, 13);

        assertThat(hops(payload)).hasSize(1);
        assertThat(hops(payload).getFirst()).isEqualTo(BY_NUMBER.get(8L).rawRlp());
        assertThat(trustedSet(payload)).isEqualTo(BY_NUMBER.get(2L).validators());
    }

    @Test
    void singleRealChangeNeedsNoHopButSendsTheAnchorsListInFull() {
        // Block 7 (four validators) to block 10 (three): the current header may make that one change itself.
        final Bytes payload = bundle(7, 10);

        assertThat(hops(payload)).isEmpty();
        assertThat(trustedSet(payload)).isEqualTo(BY_NUMBER.get(7L).validators());
    }

    @Test
    void anchorAfterTheLastRealChangeUsesTheEmptyListShortcut() {
        final Bytes payload = bundle(11, 13);

        assertThat(hops(payload)).isEmpty();
        assertThat(trustedSet(payload)).isEmpty();
    }

    @Test
    void secondRealChangeAloneNeedsNoHop() {
        // Block 8 (three) to block 13 (two): one removal, handled by the current header.
        final Bytes payload = bundle(8, 13);

        assertThat(hops(payload)).isEmpty();
        assertThat(trustedSet(payload)).isEqualTo(BY_NUMBER.get(8L).validators());
    }
}
