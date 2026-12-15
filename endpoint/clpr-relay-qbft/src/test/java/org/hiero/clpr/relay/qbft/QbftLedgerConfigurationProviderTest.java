// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hiero.clpr.relay.evm.common.ByteUtils.ZERO_HASH;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.hiero.clpr.ClprLedgerConfiguration;
import org.hiero.clpr.ClprThrottles;
import org.hiero.clpr.qbft.QbftLedgerConfigurationPayload;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.BlockHeaderRlpCodec;
import org.hiero.clpr.relay.evm.common.ByteUtils;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.hiero.clpr.relay.evm.common.testfixtures.TestEvmJsonRpcClient;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

/** Tests {@link QbftLedgerConfigurationProvider}. */
class QbftLedgerConfigurationProviderTest {

    private static final Address CONTRACT_ADDRESS = Address.fromHexString("0x" + "cc".repeat(20));

    /** Stub RPC client: the head resolves to {@code head}; records the header tags and the proof request. */
    private static final class StubRpcClient extends TestEvmJsonRpcClient {
        BlockHeader head;
        final List<String> headerTags = new ArrayList<>();
        String lastProofAddress;
        String[] lastProofStorageKeys;
        String lastProofBlockTag;
        int proofCallCount;

        @Override
        public BlockHeader ethGetBlockHeaderByNumber(final String blockTag) {
            headerTags.add(blockTag);
            return head;
        }

        @Override
        public ProofResponse ethGetProof(final String address, final String[] storageKeys, final String blockTag) {
            lastProofAddress = address;
            lastProofStorageKeys = storageKeys;
            lastProofBlockTag = blockTag;
            proofCallCount++;
            return new ProofResponse(
                    List.of(ByteUtils.fromPrefixedHex("0xf8518080"), ByteUtils.fromPrefixedHex("0xf8518081")),
                    List.of());
        }
    }

    /** State reader that must be asked for the configuration with an exact block tag, never a symbolic level. */
    private static final class StubStateReader implements ContractStateReader {
        private final ClprLedgerConfiguration config;
        String lastBlockTag;

        StubStateReader(final ClprLedgerConfiguration config) {
            this.config = config;
        }

        @Override
        public Optional<ClprChannel> readChannelState(final Bytes channelId, final String blockTag) {
            throw new UnsupportedOperationException();
        }

        @Override
        public List<QueuedMessage> readQueuedMessages(
                final Bytes channelId, final long fromId, final long toId, final String blockTag) {
            throw new UnsupportedOperationException();
        }

        @Override
        public ClprLedgerConfiguration readLedgerConfiguration(final CommitmentLevel commitmentLevel) {
            throw new AssertionError("provider must use the string-tag overload to pin the read to an exact block; got "
                    + commitmentLevel);
        }

        @Override
        public ClprLedgerConfiguration readLedgerConfiguration(final String blockTag) {
            lastBlockTag = blockTag;
            return config;
        }
    }

