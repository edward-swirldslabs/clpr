// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.hiero.clpr.ClprLedgerConfiguration;
import org.hiero.clpr.ClprThrottles;
import org.hiero.clpr.ethereum.EthereumPosLedgerConfigurationPayload;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.ethereum.beacon.BeaconApiClient;
import org.hiero.clpr.relay.ethereum.beacon.BeaconBlockHeader;
import org.hiero.clpr.relay.ethereum.beacon.LightClientBootstrap;
import org.hiero.clpr.relay.ethereum.beacon.LightClientHeader;
import org.hiero.clpr.relay.ethereum.beacon.LightClientUpdate;
import org.hiero.clpr.relay.ethereum.beacon.SyncAggregate;
import org.hiero.clpr.relay.ethereum.beacon.SyncCommittee;
import org.hiero.clpr.relay.ethereum.ssz.Ssz;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.testfixtures.TestEvmJsonRpcClient;
import org.junit.jupiter.api.Test;

class EthereumPosLedgerConfigurationProviderTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static final String ZERO_HASH = "0x" + "00".repeat(32);
    private static final String ONE_HASH = "0x" + "00".repeat(31) + "01";
    private static final String MINER = "0x" + "ab".repeat(20);

    private static final Bytes GENESIS_VALIDATORS_ROOT = bytes(32, 0x4B);
    private static final Bytes FORK_VERSION = Bytes.wrap(new byte[] {0x05, 0x00, 0x00, 0x00});
    private static final Bytes AGGREGATE_PUBKEY = bytes(48, 0x77);
    private static final Bytes NEXT_AGGREGATE_PUBKEY = bytes(48, 0x99);
    private static final String FINALIZED_ROOT_HEX = "0x" + "ee".repeat(32);
    private static final long BOOTSTRAP_SLOT = 7_000_000L;
    private static final long SLOTS_PER_PERIOD = 8192L;
    private static final long EXPECTED_PERIOD = BOOTSTRAP_SLOT / SLOTS_PER_PERIOD;
    private static final long UPDATE_SLOT = BOOTSTRAP_SLOT + 1;

    private static final String SERVICE_ADDRESS = "0x" + "cd".repeat(20);
    private static final String SERVICE_CODE = "0x60016001556000";

    // Bootstrap header fields and the two SSZ branches the provider forwards verbatim.
    private static final BeaconBlockHeader ANCHOR_HEADER =
            new BeaconBlockHeader(BOOTSTRAP_SLOT, 11L, bytes(32, 1), bytes(32, 2), bytes(32, 3));
    private static final BeaconBlockHeader UPDATE_HEADER =
            new BeaconBlockHeader(UPDATE_SLOT, 12L, bytes(32, 5), bytes(32, 6), bytes(32, 7));
    private static final List<Bytes> CURRENT_BRANCH =
            List.of(bytes(32, 0x10), bytes(32, 0x11), bytes(32, 0x12), bytes(32, 0x13), bytes(32, 0x14));
    private static final List<Bytes> NEXT_BRANCH =
            List.of(bytes(32, 0x20), bytes(32, 0x21), bytes(32, 0x22), bytes(32, 0x23), bytes(32, 0x24));
    private static final SyncAggregate SYNC_AGGREGATE = new SyncAggregate(bytes(64, 0x01), bytes(256, 0x02));

    private static Bytes bytes(final int len, final int seed) {
        final byte[] b = new byte[len];
        for (int i = 0; i < len; i++) {
            b[i] = (byte) (seed + i * 31);
        }
        return Bytes.wrap(b);
    }

    private static SyncCommittee committee(final Bytes aggregate, final int pubkeySeed) {
        final List<Bytes> pubkeys = new ArrayList<>(Ssz.SYNC_COMMITTEE_SIZE);
        for (int i = 0; i < Ssz.SYNC_COMMITTEE_SIZE; i++) {
            pubkeys.add(bytes(48, pubkeySeed + i));
        }
        return new SyncCommittee(pubkeys, aggregate);
    }

    private static final class StubRpcClient extends TestEvmJsonRpcClient {
        private final Map<String, BlockHeader> headersByTag = new HashMap<>();
        final List<String> headerTags = new ArrayList<>();
        String lastCodeAddress;

        void setBlock(final String tag, final JsonNode block) {
            headersByTag.put(tag, EvmJsonRpcClient.blockHeaderFromJson(block));
        }

        @Override
        public BlockHeader ethGetBlockHeaderByNumber(final String blockTag) {
            headerTags.add(blockTag);
            final BlockHeader h = headersByTag.get(blockTag);
            if (h == null) {
                throw new AssertionError("unexpected block tag requested: " + blockTag);
            }
            return h;
        }

        @Override
        public String ethGetCode(final String address, final String blockTag) {
            this.lastCodeAddress = address;
            return SERVICE_CODE;
        }
    }

    private static final class StubStateReader implements ContractStateReader {
        private final ClprLedgerConfiguration config;
        String lastBlockTag;

        StubStateReader(final ClprLedgerConfiguration config) {
            this.config = config;
        }

        @Override
        public Optional<ClprChannel> readChannelState(final Bytes connectionId, final String blockTag) {
            throw new UnsupportedOperationException();
        }

        @Override
        public List<QueuedMessage> readQueuedMessages(
                final Bytes connectionId, final long fromId, final long toId, final String blockTag) {
            throw new UnsupportedOperationException();
        }

        @Override
        public ClprLedgerConfiguration readLedgerConfiguration(final CommitmentLevel commitmentLevel) {
            throw new AssertionError("provider must use the string-tag overload to pin the read to an exact block");
        }

        @Override
        public ClprLedgerConfiguration readLedgerConfiguration(final String blockTag) {
            this.lastBlockTag = blockTag;
            return config;
        }
    }

    private static final class StubBeaconClient extends BeaconApiClient {
        private final SyncCommittee current;
        private final SyncCommittee next;
        String lastBootstrapRoot;
        long lastUpdatesStartPeriod = -1;

        StubBeaconClient(final SyncCommittee current, final SyncCommittee next) {
            super("http://localhost:5052", 0, Duration.ofSeconds(1));
            this.current = current;
            this.next = next;
        }

        @Override
        public String getFinalizedBlockRootHex() {
            return FINALIZED_ROOT_HEX;
        }

        @Override
        public long getSlotsPerSyncCommitteePeriod() {
            return SLOTS_PER_PERIOD;
        }

        @Override
        public LightClientBootstrap getBootstrap(final String blockRootHex) {
            this.lastBootstrapRoot = blockRootHex;
            final var header = new LightClientHeader(ANCHOR_HEADER, bytes(32, 4), List.of(bytes(32, 0)));
            return new LightClientBootstrap(header, current, CURRENT_BRANCH);
        }

        @Override
        public List<LightClientUpdate> getUpdates(final long startPeriod, final int count) {
            this.lastUpdatesStartPeriod = startPeriod;
            final var attested = new LightClientHeader(UPDATE_HEADER, bytes(32, 8), List.of(bytes(32, 0)));
            return List.of(
                    new LightClientUpdate(attested, SYNC_AGGREGATE, UPDATE_SLOT + 1, null, null, next, NEXT_BRANCH));
        }

        @Override
        public Bytes getGenesisValidatorsRoot() {
            return GENESIS_VALIDATORS_ROOT;
        }

        @Override
        public Bytes getCurrentForkVersion() {
            return FORK_VERSION;
        }
    }

    @Test
    void provide_assemblesBootstrapPlusUpdatePayload() throws Exception {
        final var config = ClprLedgerConfiguration.newBuilder()
                .protocolVersion(1)
                .chainId("eip155:1")
                .serviceAddress(Bytes.wrap(new byte[] {0x12, 0x34}))
                .throttles(ClprThrottles.newBuilder().maxMessagesPerBundle(50).build())
                .build();
        final var stateReader = new StubStateReader(config);

        final var rpc = new StubRpcClient();
        rpc.setBlock("finalized", block("0x100", ONE_HASH, "0xdeadbeef", "0x65111111")); // 0x100 = 256

        final var current = committee(AGGREGATE_PUBKEY, 0);
        final var next = committee(NEXT_AGGREGATE_PUBKEY, 10_000);
        final var beacon = new StubBeaconClient(current, next);

        final var provider = new EthereumPosLedgerConfigurationProvider(rpc, stateReader, beacon, SERVICE_ADDRESS);
        final var ethPos = EthereumPosLedgerConfigurationPayload.PROTOBUF.parse(
                provider.provide(CommitmentLevel.FINALIZED).ethereumPosOrThrow());

        // Proof of stake has a real finalized checkpoint, so the head is read at the "finalized" tag, unlike QBFT.
        assertThat(rpc.headerTags).containsExactly("finalized");
        // Block pinning: contract read must use the exact resolved hex number, not the symbolic tag.
        assertThat(stateReader.lastBlockTag).isEqualTo("0x100");
        // Bootstrap must be fetched at the finalized block root the beacon node reports.
        assertThat(beacon.lastBootstrapRoot).isEqualTo(FINALIZED_ROOT_HEX);
        // The update must be requested for the bootstrap's own period.
        assertThat(beacon.lastUpdatesStartPeriod).isEqualTo(EXPECTED_PERIOD);
        // Code hash must be read at the configured service address.
        assertThat(rpc.lastCodeAddress).isEqualTo(SERVICE_ADDRESS);

        assertThat(ethPos.ledgerConfiguration()).isEqualTo(config);
        assertThat(ethPos.genesisValidatorsRoot()).isEqualTo(GENESIS_VALIDATORS_ROOT);
        assertThat(ethPos.forkVersion()).isEqualTo(FORK_VERSION);
        assertThat(ethPos.slot())
                .as("slot the current committee is current for (pins the period)")
                .isEqualTo(BOOTSTRAP_SLOT);

        // Current committee (bootstrap) + its branch + anchor header.
        assertThat(ethPos.syncCommittee().aggregatePubkey()).isEqualTo(AGGREGATE_PUBKEY);
        assertThat(ethPos.syncCommittee().pubkeys()).isEqualTo(current.pubkeys());
        assertThat(ethPos.currentSyncCommitteeBranch()).isEqualTo(CURRENT_BRANCH);
        assertThat(ethPos.anchorHeader().slot()).isEqualTo(BOOTSTRAP_SLOT);
        assertThat(ethPos.anchorHeader().stateRoot()).isEqualTo(ANCHOR_HEADER.stateRoot());
        assertThat(ethPos.anchorHeader().bodyRoot()).isEqualTo(ANCHOR_HEADER.bodyRoot());

        // Update: the signed header, the aggregate, the next committee + its branch.
        assertThat(ethPos.updateHeader().slot()).isEqualTo(UPDATE_SLOT);
        assertThat(ethPos.updateHeader().stateRoot()).isEqualTo(UPDATE_HEADER.stateRoot());
        assertThat(ethPos.syncAggregate().bits()).isEqualTo(SYNC_AGGREGATE.bits());
        assertThat(ethPos.syncAggregate().signature()).isEqualTo(SYNC_AGGREGATE.signature());
        assertThat(ethPos.nextSyncCommittee().aggregatePubkey()).isEqualTo(NEXT_AGGREGATE_PUBKEY);
        assertThat(ethPos.nextSyncCommittee().pubkeys()).isEqualTo(next.pubkeys());
        assertThat(ethPos.nextSyncCommitteeBranch()).isEqualTo(NEXT_BRANCH);

        // Code hash is keccak256 of the service account code.
        assertThat(ethPos.codeHash())
                .isEqualTo(Bytes.wrap(AbiCodec.Keccak256.keccak256(AbiCodec.fromHex(SERVICE_CODE))));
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
}
