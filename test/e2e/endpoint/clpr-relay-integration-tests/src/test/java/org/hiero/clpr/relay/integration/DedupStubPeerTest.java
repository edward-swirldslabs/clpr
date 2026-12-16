// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.integration;

import static org.hiero.clpr.relay.test.harness.RelayAssertions.assertMetric;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.time.Duration;
import org.hiero.clpr.ClprMessageReplyStatus;
import org.hiero.clpr.relay.test.harness.StubBundles;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

/**
 * A byte-identical re-injected bundle is skipped by the
 * {@link org.hiero.clpr.relay.evm.common.AccountTransactionSubmitter} — observed through the {@code sync.bundle.skipped}
 * counter ({@code reason=rejected}): once the first submission has landed, the re-poked bundle fails the gas-free
 * {@code eth_call} preview (the contract would revert it as stale/replay), so the submitter skips it before it
 * reaches the chain. The identical re-poke isolates dedup-by-preview as the cause.
 *
 * <p>The test therefore waits for the first copy to land before re-poking. While a copy is still queued <em>or in
 * flight</em> the submitter suppresses an equivalent re-offer at enqueue ({@code evm.tx.queue_deduped}), so it would
 * never reach the preview and {@code sync.bundle.skipped} would stay zero. That earlier layer is covered
 * deterministically by {@code AccountTransactionSubmitterTest}; racing it here would make this test timing-dependent.
 */
@EnabledIfEnvironmentVariable(named = "RUN_INTEGRATION_TESTS", matches = ".*")
class DedupStubPeerTest extends OneSidedStubPeerTestBase {

    private static final Duration TIMEOUT = Duration.ofSeconds(30);

    @Test
    void identicalRepokeIsDeduped() throws Exception {
        peer.respondEmpty();

        // Give the relay an outbound DATA to ack/reply, then craft a bundle that the contract accepts.
        interactor.sendMessage(channelId, connectorId, targetApp(), "A->B 0".getBytes());
        final ContractInteractor.ChannelState state = interactor.requireChannelState(channelId);
        final Bytes bundle = StubBundles.stubProof()
                .ackedMessageId(state.receivedMessageId())
                .receivedMessageId(state.nextMessageId() - 1)
                .reply(1L, ClprMessageReplyStatus.SUCCESS, new byte[] {1})
                .build();

        assertMetric(relay.metrics(), "sync", "bundle.skipped")
                .eventually(TIMEOUT)
                .isZero();

        // First injection submits and advances state. Wait for it to land: until then its key is registered
        // (queued / in flight), and an identical re-offer would be suppressed at enqueue instead of previewed.
        poke(bundle);
        assertMetric(relay.metrics(), "sync", "bundle.submissions")
                .eventually(TIMEOUT)
                .isPositive();

        // The byte-identical second is now stale: the gas-free preview reverts it, so the submitter skips it
        // before it ever reaches the contract.
        poke(bundle);

        assertMetric(relay.metrics(), "sync", "bundle.skipped")
                .eventually(TIMEOUT)
                .isPositive();
        // …and it was never submitted: still exactly the first copy's submission.
        assertMetric(relay.metrics(), "sync", "bundle.submissions").isEqualTo(1);
    }
}