    private static BlockHeader headerAt(final long number, final Bytes extraData) {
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

    /** A header-mode {@code extraData} listing three validators. */
    private static Bytes validatorsExtraData() {
        return Bytes.wrap(AbiCodec.rlpList(
                AbiCodec.rlpBytes(new byte[32]),
                AbiCodec.rlpList(
                        AbiCodec.rlpBytes(
                                Address.fromHexString("0x" + "a1".repeat(20)).value()),
                        AbiCodec.rlpBytes(
                                Address.fromHexString("0x" + "b2".repeat(20)).value()),
                        AbiCodec.rlpBytes(
                                Address.fromHexString("0x" + "c3".repeat(20)).value())),
                AbiCodec.rlpBytes(new byte[0]),
                AbiCodec.rlpBytes(new byte[0]),
                AbiCodec.rlpList(AbiCodec.rlpBytes(new byte[65]))));
    }

    @Test
    void provide_carriesLedgerConfigurationCurrentHeaderAndAccountProofOnly() throws Exception {
        final var config = ClprLedgerConfiguration.newBuilder()
                .protocolVersion(1)
                .chainId("eip155:1337")
                .serviceAddress(Bytes.wrap(new byte[] {0x12, 0x34}))
                .throttles(ClprThrottles.newBuilder().maxMessagesPerBundle(50).build())
                .build();
        final var stateReader = new StubStateReader(config);
        final var rpc = new StubRpcClient();
        rpc.head = headerAt(0x100, validatorsExtraData());

        final var response = new QbftLedgerConfigurationProvider(rpc, stateReader, CONTRACT_ADDRESS)
                .provide(CommitmentLevel.FINALIZED);

        assertThat(response.qbft()).isNotNull();
        final var qbft = QbftLedgerConfigurationPayload.PROTOBUF.parse(response.qbftOrThrow());
        assertThat(qbft.ledgerConfiguration()).isEqualTo(config);
        assertThat(qbft.currentBlockHeader().rlp()).isEqualTo(BlockHeaderRlpCodec.encodeRlp(rpc.head));
        assertThat(qbft.clprServiceAccountProof()).hasSize(2);
        assertThat(qbft.clprServiceAccountProof().get(0)).isEqualTo(Bytes.fromHex("f8518080"));

        // The contract-mode field is not set, and no storage slot is proven.
        assertThat(qbft.clprServiceStorageProofs()).isEmpty();
        assertThat(qbft.contractModeValidatorSource()).isNull();
    }

    @Test
    void provide_pinsReadsAndAccountProofToTheExactCurrentBlockNumber() {
        final var stateReader = new StubStateReader(ClprLedgerConfiguration.DEFAULT);
        final var rpc = new StubRpcClient();
        rpc.head = headerAt(0xabc, validatorsExtraData());

        new QbftLedgerConfigurationProvider(rpc, stateReader, CONTRACT_ADDRESS).provide(CommitmentLevel.LATEST);

        // The contract read and the proof both use the resolved hex block number, never the symbolic tag.
        assertThat(stateReader.lastBlockTag).isEqualTo("0xabc");
        assertThat(rpc.lastProofBlockTag).isEqualTo("0xabc");
        assertThat(rpc.proofCallCount).isEqualTo(1);
        assertThat(rpc.lastProofAddress).isEqualTo(CONTRACT_ADDRESS.toHexString());
        // Account-only proof: no storage keys requested.
        assertThat(rpc.lastProofStorageKeys).isEmpty();
    }

    @ParameterizedTest
    @EnumSource(CommitmentLevel.class)
    void provide_readsTheHeaderAtLatestForEveryCommitmentLevel(final CommitmentLevel commitmentLevel) {
        // QBFT has immediate finality and Besu answers -39001 for "finalized" and "safe", so every level
        // reads "latest"; the configuration and the proof still pin to the header's block number.
        final var stateReader = new StubStateReader(ClprLedgerConfiguration.DEFAULT);
        final var rpc = new StubRpcClient();
        rpc.head = headerAt(0x2a, validatorsExtraData());

        new QbftLedgerConfigurationProvider(rpc, stateReader, CONTRACT_ADDRESS).provide(commitmentLevel);

        assertThat(rpc.headerTags).containsExactly("latest");
        assertThat(stateReader.lastBlockTag).isEqualTo("0x2a");
        assertThat(rpc.lastProofBlockTag).isEqualTo("0x2a");
    }

    @Test
    void provide_failsFastWhenTheHeaderListsNoValidators() {
        final var rpc = new StubRpcClient();
        // A contract-mode style header: extraData is not a header-mode validator list.
        rpc.head = headerAt(0x100, Bytes.wrap(AbiCodec.rlpBytes(new byte[32])));
        final var provider = new QbftLedgerConfigurationProvider(
                rpc, new StubStateReader(ClprLedgerConfiguration.DEFAULT), CONTRACT_ADDRESS);

        assertThatThrownBy(() -> provider.provide(CommitmentLevel.FINALIZED))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Block 256 does not carry a header-mode QBFT validator list");
        assertThat(rpc.proofCallCount).isZero();
    }
}
