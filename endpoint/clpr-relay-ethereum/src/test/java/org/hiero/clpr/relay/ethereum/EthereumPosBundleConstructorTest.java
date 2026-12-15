// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum;

import static org.assertj.core.api.Assertions.assertThat;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Optional;
import org.hiero.clpr.BundleRequest;
import org.hiero.clpr.ClprBundleContent;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprEndpointManifest;
import org.hiero.clpr.ClprLedgerConfiguration;
import org.hiero.clpr.ClprMessagePayload;
import org.hiero.clpr.ClprMessageValue;
import org.hiero.clpr.relay.core.BundleConstructor;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.core.testfixtures.BundleConstructorManifestContract;
import org.hiero.clpr.relay.ethereum.beacon.BeaconApiClient;
import org.hiero.clpr.relay.ethereum.beacon.BeaconBlockHeader;
import org.hiero.clpr.relay.ethereum.beacon.LightClientBootstrap;
import org.hiero.clpr.relay.ethereum.beacon.LightClientHeader;
import org.hiero.clpr.relay.ethereum.beacon.LightClientUpdate;
import org.hiero.clpr.relay.ethereum.beacon.SyncAggregate;
import org.hiero.clpr.relay.ethereum.beacon.SyncCommittee;
import org.hiero.clpr.relay.ethereum.ssz.Ssz;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.BlockHeaderRlpCodec;
import org.hiero.clpr.relay.evm.common.ByteUtils;
import org.hiero.clpr.relay.evm.common.RlpReader;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;

class EthereumPosBundleConstructorTest {

    private static final String CONTRACT = "0x" + "cc".repeat(20);
    private static final Bytes CONNECTION_ID = Bytes.wrap(new byte[32]);
    // BLS12-381 G1 generator point, ZCash compressed (valid for decompressG1ToEip2537)
    private static final Bytes G1_COMPRESSED = Bytes.wrap(HexFormat.of()
            .parseHex("97f1d3a73197d7942695638c4fa9ac0f"
                    + "c3688c4f9774b905a14e3a3f171bac58"
                    + "6c55e83ff97a1aeffb3af00adb22c6bb"));

    private static Bytes det(final int len, final int seed) {
        final byte[] b = new byte[len];
        for (int i = 0; i < len; i++) {
            b[i] = (byte) (seed + i * 31);
        }
        return Bytes.wrap(b);
    }

    // ── Gloas execution-proof fixture ──────────────────────────────────────────────
    // A canonical EVM header whose keccak(RLP) is the execution block hash the beacon commits to; the stub
    // RPC returns it by hash so the relay's keccak(headerRlp)==blockHash self-check passes.
    private static final BlockHeader GLOAS_EVM_HEADER = sampleEvmHeader();
    private static final byte[] GLOAS_HEADER_RLP =
            BlockHeaderRlpCodec.encodeRlp(GLOAS_EVM_HEADER).toByteArray();
    private static final Bytes GLOAS_BLOCK_HASH = Bytes.wrap(AbiCodec.Keccak256.keccak256(GLOAS_HEADER_RLP));
    private static final List<Bytes> GLOAS_EXEC_BRANCH = gloasBranch();

    private static List<Bytes> gloasBranch() {
        final List<Bytes> branch = new java.util.ArrayList<>();
        for (int i = 0; i < Ssz.EXECUTION_BLOCK_HASH_BRANCH_DEPTH_GLOAS; i++) {
            branch.add(det(32, 0xB0 + i));
        }
        return List.copyOf(branch);
    }

    /**
     * A Gloas {@link LightClientHeader} at {@code slot} whose depth-11 branch folds {@link #GLOAS_BLOCK_HASH}
     * to its beacon bodyRoot — usable as both the attested and finalized header of a delivery/rotation.
     */
    private static LightClientHeader gloasHeader(final long slot) {
        final byte[][] branch = new byte[GLOAS_EXEC_BRANCH.size()][];
        for (int i = 0; i < branch.length; i++) {
            branch[i] = GLOAS_EXEC_BRANCH.get(i).toByteArray();
        }
        final byte[] bodyRoot =
                Ssz.branchRoot(GLOAS_BLOCK_HASH.toByteArray(), branch, Ssz.EXECUTION_BLOCK_HASH_LEAF_INDEX_GLOAS);
        final BeaconBlockHeader beacon =
                new BeaconBlockHeader(slot, 11L, det(32, 0x31), det(32, 0x32), Bytes.wrap(bodyRoot));
        return new LightClientHeader(beacon, GLOAS_BLOCK_HASH, GLOAS_EXEC_BRANCH);
    }

    /**
     * A steady-state finality update whose attested header == finalized header (both self-consistent), so
     * the finalized header's depth-9 branch folds the execution state root to its bodyRoot.
     */
    private static LightClientUpdate selfConsistentUpdate() {
        final LightClientHeader header = gloasHeader(7_000_000L);
        final SyncAggregate aggregate = new SyncAggregate(det(64, 0x40), det(96, 0x50));
        final List<Bytes> finalityBranch =
                List.of(det(32, 0x61), det(32, 0x62), det(32, 0x63), det(32, 0x64), det(32, 0x65), det(32, 0x66));
        return new LightClientUpdate(header, aggregate, 7_000_001L, header, finalityBranch, null, null);
    }

    private static final class StubBeaconClient extends BeaconApiClient {
        private final LightClientUpdate update;

        StubBeaconClient(final LightClientUpdate update) {
            super("http://localhost:5052", 0, Duration.ofSeconds(1));
            this.update = update;
        }

        @Override
        public LightClientUpdate getFinalityUpdate() {
            return update;
        }

