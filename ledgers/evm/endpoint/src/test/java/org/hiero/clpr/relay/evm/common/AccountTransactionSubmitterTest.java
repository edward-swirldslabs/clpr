// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.evm.common;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hiero.clpr.relay.evm.common.ByteUtils.ZERO_HASH;
import static org.hiero.clpr.relay.evm.common.EvmErrorParser.CLPR_REPLAY_DETECTED;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.LongStream;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprEndpoint;
import org.hiero.clpr.ClprMessage;
import org.hiero.clpr.ClprMessagePayload;
import org.hiero.clpr.ClprMessageValue;
import org.hiero.clpr.ClprQueueMetadata;
import org.hiero.clpr.ClprServiceEndpoint;
import org.hiero.clpr.hiero.ClprChannelView;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.EvmSubmissionConfig;
import org.hiero.clpr.relay.core.ParsedBundle;
import org.hiero.clpr.relay.core.SyncPeer;
import org.hiero.clpr.relay.core.SyncPeer.InboundSyncPeer;
import org.hiero.clpr.relay.core.SyncPeer.OutboundSyncPeer;
import org.hiero.clpr.relay.core.metrics.PrometheusExporter;
import org.hiero.clpr.relay.core.metrics.SimpleMetrics;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.testfixtures.TestEvmJsonRpcClient;
import org.hiero.clpr.relay.hiero.HieroProofCodec;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/**
 * Unit tests for {@link AccountTransactionSubmitter}.
 *
 * <p>Most paths are driven through the package-visible {@link AccountTransactionSubmitter#process}
 * method so the assertions are deterministic without waiting on the worker thread; one test exercises the real bounded
 * queue + worker end-to-end with a latch to prove FIFO ordering and a fresh nonce read per request.
 */
class AccountTransactionSubmitterTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static final String CONTRACT = "0x1111111111111111111111111111111111111111";
    private static final String TX_HASH = "0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890ab";
    private static final long GWEI = 1_000_000_000L;
    private static final long CHAIN_ID = 1L;

    /** Anvil dev account 0 private key — produces a deterministic test signer. */
    private static final String TEST_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

    /** No-op sleeper so tests do not block on receipt polling. */
    private static final Sleeper NO_SLEEP = ms -> {};

    /**
     * The peer for tests that do not care who sent a bundle: an inbound dialer (labelled {@code anonymous}).
     * Every use shares one host, so it is one queue slot.
     */
    private static final SyncPeer INBOUND = inboundPeer("192.0.2.1", 40000);

    private static SyncPeer inboundPeer(final String host, final int port) {
        return new InboundSyncPeer(new InetSocketAddress(host, port));
    }

    private static EthSigner testSigner() {
        return new EthSigner(TEST_PRIVATE_KEY);
    }

    private static Eip1559GasStrategy defaultGas(final EvmJsonRpcClient rpc) {
        return new Eip1559GasStrategy(rpc, Long.MAX_VALUE, 2L * GWEI, 1.2);
    }

    private static AccountTransactionSubmitter submitter(final EvmJsonRpcClient rpc, final SimpleMetrics metrics) {
        return submitter(rpc, metrics, 256);
    }

    private static AccountTransactionSubmitter submitter(
            final EvmJsonRpcClient rpc, final SimpleMetrics metrics, final int queueCapacity) {
        return new AccountTransactionSubmitter(
                rpc, testSigner(), CHAIN_ID, "test-net", defaultGas(rpc), metrics, queueCapacity, NO_SLEEP);
    }

    /** A well-formed 32-byte channel id (submitBundle ABI-encoding requires the full width). */
    private static byte[] conn32() {
        final byte[] b = new byte[32];
        b[0] = 0x0a;
        return b;
    }

    private static String label(final byte[] connId) {
        return HexFormat.of().formatHex(connId);
    }

    private static AccountTransactionSubmitter.SubmitRequest request(final byte[] proof, final int messageCount) {
        final byte[] connId = conn32();
        return new AccountTransactionSubmitter.SubmitRequest(
                CONTRACT, Bytes.wrap(connId), Bytes.wrap(proof), messageCount, label(connId), INBOUND);
    }

    private static Bytes channel() {
        return Bytes.wrap(conn32());
    }

    /** A distinct 32-byte channel id (first byte {@code tag}) for multi-channel tests. */
    private static Bytes channelWithTag(final byte tag) {
        final byte[] b = new byte[32];
        b[0] = tag;
        return Bytes.wrap(b);
    }

    /** A unique 32-byte connection id from an integer index (supports up to 65536 connections). */
    private static ClprChannel channelWithIndex(final int index) {
        final byte[] b = new byte[32];
        b[0] = (byte) (index >> 8);
        b[1] = (byte) index;
        return ClprChannel.newBuilder().channelId(Bytes.wrap(b)).build();
    }

    /**
     * A unique non-empty ACTIVE bundle for the given (connection, bundle) index pair. Proof bytes encode both indices
     * so the dedup guard never suppresses distinct bundles. next=bundleIdx+2, acked=bundleIdx+1 clears the empty-bundle
     * guard.
     */
    private static ParsedBundle bundleForIndex(final int connIdx, final int bundleIdx) {
        final int code = (connIdx << 4) | (bundleIdx & 0xf);
        final byte[] proof = {(byte) (code >> 24), (byte) (code >> 16), (byte) (code >> 8), (byte) code};
        return bundle(Bytes.wrap(proof), 1, bundleIdx + 2L, bundleIdx + 1L);
    }

    /** Non-empty ACTIVE bundle (next=2, acked=1) that clears the submit() empty-bundle guard. */
    private static ParsedBundle bundle(final Bytes proof, final int messageCount) {
        return bundle(proof, messageCount, 2L, 1L);
    }

    private static ParsedBundle bundle(final Bytes proof, final int messageCount, final long next, final long acked) {
        return bundle(proof, messageCount, next, acked, ClprChannelStatus.ACTIVE);
    }

    private static ParsedBundle bundle(
            final Bytes proof,
            final int messageCount,
            final long next,
            final long acked,
            final ClprChannelStatus status) {
        final ClprQueueMetadata meta = ClprQueueMetadata.newBuilder()
                .nextMessageId(next)
                .receivedMessageId(acked)
                .status(status)
                .build();
        final var messages = new ArrayList<ClprMessagePayload>();
        for (int i = 0; i < messageCount; i++) {
            messages.add(ClprMessagePayload.DEFAULT);
        }
        return new ParsedBundle(meta, messages, proof);
    }

    /** A distinct, identifiable peer (label {@code 10.0.0.<n>:9545}); the queue keeps one bundle per peer. */
    private static SyncPeer peer(final int n) {
        return new OutboundSyncPeer(ClprEndpoint.newBuilder()
                .serviceEndpoint(new ClprServiceEndpoint("10.0.0." + n, 9545))
                .build());
    }

    /** Four copies of {@code marker}, so a queued bundle is findable by hex in the preview call data. */
    private static Bytes proof(final int marker) {
        return Bytes.wrap(new byte[] {(byte) marker, (byte) marker, (byte) marker, (byte) marker});
    }

    private static String proofHex(final int marker) {
        return "%02x".formatted(marker).repeat(4);
    }

    /** Builds a Jackson receipt node with the given status string (e.g. "0x1" or "0x0"). */
    private static ObjectNode receipt(final String status) {
        final ObjectNode r = MAPPER.createObjectNode();
        r.put("status", status);
        r.put("transactionHash", TX_HASH);
        return r;
    }

    // -------------------------------------------------------------------------
    // Stub RPC client covering every JSON-RPC method the submitter + gas strategy touch.
    // -------------------------------------------------------------------------

    @Test
    void process_previewReverts_skipsWithoutSending() {
        final var rpc = new StubRpc();
        rpc.previewReverts = true;
        rpc.previewRevertMessage = "execution reverted: " + CLPR_REPLAY_DETECTED;
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        assertThat(rpc.sendRawCalls.get()).isZero();
        assertThat(PrometheusExporter.render(metrics))
                .contains("clpr_sync_bundle_skipped{channel_id=\"" + label(conn32())
                        + "\",peer=\"anonymous\",reason=\"rejected\"} 1");
    }

    @Test
    void process_happyPath_sendsEip1559AndCountsSuccess() {
        final var rpc = new StubRpc();
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01, 0x02, 0x03}, 2));

        assertThat(rpc.sendRawCalls.get()).isEqualTo(1);
        // The nonce is read once, from the latest (mined) count.
        assertThat(rpc.txCountCalls.get()).isEqualTo(1);
        // The transaction is sized once via eth_estimateGas.
        assertThat(rpc.estimateGasCalls.get()).isEqualTo(1);
        final String out = PrometheusExporter.render(metrics);
        final String conn = label(conn32());
        assertThat(out).contains("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\",peer=\"anonymous\"} 1");
        assertThat(out).contains("clpr_sync_bundle_messages_submitted{channel_id=\"" + conn + "\"} 2");
        assertThat(out).contains("clpr_sync_bundle_bytes_submitted{channel_id=\"" + conn + "\"} 3");
        assertThat(out).contains("clpr_evm_tx_submissions{channel_id=\"" + conn + "\"} 1");
    }

    // -------------------------------------------------------------------------
    // process(): preview gate
    // -------------------------------------------------------------------------

    @Test
    void process_revertedReceipt_countsReverted() {
        final var rpc = new StubRpc();
        rpc.receiptStatus = "0x0";
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        assertThat(rpc.sendRawCalls.get()).isEqualTo(1);
        final String out = PrometheusExporter.render(metrics);
        final String conn = label(conn32());
        assertThat(out).contains("clpr_sync_bundle_reverted{channel_id=\"" + conn + "\",peer=\"anonymous\"} 1");
        assertThat(out).contains("clpr_evm_tx_reverts{channel_id=\"" + conn + "\"} 1");
    }

    // -------------------------------------------------------------------------
    // process(): happy path + revert detection
    // -------------------------------------------------------------------------

    @Test
    void process_notMinedThenMined_reSendsSameNonceAndCountsSuccessOnce() {
        final var rpc = new StubRpc();
        // One full poll round returns no receipt, forcing exactly one re-send.
        rpc.nullReceiptsBeforeSuccess = EvmSubmissionConfig.RECEIPT_POLL_ATTEMPTS;
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        // The transaction was re-sent, but the nonce was read exactly once (never advanced).
        assertThat(rpc.sendRawCalls.get()).isEqualTo(2);
        assertThat(rpc.txCountCalls.get()).isEqualTo(1);
        final String conn = label(conn32());
        assertThat(PrometheusExporter.render(metrics))
                .contains("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\",peer=\"anonymous\"} 1");
    }

    @Test
    void process_transientSendError_retriesThenSucceeds() {
        final var rpc = new StubRpc();
        rpc.sendErrorsBeforeSuccess = 1;
        rpc.sendErrorMessage = "HTTP 503 after 3 retries"; // transient — must retry, not skip
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        assertThat(rpc.sendRawCalls.get()).isEqualTo(2);
        assertThat(rpc.txCountCalls.get()).isEqualTo(1);
        final String conn = label(conn32());
        assertThat(PrometheusExporter.render(metrics))
                .contains("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\",peer=\"anonymous\"} 1");
    }

    // -------------------------------------------------------------------------
    // process(): re-send loop — never skip on uncertainty, one nonce per request
    // -------------------------------------------------------------------------

    @Test
    void process_definiteSendRejection_skipsAndCountsFailure() {
        final var rpc = new StubRpc();
        rpc.sendErrorsBeforeSuccess = 99; // always
        rpc.sendErrorMessage = "Intrinsic gas exceeds gas limit"; // definite — safe to skip
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        // One send attempt, then a definite skip — no re-send, no success.
        assertThat(rpc.sendRawCalls.get()).isEqualTo(1);
        final String out = PrometheusExporter.render(metrics);
        final String conn = label(conn32());
        assertThat(out).contains("clpr_evm_tx_failures{channel_id=\"" + conn + "\",reason=\"send\"} 1");
        assertThat(out).doesNotContain("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\"}");
    }

    @Test
    void process_underpriced_raisesFeeOnceThenSucceeds() {
        final var rpc = new StubRpc();
        rpc.sendErrorsBeforeSuccess = 1;
        rpc.sendErrorMessage = "replacement transaction underpriced"; // must bump, then succeed
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        assertThat(rpc.sendRawCalls.get()).isEqualTo(2);
        assertThat(rpc.txCountCalls.get()).isEqualTo(1);
        final String conn = label(conn32());
        assertThat(PrometheusExporter.render(metrics))
                .contains("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\",peer=\"anonymous\"} 1");
    }

    @Test
    void process_baseFeeRisesAfterPooling_repricesToLiveMarketFee() {
        final var rpc = new StubRpc();
        rpc.baseFeePerGas = 10L * GWEI; // initial fee is priced off 10 gwei
        rpc.raisedBaseFeePerGas = 100L * GWEI; // then the market jumps after the first send
        // One full poll round yields no receipt, so the worker re-reads the (now higher) fee and
        // re-sends before it mines on the second round.
        rpc.nullReceiptsBeforeSuccess = EvmSubmissionConfig.RECEIPT_POLL_ATTEMPTS;
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        // Re-sent once at the same nonce, but the replacement is a DISTINCT raw tx — re-signed at the
        // higher live fee rather than the original tx re-broadcast verbatim.
        assertThat(rpc.sendRawCalls.get()).isEqualTo(2);
        assertThat(rpc.txCountCalls.get()).isEqualTo(1);
        assertThat(rpc.sentRawTxs).doesNotHaveDuplicates();
        final String conn = label(conn32());
        assertThat(PrometheusExporter.render(metrics))
                .contains("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\",peer=\"anonymous\"} 1");
    }

    @Test
    void process_baseFeeSteady_reSendsSameTxVerbatim() {
        final var rpc = new StubRpc();
        rpc.baseFeePerGas = 10L * GWEI;
        rpc.raisedBaseFeePerGas = null; // no market move — re-price must be a no-op
        rpc.nullReceiptsBeforeSuccess = EvmSubmissionConfig.RECEIPT_POLL_ATTEMPTS;
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        // Two sends, but the SAME signed tx both times (deterministic signer): no needless re-price.
        assertThat(rpc.sendRawCalls.get()).isEqualTo(2);
        assertThat(rpc.sentRawTxs).hasSize(2);
        assertThat(rpc.sentRawTxs.get(0)).isEqualTo(rpc.sentRawTxs.get(1));
    }

    @Test
    void process_feeCapExceededWithNothingPooled_failsFast() {
        final var rpc = new StubRpc();
        rpc.sendErrorsBeforeSuccess = 99; // always
        rpc.sendErrorMessage = "Transaction fee cap exceeded"; // fee too high, nothing affordable pooled
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        // No affordable version ever pooled → fail fast rather than spin forever.
        assertThat(rpc.sendRawCalls.get()).isEqualTo(1);
        final String out = PrometheusExporter.render(metrics);
        final String conn = label(conn32());
        assertThat(out).contains("clpr_evm_tx_failures{channel_id=\"" + conn + "\",reason=\"send\"} 1");
        assertThat(out).doesNotContain("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\"}");
    }

    @Test
    void process_neverMines_abandonsAfterSafetyValveInsteadOfWedging() {
        final var rpc = new StubRpc();
        rpc.nullReceiptsBeforeSuccess = Integer.MAX_VALUE; // receipt never appears → never a verdict
        final var metrics = new SimpleMetrics();

        // Must terminate (not spin forever) and record an abandonment so the sync loop can re-drive.
        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        final String out = PrometheusExporter.render(metrics);
        final String conn = label(conn32());
        assertThat(out).contains("clpr_evm_tx_failures{channel_id=\"" + conn + "\",reason=\"abandoned\"} 1");
        assertThat(out).doesNotContain("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\"}");
    }

    @Test
    void process_nonceConsumedByUntrackedTx_terminatesWhenOnChainNonceAdvances() {
        final var rpc = new StubRpc();
        rpc.sendErrorsBeforeSuccess = 99; // always
        rpc.sendErrorMessage = "nonce too low"; // NONCE_ALREADY_MINED
        rpc.nullReceiptsBeforeSuccess = Integer.MAX_VALUE; // the mined tx is not one of ours
        rpc.laterNonce = 5L; // on-chain nonce has moved past ours (0) → slot definitively consumed
        final var metrics = new SimpleMetrics();

        submitter(rpc, metrics).process(request(new byte[] {0x01}, 1));

        // One attempt, then it confirms the nonce advanced and stops — no infinite "nonce too low"
        // loop, and not an abandonment.
        assertThat(rpc.sendRawCalls.get()).isEqualTo(1);
        final String out = PrometheusExporter.render(metrics);
        final String conn = label(conn32());
        assertThat(out).doesNotContain("reason=\"abandoned\"");
        assertThat(out).doesNotContain("clpr_sync_bundle_submissions{channel_id=\"" + conn + "\"}");
    }

    @Test
    void submit_queueFull_dropsAndCounts() {
        final var rpc = new StubRpc();
        final var metrics = new SimpleMetrics();
        // Per-channel capacity 1, worker never started → the first submit (same channel) fills
        // that channel's queue and a second peer's bundle is dropped (one slot per peer, so the
        // queue is full once one peer holds it).
        final var sub = submitter(rpc, metrics, 1);

        // Two non-empty bundles from different peers for the same channel; the second is dropped on queue-full.
        sub.submit(CONTRACT, channel(), bundle(Bytes.wrap(new byte[] {0x01}), 1, 2L, 1L), peer(1));
        sub.submit(CONTRACT, channel(), bundle(Bytes.wrap(new byte[] {0x02}), 1, 3L, 2L), peer(2));

        assertThat(PrometheusExporter.render(metrics))
                .contains("clpr_evm_tx_queue_dropped{channel_id=\"" + label(conn32()) + "\"} 1");
        // Nothing was sent — the worker was never started.
        assertThat(rpc.sendRawCalls.get()).isZero();
    }

    @Test
    void submit_identicalBundleAlreadyQueued_isSuppressed() {
        final var rpc = new StubRpc();
        final var metrics = new SimpleMetrics();
        // Ample capacity, worker not started → both would enqueue if not deduped.
        final var sub = submitter(rpc, metrics, 1024);
        final String conn = label(conn32());

        final Bytes proof = Bytes.wrap(new byte[] {0x01, 0x02, 0x03});
        sub.submit(CONTRACT, channel(), bundle(proof, 1, 2L, 1L), peer(1));
        sub.submit(CONTRACT, channel(), bundle(proof, 1, 2L, 1L), peer(1)); // identical bytes → suppressed
        // A bundle with distinct bytes from another peer for the same channel is NOT suppressed.
        sub.submit(CONTRACT, channel(), bundle(Bytes.wrap(new byte[] {0x09}), 1, 3L, 2L), peer(2));

        final String out = PrometheusExporter.render(metrics);
        assertThat(out).contains("clpr_evm_tx_queue_deduped{channel_id=\"" + conn + "\"} 1");
        // The re-offer was suppressed at enqueue, not dropped for a full queue or taken as a replacement.
        assertThat(out).doesNotContain("clpr_evm_tx_queue_dropped{channel_id=\"" + conn + "\"}");
        assertThat(out).doesNotContain("clpr_evm_tx_queue_replaced");
        assertThat(rpc.sendRawCalls.get()).isZero();
    }

    // -------------------------------------------------------------------------
    // submit(): queue-full drop
    // -------------------------------------------------------------------------

    @Test
    void submit_duplicateOfNonTailBundle_isSuppressed() {
        final var rpc = new StubRpc();
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics, 1024);
        final String conn = label(conn32());

        // Re-offer (from a third peer) matches a bundle at the HEAD (not the tail): the hash-set index
        // must catch any queued entry, not just the most recent one, and regardless of which peer sent it.
        final Bytes first = Bytes.wrap(new byte[] {0x01});
        sub.submit(CONTRACT, channel(), bundle(first, 1, 2L, 1L), peer(1));
        sub.submit(CONTRACT, channel(), bundle(Bytes.wrap(new byte[] {0x02}), 1, 3L, 2L), peer(2));
        sub.submit(CONTRACT, channel(), bundle(first, 1, 2L, 1L), peer(3)); // duplicate of the head → suppressed

        final String out = PrometheusExporter.render(metrics);
        assertThat(out).contains("clpr_evm_tx_queue_deduped{channel_id=\"" + conn + "\"} 1");
        assertThat(out).doesNotContain("clpr_evm_tx_queue_dropped{channel_id=\"" + conn + "\"}");
    }

    // -------------------------------------------------------------------------
    // submit(): one queued bundle per peer
    // -------------------------------------------------------------------------

    @Test
    void submit_newerBundleFromSamePeer_replacesQueuedOne() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        // Worker not started, so both submits reach the queue. A bundle on another channel marks the end
        // of this channel's round-robin turn: exactly [newer, other] must be previewed, never the older one.
        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), peer(1));
        sub.submit(CONTRACT, channel(), bundle(proof(0xa2), 1, 3L, 2L), peer(1));
        sub.submit(CONTRACT, channelWithTag((byte) 0x0b), bundle(proof(0xb1), 1), peer(1));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa2)).doesNotContain(proofHex(0xa1));
            assertThat(rpc.previewDataAtPending.get(1)).contains(proofHex(0xb1));
            assertThat(PrometheusExporter.render(metrics))
                    .contains("clpr_evm_tx_queue_replaced{channel_id=\"" + label(conn32())
                            + "\",peer=\"10.0.0.1:9545\"} 1")
                    .doesNotContain("clpr_evm_tx_queue_dropped")
                    .doesNotContain("clpr_evm_tx_queue_deduped");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_replacementKeepsTheEarlierQueuePosition() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var sub = submitter(rpc, new SimpleMetrics());
        // Peer 1 queued first, peer 2 second. Peer 1's newer bundle takes peer 1's slot in place, so it
        // still drains before peer 2's (it is not moved behind it).
        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), peer(1));
        sub.submit(CONTRACT, channel(), bundle(proof(0xc1), 1, 2L, 1L), peer(2));
        sub.submit(CONTRACT, channel(), bundle(proof(0xa2), 1, 3L, 2L), peer(1));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa2));
            assertThat(rpc.previewDataAtPending.get(1)).contains(proofHex(0xc1));
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_bundlesFromDifferentPeers_doNotEvictEachOther() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), peer(1));
        sub.submit(CONTRACT, channel(), bundle(proof(0xa2), 1, 3L, 2L), peer(2));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa1));
            assertThat(rpc.previewDataAtPending.get(1)).contains(proofHex(0xa2));
            assertThat(PrometheusExporter.render(metrics)).doesNotContain("clpr_evm_tx_queue_replaced");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_inboundDialersOnTheSameHost_shareOneSlotAndSupersedeEachOther() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        // An inbound peer is keyed by its host only: the source port is ephemeral, so two connections from
        // one host are one peer for queueing purposes (and are labelled "anonymous" in metrics).
        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), inboundPeer("10.1.1.1", 40001));
        sub.submit(CONTRACT, channel(), bundle(proof(0xa2), 1, 3L, 2L), inboundPeer("10.1.1.1", 40002));
        sub.submit(CONTRACT, channelWithTag((byte) 0x0b), bundle(proof(0xb1), 1), inboundPeer("10.1.1.1", 40003));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa2)).doesNotContain(proofHex(0xa1));
            assertThat(rpc.previewDataAtPending.get(1)).contains(proofHex(0xb1));
            assertThat(PrometheusExporter.render(metrics))
                    .contains(
                            "clpr_evm_tx_queue_replaced{channel_id=\"" + label(conn32()) + "\",peer=\"anonymous\"} 1");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_inboundDialersOnDifferentHosts_doNotEvictEachOther() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), inboundPeer("10.1.1.1", 40001));
        sub.submit(CONTRACT, channel(), bundle(proof(0xa2), 1, 3L, 2L), inboundPeer("10.1.1.2", 40001));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa1));
            assertThat(rpc.previewDataAtPending.get(1)).contains(proofHex(0xa2));
            assertThat(PrometheusExporter.render(metrics)).doesNotContain("clpr_evm_tx_queue_replaced");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_outboundAndInboundPeerOnTheSameHost_areDifferentPeers() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        // We cannot link a peer we dialled to a dialer from the same host without a real identity.
        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), peer(1)); // 10.0.0.1:9545
        sub.submit(CONTRACT, channel(), bundle(proof(0xa2), 1, 3L, 2L), inboundPeer("10.0.0.1", 40001));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(PrometheusExporter.render(metrics)).doesNotContain("clpr_evm_tx_queue_replaced");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_replacementWhenQueueIsFull_isNotDropped() {
        final var metrics = new SimpleMetrics();
        // Capacity 1 bounds the number of distinct peers queued per channel; a replacement does not grow it.
        final var sub = submitter(new StubRpc(), metrics, 1);

        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), peer(1));
        sub.submit(CONTRACT, channel(), bundle(proof(0xa2), 1, 3L, 2L), peer(1)); // replaces, queue stays at 1
        sub.submit(CONTRACT, channel(), bundle(proof(0xc1), 1, 2L, 1L), peer(2)); // a new peer: queue full

        assertThat(PrometheusExporter.render(metrics))
                .contains("clpr_evm_tx_queue_replaced{channel_id=\"" + label(conn32()) + "\",peer=\"10.0.0.1:9545\"} 1")
                .contains("clpr_evm_tx_queue_dropped{channel_id=\"" + label(conn32()) + "\"} 1");
    }

    @Test
    void submit_samePeerOnDifferentServiceContracts_isNotReplaced() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), peer(1));
        sub.submit("0x00000000000000000000000000000000000000bb", channel(), bundle(proof(0xa2), 1, 3L, 2L), peer(1));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa1));
            assertThat(rpc.previewDataAtPending.get(1)).contains(proofHex(0xa2));
            assertThat(PrometheusExporter.render(metrics)).doesNotContain("clpr_evm_tx_queue_replaced");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_equivalentBundleFromSamePeer_isDedupedNotReplaced() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(1);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        final Bytes snapshot = Bytes.wrap(new byte[] {0x01});
        // Same state snapshot (identity), different proof bytes: the same snapshot is not "newer", so the
        // queued request is kept (and keeps its position) rather than replaced.
        sub.submit(CONTRACT, channel(), identified(bundle(proof(0xa1), 1), snapshot), peer(1));
        sub.submit(CONTRACT, channel(), identified(bundle(proof(0xa2), 1), snapshot), peer(1));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa1));
            assertThat(PrometheusExporter.render(metrics))
                    .contains("clpr_evm_tx_queue_deduped{channel_id=\"" + label(conn32()) + "\"} 1")
                    .doesNotContain("clpr_evm_tx_queue_replaced");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_replacedBundlesIdentity_isReleased() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        final Bytes supersededIdentity = Bytes.wrap(new byte[] {0x01});
        sub.submit(CONTRACT, channel(), identified(bundle(proof(0xa1), 1), supersededIdentity), peer(1));
        sub.submit(
                CONTRACT,
                channel(),
                identified(bundle(proof(0xa2), 1), Bytes.wrap(new byte[] {0x02})),
                peer(1)); // replaces the first, which is no longer queued
        // Another peer offers the superseded snapshot: nothing is queued or in flight for it any more.
        sub.submit(CONTRACT, channel(), identified(bundle(proof(0xc1), 1), supersededIdentity), peer(2));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa2));
            assertThat(rpc.previewDataAtPending.get(1)).contains(proofHex(0xc1));
            assertThat(PrometheusExporter.render(metrics)).doesNotContain("clpr_evm_tx_queue_deduped");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_bundleAlreadyInFlight_isNotReplaced() throws Exception {
        final var entered = new CountDownLatch(1);
        final var release = new CountDownLatch(1);
        final var rpc = new StubRpc() {
            @Override
            public String ethCallFrom(final String from, final String to, final String data, final String blockTag) {
                if (previewDataAtPending.isEmpty()) {
                    entered.countDown();
                    try {
                        if (!release.await(5, TimeUnit.SECONDS)) {
                            throw new AssertionError("test did not release the preview");
                        }
                    } catch (final InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError(e);
                    }
                }
                return super.ethCallFrom(from, to, data, blockTag);
            }
        };
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        sub.submit(CONTRACT, channel(), bundle(proof(0xa1), 1, 2L, 1L), peer(1));
        sub.start();
        try {
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            // The peer's first bundle is now in flight, not queued: the next one queues behind it and
            // the one after that replaces it, so the worker finishes with [first, third].
            sub.submit(CONTRACT, channel(), bundle(proof(0xa2), 1, 3L, 2L), peer(1));
            sub.submit(CONTRACT, channel(), bundle(proof(0xa3), 1, 4L, 3L), peer(1));
            release.countDown();

            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains(proofHex(0xa1));
            assertThat(rpc.previewDataAtPending.get(1)).contains(proofHex(0xa3));
            assertThat(PrometheusExporter.render(metrics))
                    .contains("clpr_evm_tx_queue_replaced{channel_id=\"" + label(conn32())
                            + "\",peer=\"10.0.0.1:9545\"} 1");
        } finally {
            release.countDown();
            sub.stop();
        }
    }

    @Test
    void renewedProofFlood_doesNotFillQueueOrDelayFreshMessage() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics, 2);
        final Bytes snapshot = Bytes.wrap(new byte[] {0x01});
        for (int i = 0; i < 10_000; i++) {
            final var parsed =
                    bundle(Bytes.wrap(ByteBuffer.allocate(4).putInt(i).array()), 1);
            sub.submit(CONTRACT, channel(), identified(parsed, snapshot), peer(1));
        }
        final var fresh = bundle(Bytes.wrap(new byte[] {0x55, 0x55, 0x55, 0x55}), 1, 3L, 2L);
        sub.submit(CONTRACT, channel(), identified(fresh, Bytes.wrap(new byte[] {0x02})), peer(2));

        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(1)).contains("55555555");
            assertThat(PrometheusExporter.render(metrics))
                    .contains("clpr_evm_tx_queue_deduped{channel_id=\"" + label(conn32()) + "\"} 9999")
                    .doesNotContain("clpr_evm_tx_queue_dropped");
        } finally {
            sub.stop();
        }
    }

    @Test
    void duplicateFloodWhilePreviewIsInFlight_doesNotConsumePendingSlot() throws Exception {
        final var entered = new CountDownLatch(1);
        final var release = new CountDownLatch(1);
        final var rpc = new StubRpc() {
            @Override
            public String ethCallFrom(final String from, final String to, final String data, final String blockTag) {
                if (previewDataAtPending.isEmpty()) {
                    entered.countDown();
                    try {
                        if (!release.await(5, TimeUnit.SECONDS)) {
                            throw new AssertionError("test did not release the preview");
                        }
                    } catch (final InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError(e);
                    }
                }
                return super.ethCallFrom(from, to, data, blockTag);
            }
        };
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics, 1);
        final Bytes snapshot = Bytes.wrap(new byte[] {0x01});
        sub.submit(CONTRACT, channel(), identified(bundle(Bytes.wrap(new byte[] {0x01}), 1), snapshot), INBOUND);
        sub.start();
        try {
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            for (int i = 0; i < 100; i++) {
                sub.submit(
                        CONTRACT,
                        channel(),
                        identified(
                                bundle(
                                        Bytes.wrap(
                                                ByteBuffer.allocate(4).putInt(i).array()),
                                        1),
                                snapshot),
                        INBOUND);
            }
            sub.submit(
                    CONTRACT,
                    channel(),
                    identified(bundle(Bytes.wrap(new byte[] {0x55}), 1, 3L, 2L), Bytes.wrap(new byte[] {0x02})),
                    INBOUND);
            release.countDown();

            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(PrometheusExporter.render(metrics)).doesNotContain("clpr_evm_tx_queue_dropped");
        } finally {
            release.countDown();
            sub.stop();
        }
    }

    @Test
    void sameCountersWithDistinctRecoveryContent_areBothAttempted() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var sub = submitter(rpc, new SimpleMetrics(), 2);
        sub.submit(
                CONTRACT,
                channel(),
                identified(bundle(Bytes.wrap(new byte[] {0x01}), 1), Bytes.wrap(new byte[] {0x01})),
                peer(1));
        sub.submit(
                CONTRACT,
                channel(),
                identified(bundle(Bytes.wrap(new byte[] {0x02}), 1), Bytes.wrap(new byte[] {0x02})),
                peer(2));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
        } finally {
            sub.stop();
        }
    }

    private static ParsedBundle identified(final ParsedBundle bundle, final Bytes identity) {
        return new ParsedBundle(bundle.metadata(), bundle.messages(), bundle.rawBundleBytes(), identity);
    }

    @Test
    void rejectedProof_releasesIdentitySoValidRenewalCanRetry() throws Exception {
        final var rejected = new CountDownLatch(1);
        final var barrier = new CountDownLatch(1);
        final var rpc = new StubRpc() {
            @Override
            public String ethCallFrom(final String from, final String to, final String data, final String blockTag) {
                if (previewDataAtPending.isEmpty()) {
                    previewDataAtPending.add(data);
                    rejected.countDown();
                    throw new JsonRpcException(-32000, "execution reverted");
                }
                // Reaching the other channel proves the rejected request's finally block ran.
                if (data.contains("bbbbbbbb")) {
                    barrier.countDown();
                }
                return super.ethCallFrom(from, to, data, blockTag);
            }
        };
        rpc.sendLatch = new CountDownLatch(2);
        final var sub = submitter(rpc, new SimpleMetrics());
        final Bytes identity = Bytes.wrap(new byte[] {0x01});
        sub.submit(CONTRACT, channel(), identified(bundle(Bytes.wrap(new byte[] {0x01}), 1), identity), INBOUND);
        sub.submit(
                CONTRACT,
                channelWithTag((byte) 0x0b),
                bundle(Bytes.wrap(new byte[] {(byte) 0xbb, (byte) 0xbb, (byte) 0xbb, (byte) 0xbb}), 1),
                INBOUND);
        sub.start();
        try {
            assertThat(rejected.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(barrier.await(5, TimeUnit.SECONDS)).isTrue();
            sub.submit(
                    CONTRACT,
                    channel(),
                    identified(bundle(Bytes.wrap(new byte[] {0x55, 0x55, 0x55, 0x55}), 1), identity),
                    INBOUND);
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(3);
            assertThat(rpc.previewDataAtPending.get(2)).contains("55555555");
        } finally {
            sub.stop();
        }
    }

    @Test
    void sameIdentityOnDifferentServiceContracts_isNotSuppressed() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var sub = submitter(rpc, new SimpleMetrics());
        final var parsed = identified(bundle(Bytes.wrap(new byte[] {0x01}), 1), Bytes.wrap(new byte[] {0x01}));
        sub.submit(CONTRACT, channel(), parsed, INBOUND);
        sub.submit("0x00000000000000000000000000000000000000bb", channel(), parsed, INBOUND);
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(2);
        } finally {
            sub.stop();
        }
    }

    // -------------------------------------------------------------------------
    // submit(): exact-duplicate suppression at enqueue
    // -------------------------------------------------------------------------

    @Test
    void submit_identicalBundleAfterDrain_enqueuesAgain() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics, 1024);
        final String conn = label(conn32());
        sub.start();
        try {
            // Same bundle submitted, drained by the worker, then submitted again: once the first copy
            // has left the queue the identical re-offer is NOT a duplicate and must enqueue + send.
            sub.submit(CONTRACT, channel(), bundle(Bytes.wrap(new byte[] {0x01}), 1, 2L, 1L), INBOUND);
            Thread.sleep(150); // let the worker drain the first before the second arrives
            sub.submit(CONTRACT, channel(), bundle(Bytes.wrap(new byte[] {0x01}), 1, 2L, 1L), INBOUND);
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            sub.stop();
        }
        // Both were sent (not deduped across the drain boundary).
        assertThat(rpc.sendRawCalls.get()).isEqualTo(2);
        assertThat(PrometheusExporter.render(metrics))
                .doesNotContain("clpr_evm_tx_queue_deduped{channel_id=\"" + conn + "\"}");
    }

    @Test
    void submit_emptyActiveInitialBundle_skipped() {
        final var rpc = new StubRpc();
        final var metrics = new SimpleMetrics();
        // next=1, acked=0, ACTIVE is the initial post-completeChannel state — nothing to deliver.
        submitter(rpc, metrics)
                .submit(
                        CONTRACT,
                        channel(),
                        bundle(Bytes.wrap(new byte[] {0x01}), 1, 1L, 0L, ClprChannelStatus.ACTIVE),
                        INBOUND);

        assertThat(PrometheusExporter.render(metrics))
                .contains("clpr_sync_bundle_skipped{channel_id=\"" + label(conn32())
                        + "\",peer=\"anonymous\",reason=\"empty\"} 1");
    }

    @Test
    void submit_statusOnlyCloseAtInitialCounters_isNotDroppedAsEmpty() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(1);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        sub.start();
        try {
            // A status-only close rides at next=1/acked=0 on a never-used channel but conveys
            // CLOSING — it must be submitted (the empty-bundle guard is ACTIVE-only), not dropped.
            sub.submit(
                    CONTRACT,
                    channel(),
                    bundle(Bytes.wrap(new byte[] {0x01}), 0, 1L, 0L, ClprChannelStatus.CLOSING),
                    INBOUND);

            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.sendRawCalls.get()).isEqualTo(1);
            assertThat(PrometheusExporter.render(metrics))
                    .doesNotContain("clpr_sync_bundle_skipped{channel_id=\"" + label(conn32())
                            + "\",peer=\"anonymous\",reason=\"empty\"}");
        } finally {
            sub.stop();
        }
    }

    @Test
    void submit_authorityOnlyBundle_zeroMessagesDefaultMetadata_isSubmitted() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(1);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        sub.start();
        try {
            // A HieroProof v1 chain + block-witness bundle has no channel leaf: zero messages and the
            // default (PENDING, all-zero) metadata. It only advances the trust anchor, so it must reach
            // the contract rather than be dropped as an empty initial-state bundle.
            sub.submit(
                    CONTRACT,
                    channel(),
                    bundle(Bytes.wrap(new byte[] {0x08, 0x01}), 0, 0L, 0L, ClprChannelStatus.PENDING),
                    INBOUND);

            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.sendRawCalls.get()).isEqualTo(1);
            assertThat(PrometheusExporter.render(metrics))
                    .doesNotContain("clpr_sync_bundle_skipped{channel_id=\"" + label(conn32())
                            + "\",peer=\"anonymous\",reason=\"empty\"}");
        } finally {
            sub.stop();
        }
    }

    // -------------------------------------------------------------------------
    // HieroProof v1 envelopes: codec -> submitter -> submitBundle calldata
    // -------------------------------------------------------------------------

    private static final byte[] HIERO_CHAIN = {7, 7, 7, 7};
    private static final byte[] HIERO_WITNESS = {9, 9, 9};

    @Test
    void hieroStateProofEnvelope_isSubmittedVerbatimAndAdvancesTheCursor() throws Exception {
        final Bytes envelope = Bytes.wrap(hieroEnvelope(hieroStateProof(), null, null));

        final ParsedBundle parsed = new HieroProofCodec().parseBundle(envelope, 0L);

        // channel acked=4 plus one message in the bundle: the bundle's frontier is 4 + 1 + 1.
        assertThat(parsed.messages()).hasSize(1);
        assertThat(parsed.metadata().nextMessageId()).isEqualTo(6L);
        assertThat(parsed.metadata().receivedMessageId()).isEqualTo(2L);
        assertThat(submittedCallData(parsed)).contains(HexFormat.of().formatHex(envelope.toByteArray()));
    }

    @Test
    void hieroStateProofWithProvenanceEnvelope_isSubmittedVerbatim() throws Exception {
        final Bytes envelope = Bytes.wrap(hieroEnvelope(hieroStateProof(), HIERO_CHAIN, null));

        final ParsedBundle parsed = new HieroProofCodec().parseBundle(envelope, 0L);

        assertThat(parsed.messages()).hasSize(1);
        assertThat(submittedCallData(parsed)).contains(HexFormat.of().formatHex(envelope.toByteArray()));
    }

    @Test
    void hieroAuthorityOnlyEnvelope_isSubmittedVerbatimAndLeavesTheCursorUnchanged() throws Exception {
        final Bytes envelope = Bytes.wrap(hieroEnvelope(null, HIERO_CHAIN, HIERO_WITNESS));

        final ParsedBundle parsed = new HieroProofCodec().parseBundle(envelope, 2L);

        // No messages and no cursor information at all: nothing for the relay to advance.
        assertThat(parsed.messages()).isEmpty();
        assertThat(parsed.metadata()).isEqualTo(ClprQueueMetadata.DEFAULT);
        assertThat(submittedCallData(parsed)).contains(HexFormat.of().formatHex(envelope.toByteArray()));
    }

    @Test
    void hieroNativeProof_isStillSubmittedVerbatim() throws Exception {
        final Bytes nativeProof = Bytes.wrap(hieroStateProof());

        final ParsedBundle parsed = new HieroProofCodec().parseBundle(nativeProof, 0L);

        assertThat(parsed.messages()).hasSize(1);
        assertThat(submittedCallData(parsed)).contains(HexFormat.of().formatHex(nativeProof.toByteArray()));
    }

    /** Submits through the real submitter and returns the {@code submitBundle} calldata of the preview call. */
    private String submittedCallData(final ParsedBundle parsed) throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(1);
        final var sub = submitter(rpc, new SimpleMetrics());
        sub.start();
        try {
            sub.submit(CONTRACT, channel(), parsed, INBOUND);
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            sub.stop();
        }
        assertThat(rpc.previewDataAtPending).hasSize(1);
        return rpc.previewDataAtPending.get(0).toLowerCase();
    }

    /** A native-format StateProof with a ClprChannel leaf (acked=4, received=2, ACTIVE) and one message leaf. */
    private static byte[] hieroStateProof() {
        final byte[] channelLeaf = stateItemLeaf(
                60,
                ClprChannelView.PROTOBUF
                        .toBytes(ClprChannelView.newBuilder()
                                .status(ClprChannelStatus.ACTIVE)
                                .ackedMessageId(4L)
                                .receivedMessageId(2L)
                                .build())
                        .toByteArray());
        final ClprMessagePayload payload = ClprMessagePayload.newBuilder()
                .message(ClprMessage.newBuilder()
                        .messageData(Bytes.wrap(new byte[] {1, 2, 3}))
                        .build())
                .build();
        final byte[] messageLeaf = stateItemLeaf(
                62,
                ClprMessageValue.PROTOBUF
                        .toBytes(ClprMessageValue.newBuilder().payload(payload).build())
                        .toByteArray());
        return concat(
                lengthDelimited(1, lengthDelimited(4, channelLeaf)),
                lengthDelimited(1, lengthDelimited(4, messageLeaf)));
    }

    /** StateItem{value(3) = StateValue{field = value}}. */
    private static byte[] stateItemLeaf(final int stateValueField, final byte[] value) {
        return lengthDelimited(3, lengthDelimited(stateValueField, value));
    }

    private static byte[] hieroEnvelope(final byte[] stateProof, final byte[] chain, final byte[] witness) {
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.writeBytes(new byte[] {0x08, 0x01});
        if (stateProof != null) {
            out.writeBytes(lengthDelimited(2, stateProof));
        }
        if (chain != null) {
            out.writeBytes(lengthDelimited(3, chain));
        }
        if (witness != null) {
            out.writeBytes(lengthDelimited(4, witness));
        }
        return out.toByteArray();
    }

    private static byte[] lengthDelimited(final int field, final byte[] value) {
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        // The tag is itself a varint: fields above 15 (e.g. StateValue's 60 and 62) need two bytes.
        int tag = (field << 3) | 2;
        while ((tag & ~0x7f) != 0) {
            out.write((tag & 0x7f) | 0x80);
            tag >>>= 7;
        }
        out.write(tag);
        int len = value.length;
        while ((len & ~0x7f) != 0) {
            out.write((len & 0x7f) | 0x80);
            len >>>= 7;
        }
        out.write(len);
        out.writeBytes(value);
        return out.toByteArray();
    }

    private static byte[] concat(final byte[]... parts) {
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (final byte[] p : parts) {
            out.writeBytes(p);
        }
        return out.toByteArray();
    }

    // -------------------------------------------------------------------------
    // submit(): empty-bundle guard
    // -------------------------------------------------------------------------

    @Test
    void worker_processesInFifoOrderWithFreshNoncePerRequest() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(2);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        sub.start();
        try {
            // Distinct proofs so the previews are distinguishable and the enqueue order is checkable.
            // Distinct peers: a second bundle from the same peer would replace the first if still queued.
            sub.submit(
                    CONTRACT, channel(), bundle(Bytes.wrap(new byte[] {0x0a, 0x0a, 0x0a, 0x0a}), 1, 2L, 1L), peer(1));
            sub.submit(
                    CONTRACT, channel(), bundle(Bytes.wrap(new byte[] {0x0b, 0x0b, 0x0b, 0x0b}), 1, 3L, 2L), peer(2));

            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();

            assertThat(rpc.sendRawCalls.get()).isEqualTo(2);
            // One latest-nonce read per request (no cache).
            assertThat(rpc.txCountCalls.get()).isEqualTo(2);
            // Previews (and therefore submissions) happened in enqueue order.
            assertThat(rpc.previewDataAtPending).hasSize(2);
            assertThat(rpc.previewDataAtPending.get(0)).contains("0a0a0a0a");
            assertThat(rpc.previewDataAtPending.get(1)).contains("0b0b0b0b");
        } finally {
            sub.stop();
        }
    }

    @Test
    void worker_roundRobinsAcrossChannelsSoNoneStarves() throws Exception {
        final var rpc = new StubRpc();
        rpc.sendLatch = new CountDownLatch(3);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics);
        final var connA = channel(); // id first byte 0x0a
        final var connB = channelWithTag((byte) 0x0b);
        // Enqueue A1, A2 (same conn, different peers) then B1 BEFORE starting the worker. FIFO would
        // drain A1, A2, B1 and starve B behind A; round-robin must instead drain A1, B1, A2.
        sub.submit(
                CONTRACT,
                connA,
                bundle(Bytes.wrap(new byte[] {(byte) 0xa1, (byte) 0xa1, (byte) 0xa1, (byte) 0xa1}), 1, 2L, 1L),
                peer(1));
        sub.submit(
                CONTRACT,
                connA,
                bundle(Bytes.wrap(new byte[] {(byte) 0xa2, (byte) 0xa2, (byte) 0xa2, (byte) 0xa2}), 1, 3L, 2L),
                peer(2));
        sub.submit(
                CONTRACT,
                connB,
                bundle(Bytes.wrap(new byte[] {(byte) 0xb1, (byte) 0xb1, (byte) 0xb1, (byte) 0xb1}), 1, 2L, 1L),
                peer(1));
        sub.start();
        try {
            assertThat(rpc.sendLatch.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(rpc.previewDataAtPending).hasSize(3);
            assertThat(rpc.previewDataAtPending.get(0)).contains("a1a1a1a1");
            assertThat(rpc.previewDataAtPending.get(1)).contains("b1b1b1b1");
            assertThat(rpc.previewDataAtPending.get(2)).contains("a2a2a2a2");
        } finally {
            sub.stop();
        }
    }

    // -------------------------------------------------------------------------
    // Real queue + worker thread: FIFO ordering and a fresh nonce per request.
    // -------------------------------------------------------------------------

    /**
     * Regression test for the nonce-collision bug.
     *
     * <p>1000 connections all share one {@link AccountTransactionSubmitter} (same signing key, same
     * network — the production shape via {@code LocalNetworkAdapter.accountSubmitterFor}). Each submits
     * {@code bundlesPerConnection} distinct bundles. The single serial worker must read a fresh {@code latest} nonce
     * before every transaction and confirm each one before moving to the next, so every nonce it reads must be unique.
     * Any concurrent nonce read — which was the pre-fix bug — would produce a duplicate and cause a node rejection on
     * the real chain.
     *
     * <p>{@link NonceProbingRpc} models {@code latest} the way a real node does — a pure read of the mined count that
     * advances only on broadcast — so two overlapping readers genuinely observe the same value. Three independent
     * assertions then pin the invariant: the read/broadcast critical section is never entered twice at once, every
     * observed count is distinct, and the nonces decoded back off the signed wire bytes are exactly
     * {@code 0..totalBundles-1} with no repeats and no gaps.
     */
    @ParameterizedTest(name = "bundlesPerConnection={0}")
    @ValueSource(ints = {1, 4, 8})
    void nonce_isNeverReusedAcrossConnections_highConcurrency(final int bundlesPerConnection) throws Exception {
        final int connectionCount = 1_000;
        final int totalBundles = connectionCount * bundlesPerConnection;

        final var rpc = new NonceProbingRpc();
        rpc.sendLatch = new CountDownLatch(totalBundles);
        final var metrics = new SimpleMetrics();
        final var sub = submitter(rpc, metrics); // default capacity 256 >= max(8)

        sub.start();
        try {
            for (int c = 0; c < connectionCount; c++) {
                final var channel = channelWithIndex(c);
                for (int b = 0; b < bundlesPerConnection; b++) {
                    // One peer per bundle index: a bundle from a peer that is still queued would be replaced.
                    sub.submit(CONTRACT, channel.channelId(), bundleForIndex(c, b), peer(b));
                }
            }

            assertThat(rpc.sendLatch.await(120, TimeUnit.SECONDS)).isTrue();

            // One broadcast and one latest-nonce read per bundle — the serial worker never batches.
            assertThat(rpc.sendRawCalls.get()).isEqualTo(totalBundles);
            assertThat(rpc.txCountCalls.get()).isEqualTo(totalBundles);

            // The invariant the whole fix rests on: never two nonce holders at once.
            assertThat(rpc.maxInFlight.get()).isEqualTo(1);

            // Every read of the mined count returned a distinct value.
            assertThat(new HashSet<>(rpc.observedNonces)).hasSize(totalBundles);

            // Ground truth off the wire: decode what was actually signed. Concurrent readers would
            // sign duplicate nonces here regardless of how the stub answered the query.
            final List<Long> signedNonces = rpc.sentRawTxs.stream()
                    .map(AccountTransactionSubmitterTest::signedNonceOf)
                    .toList();
            assertThat(signedNonces)
                    .isEqualTo(LongStream.range(0, totalBundles).boxed().toList());
        } finally {
            sub.stop();
        }
    }

    private static class StubRpc extends TestEvmJsonRpcClient {
        final AtomicInteger sendRawCalls = new AtomicInteger(0);
        final AtomicInteger txCountCalls = new AtomicInteger(0);
        final AtomicInteger receiptCalls = new AtomicInteger(0);
        final AtomicInteger estimateGasCalls = new AtomicInteger(0);
        final AtomicInteger blockHeaderCalls = new AtomicInteger(0);
        final List<String> previewDataAtPending = new CopyOnWriteArrayList<>();
        final List<String> sentRawTxs = new CopyOnWriteArrayList<>();
        long baseFeePerGas = 10L * GWEI;
        // After the first block-header read (which sets the initial fee), return this base fee instead,
        // simulating a mid-flight base-fee rise the per-round re-price should track. Null = no rise.
        @Nullable
        Long raisedBaseFeePerGas = null;

        String receiptStatus = "0x1";
        boolean previewReverts = false;
        String previewRevertMessage = "execution reverted: ClprReplayDetected";
        // Return a null receipt for the first N receipt reads (simulates a not-yet-mined tx).
        int nullReceiptsBeforeSuccess = 0;
        // Throw on the first N sends (simulates transient/definite send errors).
        int sendErrorsBeforeSuccess = 0;
        int sendErrorCode = -32000;
        String sendErrorMessage = "boom";
        long estimatedGas = 5_000_000L;
        // Nonce returned by ethGetTransactionCount: the first read (the request's nonce) is 0; later
        // reads return this, letting a test simulate the on-chain nonce advancing past ours.
        long laterNonce = 0L;

        @Nullable
        CountDownLatch sendLatch;

        @Override
        public BigInteger ethGetBalance(final String address, final String blockTag) {
            // Metric rendering runs scrape-time updaters; keep unit tests off the real RPC network.
            return BigInteger.TEN.pow(18);
        }

        @Override
        public BlockHeader ethGetBlockHeaderByNumber(final String blockTag) {
            final long fee = blockHeaderCalls.incrementAndGet() > 1 && raisedBaseFeePerGas != null
                    ? raisedBaseFeePerGas
                    : baseFeePerGas;
            return minimalBlockHeader(BigInteger.valueOf(fee));
        }

        private BlockHeader minimalBlockHeader(final BigInteger baseFeePerGas) {
            return new BlockHeader(
                    ZERO_HASH,
                    ZERO_HASH,
                    Address.ZERO,
                    ZERO_HASH,
                    ZERO_HASH,
                    ZERO_HASH,
                    ZERO_HASH,
                    BigInteger.ZERO,
                    BigInteger.ONE,
                    BigInteger.ZERO,
                    BigInteger.ZERO,
                    BigInteger.ZERO,
                    Bytes.EMPTY,
                    ZERO_HASH,
                    ZERO_HASH,
                    baseFeePerGas,
                    ZERO_HASH,
                    BigInteger.ZERO,
                    BigInteger.ZERO,
                    ZERO_HASH,
                    ZERO_HASH,
                    null, // blockAccessListHash (EIP-7928) — pre-Amsterdam test header
                    null, // slotNumber (EIP-7732) — pre-Amsterdam test header
                    ZERO_HASH);
        }

        @Override
        public long ethGetTransactionCount(final String address, final String blockTag) {
            return txCountCalls.incrementAndGet() == 1 ? 0L : laterNonce;
        }

        @Override
        public long ethEstimateGas(final String from, final String to, final String data) {
            estimateGasCalls.incrementAndGet();
            return estimatedGas;
        }

        @Override
        public String ethSendRawTransaction(final String signedTxHex) {
            final int n = sendRawCalls.incrementAndGet();
            sentRawTxs.add(signedTxHex);
            if (sendLatch != null) {
                sendLatch.countDown();
            }
            if (n <= sendErrorsBeforeSuccess) {
                throw new JsonRpcException(sendErrorCode, sendErrorMessage);
            }
            return TX_HASH;
        }

        @Override
        public @Nullable JsonNode ethGetTransactionReceipt(final String txHash) {
            if (receiptCalls.incrementAndGet() <= nullReceiptsBeforeSuccess) {
                return null;
            }
            return receipt(receiptStatus);
        }

        @Override
        public String ethCallFrom(final String from, final String to, final String data, final String blockTag) {
            if ("pending".equals(blockTag)) {
                previewDataAtPending.add(data);
                if (previewReverts) {
                    throw new JsonRpcException(-32000, previewRevertMessage);
                }
            }
            return "0x";
        }
    }

    // -------------------------------------------------------------------------
    // Nonce-collision regression: 1000 connections × {1,4,8} bundles per connection
    // -------------------------------------------------------------------------

    /**
     * A {@link StubRpc} variant that models the real {@code eth_getTransactionCount(addr, "latest")} contract: the call
     * is a <em>pure read</em> of the mined transaction count, and that count advances only when a transaction is
     * actually broadcast (and, in this stub, mines immediately).
     *
     * <p>This modelling is what gives the nonce-collision test its teeth. A stub that handed out an ever-incrementing
     * counter per call would report unique nonces however many threads asked at once, making any uniqueness assertion a
     * tautology. Here two overlapping readers both observe the same un-advanced {@link #minedNonce} and go on to sign
     * at the same slot — which is exactly the pre-fix collision.
     *
     * <p>{@link #maxInFlight} additionally records the greatest number of threads simultaneously between a nonce read
     * and its matching broadcast. The submitter's core invariant is that this never exceeds one.
     */
    private static class NonceProbingRpc extends StubRpc {

        /** Mined transaction count. Advances only on broadcast, never on read. */
        final AtomicLong minedNonce = new AtomicLong(0);

        /** Every value returned by {@code ethGetTransactionCount}, in call order. */
        final CopyOnWriteArrayList<Long> observedNonces = new CopyOnWriteArrayList<>();
        /** High-water mark of {@link #inFlight}. Must stay at one. */
        final AtomicInteger maxInFlight = new AtomicInteger(0);
        /** Threads currently between a nonce read and its broadcast. */
        private final AtomicInteger inFlight = new AtomicInteger(0);

        @Override
        public long ethGetTransactionCount(final String address, final String blockTag) {
            txCountCalls.incrementAndGet();
            maxInFlight.accumulateAndGet(inFlight.incrementAndGet(), Math::max);
            final long mined = minedNonce.get();
            observedNonces.add(mined);
            return mined;
        }

        @Override
        public String ethSendRawTransaction(final String signedTxHex) {
            // The broadcast transaction mines immediately (receiptStatus "0x1"), so latest advances by
            // one. Both updates land before super() counts the latch down, so a waiting main thread
            // never observes a half-applied state.
            minedNonce.incrementAndGet();
            inFlight.decrementAndGet();
            return super.ethSendRawTransaction(signedTxHex);
        }
    }

    /**
     * Decode the {@code nonce} field of a signed EIP-1559 transaction ({@code 0x02 || rlp([chainId, nonce, …])}).
     * Reading the nonce back off the wire is the ground truth for what the submitter actually signed, independent of
     * how the stub answered the nonce query.
     */
    private static long signedNonceOf(final String rawTxHex) {
        final byte[] raw = HexFormat.of().parseHex(rawTxHex.substring(2));
        int i = 1; // skip the 0x02 transaction-type byte
        final int listPrefix = raw[i] & 0xff; // RLP list header
        i += listPrefix >= 0xf8 ? 1 + (listPrefix - 0xf7) : 1;
        i = skipRlpItem(raw, i); // field 1: chainId
        return readRlpLong(raw, i); // field 2: nonce
    }

    private static int skipRlpItem(final byte[] raw, final int i) {
        final int p = raw[i] & 0xff;
        if (p < 0x80) {
            return i + 1; // single byte encodes itself
        }
        if (p <= 0xb7) {
            return i + 1 + (p - 0x80); // short string
        }
        throw new IllegalArgumentException("unexpected RLP prefix 0x" + Integer.toHexString(p));
    }

    private static long readRlpLong(final byte[] raw, final int i) {
        final int p = raw[i] & 0xff;
        if (p < 0x80) {
            return p; // single byte encodes itself
        }
        if (p > 0xb7) {
            throw new IllegalArgumentException("unexpected RLP prefix 0x" + Integer.toHexString(p));
        }
        long value = 0; // 0x80 is the empty string, i.e. zero
        for (int k = 0; k < p - 0x80; k++) {
            value = (value << 8) | (raw[i + 1 + k] & 0xff);
        }
        return value;
    }
}
