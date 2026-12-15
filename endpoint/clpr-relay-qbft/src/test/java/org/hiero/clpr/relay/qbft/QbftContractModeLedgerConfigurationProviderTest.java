// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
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
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.EvmStorageMerkleProof;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.hiero.clpr.relay.evm.common.testfixtures.TestEvmJsonRpcClient;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ContractProof;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ProvenValidatorSet;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ValidatorSet;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

class QbftContractModeLedgerConfigurationProviderTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static final String ZERO_HASH = "0x" + "00".repeat(32);
    private static final String ONE_HASH = "0x" + "00".repeat(31) + "01";
    private static final String MINER = "0x" + "ab".repeat(20);
    private static final Address CONTRACT_ADDRESS = Address.fromHexString("0x" + "cc".repeat(20));
    private static final Address VALIDATOR_CONTRACT = Address.fromHexString("0x" + "dd".repeat(20));

    private static final class StubRpcClient extends TestEvmJsonRpcClient {
        private final Map<String, BlockHeader> headersByTag = new HashMap<>();
        private ProofResponse proofResponse;
        String[] lastProofStorageKeys;
        String lastProofBlockTag;
        int proofCallCount;

        void setBlock(final String tag, final JsonNode block) {
            headersByTag.put(tag, EvmJsonRpcClient.blockHeaderFromJson(block));
        }

        void setProofResponse(final JsonNode proof) {
            this.proofResponse = new ProofResponse(
                    EvmJsonRpcClient.accountProofFromJson(proof), EvmJsonRpcClient.storageProofFromJson(proof));
        }

        @Override
        public BlockHeader ethGetBlockHeaderByNumber(final String blockTag) {
            final BlockHeader h = headersByTag.get(blockTag);
            if (h == null) {
                throw new AssertionError("unexpected block tag requested: " + blockTag);
            }
            return h;
        }

        @Override
        public ProofResponse ethGetProof(final String address, final String[] storageKeys, final String blockTag) {
            this.lastProofStorageKeys = storageKeys;
            this.lastProofBlockTag = blockTag;
            this.proofCallCount++;
            if (proofResponse == null) {
                throw new AssertionError("no proof response stubbed");
            }
            return proofResponse;
        }
    }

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
            this.lastBlockTag = blockTag;
            return config;
        }
    }

    /**
     * A validator source whose array is {@link #DEFAULT_SET} at every block except those given an explicit
     * set with {@link #setAt}. The account proof it returns names the block it was proven at, so a test can
     * tell which block's proof ended up in the payload.
     */
    private static final class StubValidatorSource implements ValidatorContractProofSource {
        static final List<Address> DEFAULT_SET = List.of(Address.fromHexString("0x" + "11".repeat(20)));

        private final Map<Long, List<Address>> overrides = new HashMap<>();
        final List<BigInteger> requestedBlocks = new ArrayList<>();

        void setAt(final long blockNumber, final List<Address> members) {
            overrides.put(blockNumber, members);
        }

        /**
         * The config proof is checked by {@code verifyConfig}, which always needs the full array. The
         * account-only form is for a bundle's current block, so asking for it here is a bug.
         */
        @Override
        public Optional<AccountOnlyProof> proveAccountOnly(final BigInteger blockNumber) {
            throw new AssertionError("the config proof must carry the full array, not an account-only proof");
        }

        @Override
        public ProvenValidatorSet proveValidatorSet(final BigInteger blockNumber) {
            requestedBlocks.add(blockNumber);
            final var set = new ValidatorSet(overrides.getOrDefault(blockNumber.longValueExact(), DEFAULT_SET));
            final var proof = new ContractProof(
                    VALIDATOR_CONTRACT,
                    List.of(Bytes.wrap(blockNumber.toByteArray())),
                    Bytes.wrap(AbiCodec.encodeUint256(BigInteger.TWO)),
                    List.of(new EvmStorageMerkleProof(
                            ByteUtils.leftPad32(ByteUtils.fromPrefixedHex("0x02")),
                            List.of(ByteUtils.fromPrefixedHex("0xf8518080")))));
            return new ProvenValidatorSet(set, proof);
        }
    }

    @Test
    void provide_attachesContractModeValidatorSourceAndOmitsEpochHeader() throws Exception {
        final var config = ClprLedgerConfiguration.newBuilder()
                .protocolVersion(1)
                .chainId("eip155:1337")
                .serviceAddress(Bytes.wrap(new byte[] {0x12, 0x34}))
                .throttles(ClprThrottles.newBuilder().maxMessagesPerBundle(50).build())
                .build();
        final var stateReader = new StubStateReader(config);

        final var rpc = new StubRpcClient();
        rpc.setBlock("latest", block("0x100", ONE_HASH, "0xdeadbeef", "0x65111111"));
        final String serviceAddressSlotValue = "0x" + "12".repeat(20) + "00".repeat(11) + "28";
        rpc.setProofResponse(proof(serviceAddressSlotValue));

        final var validatorSource = new StubValidatorSource();
        final var provider =
                new QbftContractModeLedgerConfigurationProvider(rpc, stateReader, CONTRACT_ADDRESS, validatorSource);

        final var response = provider.provide(CommitmentLevel.FINALIZED);
        assertThat(response.qbft()).isNotNull();
        final var qbft = QbftLedgerConfigurationPayload.PROTOBUF.parse(response.qbftOrThrow());

        assertThat(stateReader.lastBlockTag).isEqualTo("0x100");
        assertThat(qbft.ledgerConfiguration()).isEqualTo(config);
        assertThat(qbft.currentBlockHeader()).isNotNull();

        // The array is proven at the head (the config block) and at its predecessor, to confirm the head
        // is not a change block.
        assertThat(validatorSource.requestedBlocks)
                .containsExactly(BigInteger.valueOf(0x100), BigInteger.valueOf(0xff));
        final var validatorSourcePayload = qbft.contractModeValidatorSource();
        assertThat(validatorSourcePayload).isNotNull();
        assertThat(validatorSourcePayload.validatorContractAddress()).isEqualTo(Bytes.wrap(VALIDATOR_CONTRACT.value()));
        assertThat(validatorSourcePayload.arraySlot()).isEqualTo(Bytes.wrap(AbiCodec.encodeUint256(BigInteger.TWO)));
        assertThat(validatorSourcePayload.validatorContractAccountProof())
                .containsExactly(Bytes.wrap(BigInteger.valueOf(0x100).toByteArray()));
        assertThat(validatorSourcePayload.validatorContractStorageProofs()).hasSize(1);

        assertThat(rpc.proofCallCount).isEqualTo(1);
        assertThat(rpc.lastProofBlockTag).isEqualTo("0x100");
    }

    private static final List<Address> SET_X = List.of(Address.fromHexString("0x" + "22".repeat(20)));
    private static final List<Address> SET_Y = List.of(Address.fromHexString("0x" + "33".repeat(20)));

    /** A provider over a fresh stub, ready for {@link #provideAt}. */
    private record Fixture(
            StubRpcClient rpc,
            StubStateReader stateReader,
            StubValidatorSource validatorSource,
            QbftContractModeLedgerConfigurationProvider provider) {}

    private static Fixture fixture() throws Exception {
        final var rpc = new StubRpcClient();
        rpc.setProofResponse(proof("0x00"));
        final var stateReader = new StubStateReader(ClprLedgerConfiguration.DEFAULT);
        final var validatorSource = new StubValidatorSource();
        return new Fixture(
                rpc,
                stateReader,
                validatorSource,
                new QbftContractModeLedgerConfigurationProvider(rpc, stateReader, CONTRACT_ADDRESS, validatorSource));
    }

    /** Registers the block at {@code number} under the head tag and, if different, under its own hex tag. */
    private static void addBlock(final StubRpcClient rpc, final long number, final boolean isHead) throws Exception {
        final String hex = "0x" + Long.toHexString(number);
        final var block = block(hex, ONE_HASH, "0xdeadbeef", "0x65111111");
        rpc.setBlock(hex, block);
        if (isHead) {
            rpc.setBlock("latest", block);
        }
    }

    private static Bytes headerRlp(final long number) throws Exception {
        return BlockHeaderRlpCodec.encodeRlp(EvmJsonRpcClient.blockHeaderFromJson(
                block("0x" + Long.toHexString(number), ONE_HASH, "0xdeadbeef", "0x65111111")));
    }

    @ParameterizedTest
    @EnumSource(CommitmentLevel.class)
    void provide_readsTheHeadAtLatestForEveryCommitmentLevel(final CommitmentLevel commitmentLevel) throws Exception {
        // The stub knows the head only as "latest" and fails on any other symbolic tag: Besu answers -39001
        // for "finalized" and "safe" on a QBFT chain.
        final var f = fixture();
        addBlock(f.rpc(), 0x100, true);

        f.provider().provide(commitmentLevel);

        assertThat(f.stateReader().lastBlockTag).isEqualTo("0x100");
        assertThat(f.rpc().lastProofBlockTag).isEqualTo("0x100");
    }

    @Test
    void provide_stepsBackWhenTheHeadIsAValidatorSetChangeBlock() throws Exception {
        final var f = fixture();
        addBlock(f.rpc(), 0x100, true);
        addBlock(f.rpc(), 0xff, false);
        // The array first holds SET_X at 0x100: that block was sealed by the old set, so the verifier's
        // quorum check against array(0x100) would fail. Block 0xff (array == array(0xfe)) is usable.
        f.validatorSource().setAt(0x100, SET_X);

        final var qbft = QbftLedgerConfigurationPayload.PROTOBUF.parse(
                f.provider().provide(CommitmentLevel.FINALIZED).qbftOrThrow());

        assertThat(f.stateReader().lastBlockTag).isEqualTo("0xff");
        assertThat(f.rpc().lastProofBlockTag).isEqualTo("0xff");
        assertThat(qbft.currentBlockHeader().rlp()).isEqualTo(headerRlp(0xff));
        assertThat(qbft.contractModeValidatorSource().validatorContractAccountProof())
                .containsExactly(Bytes.wrap(BigInteger.valueOf(0xff).toByteArray()));
        // Header, state, service proof and validator proof all name the stepped-back block, and the validator
        // proof carries the array (not just the account), as verifyConfig requires.
        assertThat(qbft.contractModeValidatorSource().validatorContractStorageProofs())
                .isNotEmpty();
        assertThat(f.validatorSource().requestedBlocks).contains(BigInteger.valueOf(0xff));
    }

    @Test
    void provide_stepsBackOverConsecutiveChangeBlocks() throws Exception {
        final var f = fixture();
        addBlock(f.rpc(), 0x100, true);
        addBlock(f.rpc(), 0xff, false);
        addBlock(f.rpc(), 0xfe, false);
        f.validatorSource().setAt(0x100, SET_X);
        f.validatorSource().setAt(0xff, SET_Y);

        f.provider().provide(CommitmentLevel.FINALIZED);

        // 0x100 and 0xff both differ from their predecessors; 0xfe (default) equals 0xfd (default).
        assertThat(f.stateReader().lastBlockTag).isEqualTo("0xfe");
        assertThat(f.rpc().lastProofBlockTag).isEqualTo("0xfe");
    }

    @Test
    void provide_givesUpAfterTheWalkbackLimitWithContext() throws Exception {
        final var f = fixture();
        addBlock(f.rpc(), 0x100, true);
        for (int k = 1; k <= QbftContractModeLedgerConfigurationProvider.MAX_CONFIG_BLOCK_WALKBACK + 2; k++) {
            addBlock(f.rpc(), 0x100 - k, false);
        }
        // Every block's array differs from its predecessor's.
        for (int k = 0; k <= QbftContractModeLedgerConfigurationProvider.MAX_CONFIG_BLOCK_WALKBACK + 3; k++) {
            f.validatorSource()
                    .setAt(
                            0x100 - k,
                            List.of(Address.fromHexString(
                                    "0x" + String.format("%02x", k + 1).repeat(20))));
        }

        assertThatThrownBy(() -> f.provider().provide(CommitmentLevel.FINALIZED))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("all validator-set change blocks")
                .hasMessageContaining("last 33 blocks");
    }

    @Test
    void provide_failsWhenTheHeadIsTheGenesisBlock() throws Exception {
        final var f = fixture();
        addBlock(f.rpc(), 0, true);

        assertThatThrownBy(() -> f.provider().provide(CommitmentLevel.FINALIZED))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("cannot be a config header");
    }

    private static JsonNode block(
            final String number, final String hash, final String extraData, final String timestamp) throws Exception {
        return MAPPER.readTree("""
                {
                  "parentHash":            "%s",
                  "sha3Uncles":            "%s",
                  "miner":                 "%s",
                  "stateRoot":             "%s",
                  "transactionsRoot":      "%s",
                  "receiptsRoot":          "%s",
                  "logsBloom":             "0x%s",
                  "difficulty":            "0x00",
                  "number":                "%s",
                  "gasLimit":              "0x1000",
                  "gasUsed":               "0x800",
                  "timestamp":             "%s",
                  "extraData":             "%s",
                  "mixHash":               "%s",
                  "nonce":                 "0x0000000000000000",
                  "baseFeePerGas":         "0x07",
                  "withdrawalsRoot":       null,
                  "parentBeaconBlockRoot": null,
                  "hash":                  "%s"
                }
                """.formatted(
                        ZERO_HASH,
                        ZERO_HASH,
                        MINER,
                        ZERO_HASH,
                        ZERO_HASH,
                        ZERO_HASH,
                        "00".repeat(256),
                        number,
                        timestamp,
                        extraData,
                        ZERO_HASH,
                        hash));
    }

    private static JsonNode proof(final String storageValue) throws Exception {
        return MAPPER.readTree("""
                {
                  "nonce":       "0x01",
                  "balance":     "0x00",
                  "storageHash": "%s",
                  "codeHash":    "%s",
                  "accountProof": [
                    "0xf8518080",
                    "0xf85180"
                  ],
                  "storageProof": [
                    { "key": "0x0000000000000000000000000000000000000000000000000000000000000015", "value": "%s", "proof": ["0xf8518080", "0xe2a0"] }
                  ]
                }
                """.formatted(ZERO_HASH, ONE_HASH, storageValue));
    }
}