        @Override
        public List<LightClientUpdate> getUpdates(final long startPeriod, final int count) {
            final var list = new ArrayList<LightClientUpdate>(count);
            for (int i = 0; i < count; i++) {
                list.add(rotatingUpdate((startPeriod + i) * PERIOD_SLOTS));
            }
            return list;
        }

        @Override
        public String getFinalizedBlockRootHex() {
            return "0x" + "ab".repeat(32);
        }

        @Override
        public LightClientBootstrap getBootstrap(final String blockRootHex) {
            return new LightClientBootstrap(update.attestedHeader(), sampleCommittee(), List.of(det(32, 1)));
        }

        @Override
        public long getSlotsPerSyncCommitteePeriod() {
            return PERIOD_SLOTS;
        }
    }

    private static class StubRpcClient extends EvmJsonRpcClient {
        private final org.hiero.clpr.relay.evm.common.model.BlockHeader byHashHeader;

        StubRpcClient() {
            this(null);
        }

        StubRpcClient(final org.hiero.clpr.relay.evm.common.model.BlockHeader byHashHeader) {
            super("http://localhost:8545", 0, Duration.ofSeconds(1));
            this.byHashHeader = byHashHeader;
        }

        @Override
        public org.hiero.clpr.relay.evm.common.model.BlockHeader ethGetBlockHeaderByHash(final String blockHash) {
            if (byHashHeader == null) {
                throw new UnsupportedOperationException("no by-hash header configured");
            }
            return byHashHeader;
        }

        @Override
        public ProofResponse ethGetProof(final String address, final String[] storageKeys, final String blockTag) {
            final List<Bytes> accountProof =
                    List.of(ByteUtils.fromPrefixedHex("0xf8518080"), ByteUtils.fromPrefixedHex("0xf85180"));
            final var entries = new ArrayList<ProofResponse.StorageProofEntry>();
            for (final String key : storageKeys) {
                entries.add(new ProofResponse.StorageProofEntry(
                        ByteUtils.fromPrefixedHex(key),
                        ByteUtils.fromPrefixedHex("0xff"),
                        List.of(ByteUtils.fromPrefixedHex("0xf8518080"), ByteUtils.fromPrefixedHex("0xe2a0"))));
            }
            return new ProofResponse(accountProof, List.copyOf(entries));
        }
    }

    private static ClprChannel channel() {
        return ClprChannel.newBuilder()
                .channelId(CONNECTION_ID)
                .nextMessageId(2L)
                .sentRunningHash(Bytes.wrap(new byte[32]))
                .receivedMessageId(1L)
                .receivedRunningHash(Bytes.wrap(new byte[32]))
                .status(ClprChannelStatus.ACTIVE)
                .trustAnchorId(Bytes.fromHex("00"))
                .build();
    }

    private static ContractStateReader.QueuedMessage message(final long id) {
        final ClprMessageValue value = ClprMessageValue.newBuilder()
                .payload(ClprMessagePayload.newBuilder().build())
                .runningHashAfterProcessing(Bytes.wrap(new byte[32]))
                .build();
        return new ContractStateReader.QueuedMessage(BigInteger.valueOf(id), value);
    }

    /** A state reader returning the fixed channel + queued messages {@code createBundle} reads. */
    private static final class StubStateReader implements ContractStateReader {
        private final Optional<ClprChannel> channelState;
        private final List<QueuedMessage> messages;

        StubStateReader() {
            this(Optional.of(channel()), List.of(message(1)));
        }

        StubStateReader(final Optional<ClprChannel> channelState, final List<QueuedMessage> messages) {
            this.channelState = channelState;
            this.messages = messages;
        }

        @Override
        public Optional<ClprChannel> readChannelState(final Bytes id, final String blockTag) {
            return channelState;
        }

        @Override
        public List<QueuedMessage> readQueuedMessages(
                final Bytes id, final long fromId, final long toId, final String blockTag) {
            return messages;
        }

        @Override
        public ClprLedgerConfiguration readLedgerConfiguration(final CommitmentLevel commitmentLevel) {
            return ClprLedgerConfiguration.DEFAULT;
        }

        @Override
        public ClprEndpointManifest readEndpointManifest(final String blockTag) {
            return ClprEndpointManifest.DEFAULT;
        }
    }

    /** A request from {@code fromMessageId} carrying the given remote-anchor period + peer manifest version. */
    private static BundleRequest request(
            final long currentReceivedMessageId, final long remotePeriod, final long manifestVersion) {
        return BundleRequest.newBuilder()
                .currentReceivedMessageId(currentReceivedMessageId)
                .currentStatus(ClprChannelStatus.ACTIVE)
                .currentTrustAnchorId(encodedPeriod(remotePeriod))
                .currentEndpointManifestVersion(manifestVersion)
                .build();
    }

    /** The sync-committee period as an 8-byte big-endian trust-anchor id (see {@code remotePeriodFromRequest}). */
    private static Bytes encodedPeriod(final long period) {
        return Bytes.wrap(ByteBuffer.allocate(Long.BYTES).putLong(period).array());
    }

    private static final long PERIOD_SLOTS = 32L * 256L;

    /** The sync-committee period the sample updates (slot 7_000_000) sit in: 7_000_000 / 8192. */
    private static final long SAMPLE_PERIOD = 7_000_000L / PERIOD_SLOTS;

    /** Decodes the uint64 slot (field 0) from an RLP-encoded beacon header's field list. */
    private static long slotOf(final List<Bytes> beaconHeaderFields) {
        return new BigInteger(1, RlpReader.bytesValue(beaconHeaderFields.get(0)).toByteArray()).longValueExact();
    }

    private static SyncCommittee sampleCommittee() {
        final List<Bytes> pubkeys = new ArrayList<>(512);
        for (int i = 0; i < 512; i++) {
            pubkeys.add(G1_COMPRESSED);
        }
        // The aggregate must be a real compressed G1 point: the rotation encoder decompresses it to the
        // EIP-2537 uncompressed form it ships, so a non-point sentinel would fail decompression.
        return new SyncCommittee(pubkeys, G1_COMPRESSED);
    }

    /**
     * A self-consistent finality update at {@code slot} that also carries a finalized header (== attested)
     * and a next_sync_committee + depth-6 branch — usable as both the finality update and the committee
     * (rotation) update in the stub.
     */
    private static LightClientUpdate rotatingUpdate(final long slot) {
        final LightClientHeader header = gloasHeader(slot);
        final SyncAggregate aggregate = new SyncAggregate(det(64, 0x40), det(96, 0x50));
        final List<Bytes> finalityBranch =
                List.of(det(32, 0x61), det(32, 0x62), det(32, 0x63), det(32, 0x64), det(32, 0x65), det(32, 0x66));
        final List<Bytes> nextBranch = List.of(det(32, 1), det(32, 2), det(32, 3), det(32, 4), det(32, 5), det(32, 6));
        return new LightClientUpdate(
                header, aggregate, slot + 1, header, finalityBranch, sampleCommittee(), nextBranch);
    }

    /**
     * A finality update (no next committee) whose attested + finalized header is at {@code attestedSlot} but
     * whose {@code signatureSlot} is {@code attestedSlot + 1} — a boundary when {@code attestedSlot} is the last
     * slot of a period, so the aggregate was signed by the next period's committee.
     */
    private static LightClientUpdate boundaryFinalityUpdate(final long attestedSlot) {
        final LightClientHeader header = gloasHeader(attestedSlot);
        final SyncAggregate aggregate = new SyncAggregate(det(64, 0x40), det(96, 0x50));
        final List<Bytes> finalityBranch =
                List.of(det(32, 0x61), det(32, 0x62), det(32, 0x63), det(32, 0x64), det(32, 0x65), det(32, 0x66));
        return new LightClientUpdate(header, aggregate, attestedSlot + 1, header, finalityBranch, null, null);
    }

    private static final class MutableStubBeaconClient extends BeaconApiClient {
        LightClientUpdate finalityUpdate;

        private final LightClientUpdate periodUpdate;

        MutableStubBeaconClient(final LightClientUpdate periodUpdate) {
            super("http://localhost:5052", 0, Duration.ofSeconds(1));
            this.periodUpdate = periodUpdate;
            this.finalityUpdate = periodUpdate;
        }

        @Override
        public LightClientUpdate getFinalityUpdate() {
            return finalityUpdate;
        }

        @Override
        public List<LightClientUpdate> getUpdates(final long startPeriod, final int count) {
            final var list = new java.util.ArrayList<LightClientUpdate>(count);
            for (int i = 0; i < count; i++) {
                list.add(rotatingUpdate((startPeriod + i) * PERIOD_SLOTS));
            }
            return list;
        }

        @Override
        public String getFinalizedBlockRootHex() {
            return "0x" + "ab".repeat(32);
        }

        @Override
        public LightClientBootstrap getBootstrap(final String blockRootHex) {
            // Guards the fix: a beacon node only serves bootstrap for the finalized root, so the committee
            // sourcing must never bootstrap at an arbitrary (attested) header.
            if (!blockRootHex.equals(getFinalizedBlockRootHex())) {
                throw new AssertionError(
                        "bootstrap must be fetched at the finalized root, not an attested header: " + blockRootHex);
            }
            return new LightClientBootstrap(periodUpdate.attestedHeader(), sampleCommittee(), List.of(det(32, 1)));
        }

        @Override
        public long getSlotsPerSyncCommitteePeriod() {
            return PERIOD_SLOTS;
        }
    }

    @Test
    void packsOneRotationThenDeliversAtTheCurrentPeriod() {
        final var stub = new MutableStubBeaconClient(rotatingUpdate(854 * PERIOD_SLOTS));
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT), 10, new StubRpcClient(GLOAS_EVM_HEADER), stub, new StubStateReader());

        // Cycle 1: chain still in period 854, anchor (from the request) at 854 → no rotation.
        stub.finalityUpdate = rotatingUpdate(854 * PERIOD_SLOTS);
        final List<Bytes> steady = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload());
        assertThat(RlpReader.splitList(steady.get(0)))
                .as("rotations empty in steady state")
                .isEmpty();

        // Cycle 2: chain advanced to period 856, anchor still 854. The anchor window {854 (current),
        // 855 (next)} already trusts 855, so reaching 856 needs exactly ONE rotation — attested in 855
        // (window.period + 1), installing the committee for 856 — after which the delivery is at 856.
        stub.finalityUpdate = rotatingUpdate(856 * PERIOD_SLOTS);
        final List<Bytes> top = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload());
        final List<Bytes> rotations = RlpReader.splitList(top.get(0));
        assertThat(rotations).as("one committee rotation").hasSize(1);

        final List<Bytes> rotation = RlpReader.splitList(rotations.get(0));
        assertThat(rotation).as("rotation tuple of 7 fields").hasSize(7);

        // nextCommittee is the lean [pubkeysRoot(32), aggregate(128)] — the 512 explicit keys never ship.
        final List<Bytes> nextCommittee = RlpReader.splitList(rotation.get(5));
        assertThat(nextCommittee).as("nextCommittee [pubkeysRoot, aggregate]").hasSize(2);
        assertThat(RlpReader.bytesValue(nextCommittee.get(0)).toByteArray())
                .as("pubkeysRoot is the 32-byte SSZ root of the committee's 512 pubkeys")
                .isEqualTo(sampleCommittee().pubkeysRoot().toByteArray());
        assertThat(RlpReader.bytesValue(nextCommittee.get(1)).toByteArray())
                .as("aggregate is a 128-byte EIP-2537 uncompressed G1 point")
                .hasSize(128);
        assertThat(RlpReader.splitList(rotation.get(6)))
                .as("depth-6 nextCommitteeBranch")
                .hasSize(6);

        // Single-source consistency: within a rotation step the committee branch and the finality branch
        // fold to ONE attested header — the period-855 committee update (window.period + 1). Its attested
        // header (field 0) and the bare finalized header (field 3) therefore both sit in period 855.
        assertThat(slotOf(RlpReader.splitList(rotation.get(0))))
                .as("rotation attested header in period 855 (window.period + 1)")
                .isEqualTo(855 * PERIOD_SLOTS);
        final List<Bytes> rotationFinalized = RlpReader.splitList(rotation.get(3));
        assertThat(rotationFinalized)
                .as("rotation finalizedHeader is the bare 5-field beacon header")
                .hasSize(5);
        assertThat(slotOf(rotationFinalized))
                .as("rotation finalized header in period 855 (same update as the committee branch)")
                .isEqualTo(855 * PERIOD_SLOTS);

        // The delivery is at the current period (856), verifiable by the committee the peer trusts after the
        // rotation — so messages are delivered fresh, not staled to the rotation's period.
        final List<Bytes> delivery = RlpReader.splitList(top.get(1));
        assertThat(slotOf(RlpReader.splitList(delivery.get(0))))
                .as("delivery attested header at the current period 856")
                .isEqualTo(856 * PERIOD_SLOTS);
    }

    @Test
    void packsMultipleRotationsUpToTheCurrentPeriod() {
        final var stub = new MutableStubBeaconClient(rotatingUpdate(854 * PERIOD_SLOTS));
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT), 10, new StubRpcClient(GLOAS_EVM_HEADER), stub, new StubStateReader());

        // Chain at period 858, peer anchor at 854. The window {854, 855} already trusts 855, so catching up
        // to 858 needs three rotations attested in 855 -> 856 -> 857 (window.period + 1 at each step,
        // installing 856, 857, 858), after which the delivery is at 858.
        stub.finalityUpdate = rotatingUpdate(858 * PERIOD_SLOTS);
        final List<Bytes> top = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload());

        final List<Bytes> rotations = RlpReader.splitList(top.get(0));
        assertThat(rotations).as("three committee rotations").hasSize(3);

        // Rotation i is attested in period 855+i: both its attested and finalized headers sit in that period,
        // and it carries a next committee (2 fields) + depth-6 branch.
        for (int i = 0; i < 3; i++) {
            final List<Bytes> rotation = RlpReader.splitList(rotations.get(i));
            assertThat(rotation).hasSize(7);
            assertThat(slotOf(RlpReader.splitList(rotation.get(0))))
                    .as("rotation %d attested period", i)
                    .isEqualTo((855 + i) * PERIOD_SLOTS);
            assertThat(slotOf(RlpReader.splitList(rotation.get(3))))
                    .as("rotation %d finalized period (bare beacon header)", i)
                    .isEqualTo((855 + i) * PERIOD_SLOTS);
            assertThat(RlpReader.splitList(rotation.get(5))).hasSize(2);
            assertThat(RlpReader.splitList(rotation.get(6))).hasSize(6);
        }

        final List<Bytes> delivery = RlpReader.splitList(top.get(1));
        assertThat(slotOf(RlpReader.splitList(delivery.get(0))))
                .as("delivery attested header at the current period 858")
                .isEqualTo(858 * PERIOD_SLOTS);
    }

    @Test
    void capExactlyReached_stillDeliversAtCurrentPeriod() {
        // Boundary of the cap: periodsBehind == cap means one bundle still reaches the current period and
        // delivers there (two-element [rotations, delivery]) — the rotation-only path is NOT taken. Anchor 854,
        // chain at 858, cap 3 → periodsBehind = 858 - 854 - 1 = 3 == cap.
        final var stub = new MutableStubBeaconClient(rotatingUpdate(854 * PERIOD_SLOTS));
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT),
                10,
                new StubRpcClient(GLOAS_EVM_HEADER),
                stub,
                new StubStateReader(),
                3);

        stub.finalityUpdate = rotatingUpdate(858 * PERIOD_SLOTS);
        final List<Bytes> top = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload());

        assertThat(top).as("normal catch-up payload is [rotations, delivery]").hasSize(2);
        assertThat(RlpReader.splitList(top.get(0)))
                .as("three rotations (855,856,857)")
                .hasSize(3);
        assertThat(slotOf(RlpReader.splitList(RlpReader.splitList(top.get(1)).get(0))))
                .as("delivery at the current period 858")
                .isEqualTo(858 * PERIOD_SLOTS);
    }

    @Test
    void deliverySourcesSigningCommitteeFromNextPeriodAtABoundary() {
        // Boundary: the attested header is in the LAST slot of period 854, but the sync aggregate was signed in
        // period 855 (signatureSlot = attestedSlot + 1). The signer is therefore period 854's *next* committee
        // (= period 855's committee), sourced from the period-854 update's next_sync_committee — because the
        // signature period (855) differs from the finalized period (854). The stub's getBootstrap asserts it is
        // only ever called with the finalized root, guarding that no attested-header bootstrap is attempted.
        final long attestedSlot = 855 * PERIOD_SLOTS - 1;
        final LightClientUpdate boundary = boundaryFinalityUpdate(attestedSlot);
        final var stub = new MutableStubBeaconClient(boundary);
        stub.finalityUpdate = boundary;
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT), 10, new StubRpcClient(GLOAS_EVM_HEADER), stub, new StubStateReader());

        // Chain finalized in period 854, anchor at 854 → no rotations; delivery sourced from the (boundary)
        // finality update, whose committee comes from getUpdates(854).nextSyncCommittee().
        final Bytes payload =
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload();
        assertThat(payload.length())
                .as("boundary delivery still builds (committee sourced from the next-period update)")
                .isPositive();

        final List<Bytes> delivery =
                RlpReader.splitList(RlpReader.splitList(payload).get(1));
        assertThat(slotOf(RlpReader.splitList(delivery.get(0))) / PERIOD_SLOTS)
                .as("attested header in period 854")
                .isEqualTo(854L);
        final long sigSlot =
                new BigInteger(1, RlpReader.bytesValue(delivery.get(1)).toByteArray()).longValueExact();
        assertThat(sigSlot / PERIOD_SLOTS).as("signature in period 855").isEqualTo(855L);
    }

    @Test
    void capsRotationsAtMaxRotationsPerBundleAndEmitsRotationOnly() {
        final var stub = new MutableStubBeaconClient(rotatingUpdate(854 * PERIOD_SLOTS));
        // Cap at two rotations per bundle.
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT),
                10,
                new StubRpcClient(GLOAS_EVM_HEADER),
                stub,
                new StubStateReader(),
                2);

        // Chain at period 858, peer anchor at 854. Uncapped this would need three rotations (855, 856, 857);
        // capped to two (attested in 855, 856), the post-rotation window is {856, 857}, which is still behind
        // the current finalized period 858. A delivery here would have to anchor at a historical block, so the
        // bundle is ROTATION-ONLY: a single-element top list [rotations] with the two rotations and NO delivery.
        // The next bundle continues the catch-up from the advanced anchor 856.
        stub.finalityUpdate = rotatingUpdate(858 * PERIOD_SLOTS);
        final List<Bytes> top = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload());

        assertThat(top)
                .as("rotation-only payload is a single-element top list [rotations]")
                .hasSize(1);
        final List<Bytes> rotations = RlpReader.splitList(top.get(0));
        assertThat(rotations).as("rotations capped at maxRotationsPerBundle=2").hasSize(2);
        // Each rotation tuple's field 0 is its attested beacon header; rotation i is attested in period 855 + i.
        assertThat(slotOf(RlpReader.splitList(
                        RlpReader.splitList(rotations.get(0)).get(0))))
                .as("first rotation attested in period 855")
                .isEqualTo(855 * PERIOD_SLOTS);
        assertThat(slotOf(RlpReader.splitList(
                        RlpReader.splitList(rotations.get(1)).get(0))))
                .as("second rotation attested in period 856")
                .isEqualTo(856 * PERIOD_SLOTS);
    }

    @Test
    void packsFourRotationsWhenTheVerifierIsFourPeriodsBehindTheWindow() {
        final var stub = new MutableStubBeaconClient(rotatingUpdate(854 * PERIOD_SLOTS));
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT), 10, new StubRpcClient(GLOAS_EVM_HEADER), stub, new StubStateReader());

        // Chain at period 859, peer anchor at 854. The window {854 (current), 855 (next)} already trusts 855,
        // so catching up to 859 needs FOUR rotations attested in 855 -> 856 -> 857 -> 858 (installing the
        // committees for 856, 857, 858, 859), after which the delivery is at the current period 859.
        stub.finalityUpdate = rotatingUpdate(859 * PERIOD_SLOTS);
        final List<Bytes> top = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload());

        final List<Bytes> rotations = RlpReader.splitList(top.get(0));
        assertThat(rotations).as("four committee rotations").hasSize(4);
        for (int i = 0; i < 4; i++) {
            final List<Bytes> rotation = RlpReader.splitList(rotations.get(i));
            assertThat(slotOf(RlpReader.splitList(rotation.get(0))))
                    .as("rotation %d attested in period %d", i, 855 + i)
                    .isEqualTo((855 + i) * PERIOD_SLOTS);
        }
        final List<Bytes> delivery = RlpReader.splitList(top.get(1));
        assertThat(slotOf(RlpReader.splitList(delivery.get(0))))
                .as("delivery attested header at the current period 859")
                .isEqualTo(859 * PERIOD_SLOTS);
    }

    @Test
    void catchesUpOverMultipleBundlesWhenFiftyPeriodsBehindAndEachBundleFitsTwentyFive() {
        // The verifier is 50 periods behind (anchor 854, chain 904) but a single bundle fits only 25 rotations,
        // so the relay catches up with successive trust-rotating bundles: each bundle advances the peer's
        // on-chain anchor by its rotations, and the next bundle is built from that advanced anchor until the
        // peer is current. This drives the createBundle catch-up loop by feeding each bundle's resulting anchor
        // period into the next request.
        final var stub = new MutableStubBeaconClient(rotatingUpdate(854 * PERIOD_SLOTS));
        stub.finalityUpdate = rotatingUpdate(904 * PERIOD_SLOTS);
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT),
                10,
                new StubRpcClient(GLOAS_EVM_HEADER),
                stub,
                new StubStateReader(),
                25,
                // the fixture's committee has far more non-signers than a real one, so its rotations are large
                Long.MAX_VALUE);

        // Bundle 1 from anchor 854: capped to 25 rotations (attested 855..879). The post-rotation window {879,
        // 880} is still behind the current period 904, so bundle 1 is ROTATION-ONLY (single-element top list,
        // no delivery); applying its rotations advances the peer's on-chain anchor to period 879.
        final List<Bytes> bundle1 = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload());
        assertThat(bundle1).as("bundle 1 is rotation-only (no delivery item)").hasSize(1);
        assertThat(RlpReader.splitList(bundle1.get(0)))
                .as("bundle 1 capped at 25 rotations")
                .hasSize(25);

        // Bundle 2 from the advanced anchor 879: the remaining 24 rotations (attested 880..903) reach 904,
        // delivered at the current period 904 — the peer is up to date in two bundles.
        final List<Bytes> bundle2 = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, request(0L, 879L, 0L)).bundlePayload());
        assertThat(RlpReader.splitList(bundle2.get(0)))
                .as("bundle 2 carries the remaining 24 rotations")
                .hasSize(24);
        assertThat(slotOf(
                        RlpReader.splitList(RlpReader.splitList(bundle2.get(1)).get(0))))
                .as("bundle 2 delivers at the current period 904")
                .isEqualTo(904 * PERIOD_SLOTS);
    }

    @Test
    void emitsNothingWhenEvenTheSmallestBundleExceedsMaxBundleSize() {
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT),
                10,
                new StubRpcClient(GLOAS_EVM_HEADER),
                new StubBeaconClient(selfConsistentUpdate()),
                new StubStateReader(),
                EthereumPosBundleConstructor.DEFAULT_MAX_ROTATIONS_PER_BUNDLE,
                1L);

        assertThat(constructor
                        .createBundle(CONNECTION_ID, request(0L, SAMPLE_PERIOD, 0L))
                        .bundlePayload()
                        .length())
                .isZero();
    }

    @Test
    void shrinksTheRotationCountWhenTheBundleExceedsMaxBundleSize() {
        // 50 periods behind with a 25-rotation cap; the fixture's rotations are ~100 KB each, so the 25-rotation
        // bundle (~2.7 MB) is over the 1.5 MB limit. The constructor must retry smaller, not send nothing.
        final var stub = new MutableStubBeaconClient(rotatingUpdate(854 * PERIOD_SLOTS));
        stub.finalityUpdate = rotatingUpdate(904 * PERIOD_SLOTS);
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT),
                10,
                new StubRpcClient(GLOAS_EVM_HEADER),
                stub,
                new StubStateReader(),
                25,
                1_500_000L);

        final Bytes payload =
                constructor.createBundle(CONNECTION_ID, request(0L, 854L, 0L)).bundlePayload();

        assertThat(payload.length()).as("a smaller bundle is sent").isPositive().isLessThanOrEqualTo(1_500_000L);
        assertThat(RlpReader.splitList(RlpReader.splitList(payload).get(0)))
                .as("fewer rotations than the cap")
                .hasSizeBetween(1, 24);
    }

    @Test
    void cutsMessagesNotRotationsWhenTheMessagesMakeTheBundleLarge() throws Exception {
        // Steady state (no rotations): only the messages can be cut. The limit sits just under the 3-message
        // bundle, so the constructor must retry with fewer messages and still deliver, not send nothing.
        final var messages = List.of(message(1), message(2), message(3));
        final var update = selfConsistentUpdate();
        final java.util.function.LongFunction<EthereumPosBundleConstructor> constructorWithLimit =
                limit -> new EthereumPosBundleConstructor(
                        Address.fromHexString(CONTRACT),
                        10,
                        new StubRpcClient(GLOAS_EVM_HEADER),
                        new StubBeaconClient(update),
                        new StubStateReader(Optional.of(channel()), messages),
                        EthereumPosBundleConstructor.DEFAULT_MAX_ROTATIONS_PER_BUNDLE,
                        limit);
        final long full = constructorWithLimit
                .apply(Long.MAX_VALUE)
                .createBundle(CONNECTION_ID, request(0L, SAMPLE_PERIOD, 0L))
                .bundlePayload()
                .length();

        final Bytes shrunk = constructorWithLimit
                .apply(full - 1)
                .createBundle(CONNECTION_ID, request(0L, SAMPLE_PERIOD, 0L))
                .bundlePayload();

        assertThat(shrunk.length()).as("still delivers").isPositive().isLessThan(full);
        final List<Bytes> top = RlpReader.splitList(shrunk);
        assertThat(top).as("a delivery, not rotation-only").hasSize(2);
        final var content = org.hiero.clpr.ClprBundleContent.PROTOBUF.parse(
                RlpReader.bytesValue(RlpReader.splitList(top.get(1)).get(8)));
        assertThat(content.messages()).as("fewer messages than the 3 pending").hasSizeLessThan(3);
    }

    @Test
    void rejectsNonPositiveMaxBundleSize() {
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> new EthereumPosBundleConstructor(
                        Address.fromHexString(CONTRACT),
                        10,
                        new StubRpcClient(GLOAS_EVM_HEADER),
                        new StubBeaconClient(selfConsistentUpdate()),
                        new StubStateReader(),
                        30,
                        0L))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("maxBundleSize");
    }

    @Test
    void buildsSteadyStateGloasBundleWhoseBlockHashBranchFoldsToBodyRoot() {
        final LightClientUpdate update = selfConsistentUpdate();
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT),
                10,
                new StubRpcClient(GLOAS_EVM_HEADER),
                new StubBeaconClient(update),
                new StubStateReader());

        final Bytes bundle = constructor
                .createBundle(CONNECTION_ID, request(0L, SAMPLE_PERIOD, 0L))
                .bundlePayload();
        final List<Bytes> top = RlpReader.splitList(bundle);
        assertThat(top).as("top-level [rotations, delivery]").hasSize(2);

        // Steady state (peer already at the current period): no committee rotations.
        assertThat(RlpReader.splitList(top.get(0)))
                .as("rotations empty in steady state")
                .isEmpty();

        // delivery (item 1): a fixed 11 fields [attestedHeader, signatureSlot, syncAggregate, nonSignerProofs,
        // finalizedExecution, finalityBranch, accountProof, storageProof, bundleContent, manifestProof,
        // manifestPreimage] — the last two are empty placeholders (0xc0, 0x80) with no manifest.
        final List<Bytes> delivery = RlpReader.splitList(top.get(1));
        assertThat(delivery).hasSize(11);
        assertThat(delivery.get(9)).as("empty manifest-proof placeholder").isEqualTo(Bytes.wrap(new byte[] {(byte) 0xc0
        }));
        assertThat(delivery.get(10))
                .as("empty manifest-preimage placeholder")
                .isEqualTo(Bytes.wrap(new byte[] {(byte) 0x80}));

        // attestedHeader (delivery 0): 5 fields (the committee signs its block root).
        assertThat(RlpReader.splitList(delivery.get(0))).hasSize(5);

        // signatureSlot (delivery 1): the slot the aggregate was signed in — attestedSlot + 1 for this fixture.
        final long attestedSlot = slotOf(RlpReader.splitList(delivery.get(0)));
        final long signatureSlot =
                new BigInteger(1, RlpReader.bytesValue(delivery.get(1)).toByteArray()).longValueExact();
        assertThat(signatureSlot)
                .as("signature slot selects the committee/BLS domain period; attestedSlot + 1 here")
                .isEqualTo(attestedSlot + 1);

        // finalizedExecution (delivery 4), Gloas: [beaconHeader(5), branch(11), headerRlp] — the execution
        // block hash is NOT on the wire; the verifier re-derives it as keccak256(headerRlp).
        final List<Bytes> finalizedExecution = RlpReader.splitList(delivery.get(4));
        assertThat(finalizedExecution).hasSize(3);
        final List<Bytes> finalizedBeacon = RlpReader.splitList(finalizedExecution.get(0));
        assertThat(finalizedBeacon).hasSize(5);
        assertThat(RlpReader.bytesValue(finalizedExecution.get(2)).toByteArray())
                .as("canonical EVM header RLP (keccak == block hash) the verifier reads state_root from")
                .isEqualTo(GLOAS_HEADER_RLP);
        final byte[] bodyRoot = RlpReader.bytesValue(finalizedBeacon.get(4)).toByteArray();
        final List<Bytes> branchItems = RlpReader.splitList(finalizedExecution.get(1));
        assertThat(branchItems).hasSize(Ssz.EXECUTION_BLOCK_HASH_BRANCH_DEPTH_GLOAS);
        final byte[][] branch = new byte[branchItems.size()][];
        for (int i = 0; i < branchItems.size(); i++) {
            branch[i] = RlpReader.bytesValue(branchItems.get(i)).toByteArray();
        }
        // Leaf = keccak256(headerRlp) == GLOAS_BLOCK_HASH (the derived execution block hash).
        assertThat(Ssz.verifyBranch(
                        GLOAS_BLOCK_HASH.toByteArray(), branch, bodyRoot, Ssz.EXECUTION_BLOCK_HASH_LEAF_INDEX_GLOAS))
                .as("emitted depth-11 branch must fold keccak256(headerRlp) to the finalized bodyRoot")
                .isTrue();

        // finalityBranch (delivery 5) is carried through as a non-empty list of nodes.
        assertThat(RlpReader.splitList(delivery.get(5))).isNotEmpty();

        // storageProof (delivery 7): 5 fixed channel-metadata entries + 1 for the included message's
        // running hash, each [key, proofNodes] (2 fields, no value).
        final List<Bytes> storageEntries = RlpReader.splitList(delivery.get(7));
        assertThat(storageEntries).hasSize(6);
        for (final Bytes entry : storageEntries) {
            assertThat(RlpReader.splitList(entry)).hasSize(2);
        }

        // bundleContent (delivery 8) decodes and carries the one message.
        final ClprBundleContent content = assertParsesBundleContent(RlpReader.bytesValue(delivery.get(8)));
        assertThat(content.messages()).hasSize(1);
    }

    /** A canonical Amsterdam/Gloas EVM block header (EIP-7928 BAL + EIP-7732 slot) for the execution-proof fixture. */
    private static BlockHeader sampleEvmHeader() {
        return new BlockHeader(
                det(32, 0xA1), // parentHash
                det(32, 0xA2), // sha3Uncles
                Address.fromHexString("0x" + "ab".repeat(20)), // miner
                det(32, 0xA3), // stateRoot
                det(32, 0xA4), // transactionsRoot
                det(32, 0xA5), // receiptsRoot
                det(256, 0xA6), // logsBloom
                BigInteger.ZERO, // difficulty
                BigInteger.valueOf(123L), // number
                BigInteger.valueOf(30_000_000L), // gasLimit
                BigInteger.valueOf(21_000L), // gasUsed
                BigInteger.valueOf(1_700_000_000L), // timestamp
                det(8, 0xA7), // extraData
                det(32, 0xA8), // mixHash
                det(8, 0xA9), // nonce
                BigInteger.valueOf(1_000_000_007L), // baseFeePerGas
                det(32, 0xAA), // withdrawalsRoot
                BigInteger.valueOf(262_144L), // blobGasUsed
                BigInteger.valueOf(131_072L), // excessBlobGas
                det(32, 0xAB), // parentBeaconBlockRoot
                det(32, 0xAC), // requestsHash
                det(32, 0xAD), // blockAccessListHash (EIP-7928, Amsterdam)
                BigInteger.valueOf(789L), // slotNumber (EIP-7732 ePBS, Amsterdam)
                Bytes.wrap(new byte[32])); // blockHash (derived; not part of the RLP)
    }

    @Test
    void emitsStatusOnlyBundleForClosingChannelWithNoMessagesOrAcks() {
        assertStatusOnlyBundleEmitted(ClprChannelStatus.CLOSING);
    }

    @Test
    void emitsStatusOnlyBundleForDrainedChannelWithNoMessagesOrAcks() {
        assertStatusOnlyBundleEmitted(ClprChannelStatus.DRAINED);
    }

    /**
     * A channel that moved to {@code status} ({@link ClprChannelStatus#CLOSING}/{@link
     * ClprChannelStatus#DRAINED}) without ever receiving a message — no pending messages, no ack
     * (receivedMessageId == 0), and no committee rotation due — must still emit a non-empty status-only
     * bundle so the peer observes the lifecycle transition and the channel can finish closing. Mirrors
     * {@code QbftBundleConstructor}'s {@code conveysLifecycle} contract.
     */
    private static void assertStatusOnlyBundleEmitted(final ClprChannelStatus status) {
        final ClprChannel lifecycleChannel = ClprChannel.newBuilder()
                .channelId(CONNECTION_ID)
                .nextMessageId(1L)
                .sentRunningHash(Bytes.wrap(new byte[32]))
                .receivedMessageId(0L)
                .receivedRunningHash(Bytes.wrap(new byte[32]))
                .status(status)
                .trustAnchorId(Bytes.fromHex("00"))
                .build();
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT),
                10,
                new StubRpcClient(GLOAS_EVM_HEADER),
                new StubBeaconClient(selfConsistentUpdate()),
                new StubStateReader(Optional.of(lifecycleChannel), List.of()));

        final Bytes bundle = constructor
                .createBundle(CONNECTION_ID, request(0L, SAMPLE_PERIOD, 0L))
                .bundlePayload();

        assertThat(bundle.length())
                .as("a %s channel with no messages or acks still emits a status-only bundle", status)
                .isPositive();
        final List<Bytes> delivery =
                RlpReader.splitList(RlpReader.splitList(bundle).get(1));
        final ClprBundleContent content = assertParsesBundleContent(RlpReader.bytesValue(delivery.get(8)));
        assertThat(content.metadata().status())
                .as("the status-only bundle conveys the %s lifecycle transition", status)
                .isEqualTo(status);
        assertThat(content.messages())
                .as("a status-only bundle carries no messages")
                .isEmpty();
    }

    @Test
    void fallsBackToCurrentPeriodWhenTrustAnchorOverflowsSignedLong() {
        final var stub = new MutableStubBeaconClient(rotatingUpdate(854 * PERIOD_SLOTS));
        final var constructor = new EthereumPosBundleConstructor(
                Address.fromHexString(CONTRACT), 10, new StubRpcClient(GLOAS_EVM_HEADER), stub, new StubStateReader());
        stub.finalityUpdate = rotatingUpdate(854 * PERIOD_SLOTS);

        // An 8-byte anchor with the high bit set is 2^64-1 > Long.MAX_VALUE: longValueExact() would throw.
        // The peer's request is untrusted, so the decode must fall back to the current finalized period (854)
        // rather than failing construction → no rotations, delivery anchored at 854.
        final BundleRequest overflowRequest = BundleRequest.newBuilder()
                .currentReceivedMessageId(0L)
                .currentStatus(ClprChannelStatus.ACTIVE)
                .currentTrustAnchorId(Bytes.wrap(HexFormat.of().parseHex("ffffffffffffffff")))
                .currentEndpointManifestVersion(0L)
                .build();

        final List<Bytes> top = RlpReader.splitList(
                constructor.createBundle(CONNECTION_ID, overflowRequest).bundlePayload());
        assertThat(RlpReader.splitList(top.get(0)))
                .as("an overflowing trust anchor falls back to the current period → no rotations")
                .isEmpty();
        assertThat(slotOf(RlpReader.splitList(RlpReader.splitList(top.get(1)).get(0))))
                .as("delivery anchored at the current finalized period 854 after fallback")
                .isEqualTo(854 * PERIOD_SLOTS);
    }

    private static ClprBundleContent assertParsesBundleContent(final Bytes bytes) {
        try {
            return ClprBundleContent.PROTOBUF.parse(bytes);
        } catch (final Exception e) {
            throw new AssertionError("bundle content did not parse", e);
        }
    }

    /**
     * {@link BundleConstructorManifestContract} for the Ethereum-PoS format: the delivery is always 10 items;
     * the manifest proof rides in the trailing [8]/[9] items, which are the empty placeholders {@code 0xc0} /
     * {@code 0x80} when no manifest is attached.
     */
    @Nested
    class ManifestAttachmentContract extends BundleConstructorManifestContract {
        @Override
        protected BundleConstructor newConstructor(final ContractStateReader stateReader) {
            return new EthereumPosBundleConstructor(
                    Address.fromHexString(CONTRACT),
                    10,
                    new StubRpcClient(GLOAS_EVM_HEADER),
                    new StubBeaconClient(selfConsistentUpdate()),
                    stateReader);
        }

        @Override
        protected Bytes driveOneBundle(final BundleConstructor constructor, final long peerKnownVersion) {
            // The base contract's reader supplies an ack-only channel (receivedMessageId > 0, no pending
            // messages), so a bundle is produced whose only optional element is the manifest proof.
            return constructor
                    .createBundle(CONN, request(0L, SAMPLE_PERIOD, peerKnownVersion))
                    .bundlePayload();
        }

        @Override
        protected boolean manifestAttached(final Bytes payload) {
            // Top level is [rotations, delivery]; the delivery is always 11 items. A manifest is attached when
            // the trailing pair is non-empty, i.e. the manifest-proof item [9] is not the empty list (0xc0).
            final List<Bytes> delivery =
                    RlpReader.splitList(RlpReader.splitList(payload).get(1));
            final Bytes manifestProof = delivery.get(9);
            return !manifestProof.equals(Bytes.wrap(new byte[] {(byte) 0xc0}));
        }
    }
}
