// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.e2e.tests;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.relay.e2e.E2EEnvironment;
import org.hiero.clpr.relay.e2e.E2ETest;
import org.hiero.clpr.relay.e2e.chain.BesuNetwork;
import org.hiero.clpr.relay.e2e.chain.BesuNetworkSpec;
import org.hiero.clpr.relay.e2e.chain.BesuNode;
import org.hiero.clpr.relay.e2e.chain.RawJsonRpc;
import org.hiero.clpr.relay.e2e.channel.Channel;
import org.hiero.clpr.relay.e2e.channel.ChannelSpec;
import org.hiero.clpr.relay.e2e.endpoint.EvmEndpoint;
import org.hiero.clpr.relay.e2e.endpoint.EvmEndpointSpec;
import org.hiero.clpr.relay.e2e.endpoint.RelayYamlWriter;
import org.hiero.clpr.relay.e2e.load.InjectionRun;
import org.hiero.clpr.relay.e2e.load.MessageShape;

/**
 * Validator-set rotations crossed by a bundle, against the real {@code QbftHeaderModeVerifier}.
 *
 * <p>Each scenario completes a channel between two chains, so each chain's verifier anchors on the other's
 * validator set at that moment. Then the relays are stopped, so that no bundle can advance an anchor in
 * between, and validators are voted in or out. After the relays restart, a message sent from each side is only
 * delivered if the destination chain's verifier accepts the bundle built over the new set. The bundle must carry
 * exactly the hops the verifier requires: every change block except what the current block may change by itself
 * (one member), on top of the trusted list the anchor holds. Delivery therefore proves the hops were built and
 * verified; the endpoint's {@code bundle CONSTRUCTED} log line is checked as well, to show which path was taken.
 *
 * <p>Complements {@link QbftChannelE2ETest}, whose single-validator chains only ever send an empty hop
 * list. Like it, these tests never call {@code getLedgerConfiguration}. Not covered here: a change landing
 * exactly at the current block (it cannot be forced deterministically on a live chain; the real-chain unit
 * tests in {@code QbftRealBesuHeadersTest} cover that shape), and contract-mode rotation (see
 * {@link QbftContractModeRotationE2ETest}).
 */
class QbftRotationE2ETest {

    /** One validator-set change on a chain, voted by the listed validators (node indexes). */
    private record Vote(boolean add, int targetNodeIndex, List<Integer> voters, int validatorCountAfter) {
        static Vote remove(final int targetNodeIndex, final int validatorCountAfter, final Integer... voters) {
            return new Vote(false, targetNodeIndex, List.of(voters), validatorCountAfter);
        }

        static Vote add(final int targetNodeIndex, final int validatorCountAfter, final Integer... voters) {
            return new Vote(true, targetNodeIndex, List.of(voters), validatorCountAfter);
        }
    }

    /** The hops and trusted-list size a bundle from a rotated chain must have been built with. */
    private record Expect(int hops, int trustedSetSize) {}

    @E2ETest(timeoutSeconds = 1500)
    void two_validator_removals_cross_one_hop(final E2EEnvironment env) {
        // 4 -> 3 -> 2. The set at the current block is two members from the anchored four, so the first change
        // block is a hop and the second change is left to the current block.
        runScenario(
                env,
                BesuNetworkSpec.singleNode().withValidators(4),
                List.of(Vote.remove(3, 3, 0, 1, 2), Vote.remove(2, 2, 0, 1)),
                new Expect(1, 4),
                BesuNetworkSpec.singleNode(),
                List.of(),
                null);
    }

    @E2ETest(timeoutSeconds = 1800)
    void three_removals_cross_two_hops_and_the_peer_chain_rotates_too(final E2EEnvironment env) {
        // Chain A: 5 -> 4 -> 3 -> 2, so two hops on top of a five-member trusted list. Chain B also rotates
        // (4 -> 3 -> 2, one hop), so the same checks run in the other direction against chain A's verifier.
        runScenario(
                env,
                BesuNetworkSpec.singleNode().withValidators(5),
                List.of(Vote.remove(4, 4, 0, 1, 2), Vote.remove(3, 3, 0, 1, 2), Vote.remove(2, 2, 0, 1)),
                new Expect(2, 5),
                BesuNetworkSpec.singleNode().withValidators(4),
                List.of(Vote.remove(3, 3, 0, 1, 2), Vote.remove(2, 2, 0, 1)),
                new Expect(1, 4));
    }

    @E2ETest(timeoutSeconds = 1500)
    void an_added_validator_is_a_single_change_and_needs_no_hop(final E2EEnvironment env) {
        // 4 -> 5 by voting in a running full node. One added member is what the current block may change by
        // itself, so there is no hop, but the verifier now takes the "member added" branch of the trust-link rule.
        runScenario(
                env,
                BesuNetworkSpec.singleNode().withValidators(4).withFullNodes(1),
                List.of(Vote.add(4, 5, 0, 1, 2)),
                new Expect(0, 4),
                BesuNetworkSpec.singleNode(),
                List.of(),
                null);
    }

    @E2ETest(timeoutSeconds = 1800)
    void a_low_hop_cap_catches_a_far_behind_peer_up_over_several_bundles(final E2EEnvironment env) {
        // Chain A: 5 -> 4 -> 3 -> 2 with a cap of one hop per bundle. The first bundle carries one hop and is
        // proven at the next change block (the set there is one member from the set after the hop), so the peer's
        // anchor moves to a three-member set; the second bundle needs no hop and is proven at the head. The message
        // sent after the rotations only travels in the second bundle, so its delivery shows the peer caught up.
        runScenario(
                env,
                BesuNetworkSpec.singleNode().withValidators(5),
                List.of(Vote.remove(4, 4, 0, 1, 2), Vote.remove(3, 3, 0, 1, 2), Vote.remove(2, 2, 0, 1)),
                new Expect(1, 5),
                BesuNetworkSpec.singleNode(),
                List.of(),
                null,
                1,
                List.of(new Expect(0, 3)));
    }

    private static void runScenario(
            final E2EEnvironment env,
            final BesuNetworkSpec specA,
            final List<Vote> votesA,
            final Expect expectA,
            final BesuNetworkSpec specB,
            final List<Vote> votesB,
            final Expect expectB) {
        runScenario(env, specA, votesA, expectA, specB, votesB, expectB, null, List.of());
    }

    private static void runScenario(
            final E2EEnvironment env,
            final BesuNetworkSpec specA,
            final List<Vote> votesA,
            final Expect expectA,
            final BesuNetworkSpec specB,
            final List<Vote> votesB,
            final Expect expectB,
            final Integer maxHopsPerBundleA,
            final List<Expect> followUpExpectA) {
        final BesuNetwork besuA = env.besuNetworks().add(specA);
        final BesuNetwork besuB = env.besuNetworks().add(specB);

        final EvmEndpoint epA = env.endpoints().add(EvmEndpointSpec.defaults().withId("ep-a"));
        final EvmEndpoint epB = env.endpoints().add(EvmEndpointSpec.defaults().withId("ep-b"));

        final Channel channel =
                env.channels().create(ChannelSpec.between(besuA, besuB).endpoints(epA, epB));

        env.besuNetworks().startAll();
        env.besuNetworks().deployAll();
        env.channels().wireHeaderMode(channel);
        configureEndpoint(epA, besuA, besuB, channel, maxHopsPerBundleA);
        configureEndpoint(epB, besuB, besuA, channel, null);
        env.endpoints().startAll();

        assertThat(channel.a().status()).isEqualTo(ClprChannelStatus.ACTIVE);
        assertThat(channel.b().status()).isEqualTo(ClprChannelStatus.ACTIVE);
        for (final EvmEndpoint endpoint : new EvmEndpoint[] {epA, epB}) {
            env.await().channelLive(endpoint, channel.metricLabel(), Duration.ofMinutes(3));
        }

        // Baseline in both directions with the original sets, so the channel is known good before anything changes.
        final InjectionRun baselineA = env.messages().enqueue(channel.a(), 1, MessageShape.small());
        final InjectionRun baselineB = env.messages().enqueue(channel.b(), 1, MessageShape.small());
        baselineA.awaitAllConfirmed(Duration.ofMinutes(3));
        baselineB.awaitAllConfirmed(Duration.ofMinutes(3));
        env.await().peerReceivedAll(channel.a(), baselineA.messageIds(), Duration.ofMinutes(5));
        env.await().peerReceivedAll(channel.b(), baselineB.messageIds(), Duration.ofMinutes(5));
        assertThat(validatorsOf(besuA)).as("chain A's starting set").hasSize(specA.validatorCount());
        assertThat(validatorsOf(besuB)).as("chain B's starting set").hasSize(specB.validatorCount());

        // With both relays down neither chain can pull a bundle from the other, so each verifier's anchor stays
        // on the original set while the sets change.
        epA.stop();
        epB.stop();
        applyVotes(besuA, votesA);
        applyVotes(besuB, votesB);
        epA.start();
        epB.start();
        for (final EvmEndpoint endpoint : new EvmEndpoint[] {epA, epB}) {
            env.await().channelLive(endpoint, channel.metricLabel(), Duration.ofMinutes(3));
        }

        // Each of these needs a bundle built over the rotated set.
        final InjectionRun afterA = env.messages().enqueue(channel.a(), 1, MessageShape.small());
        final InjectionRun afterB = env.messages().enqueue(channel.b(), 1, MessageShape.small());
        afterA.awaitAllConfirmed(Duration.ofMinutes(3));
        afterB.awaitAllConfirmed(Duration.ofMinutes(3));
        assertThat(afterA.reverted()).as("the send on chain A did not revert").isZero();
        assertThat(afterB.reverted()).as("the send on chain B did not revert").isZero();
        env.await().peerReceivedAll(channel.a(), afterA.messageIds(), Duration.ofMinutes(5));
        env.await().peerReceivedAll(channel.b(), afterB.messageIds(), Duration.ofMinutes(5));
        env.await().queueDrained(channel.a(), Duration.ofMinutes(5));
        env.await().queueDrained(channel.b(), Duration.ofMinutes(5));

        // Delivery already implies the verifier accepted the bundle; the log shows which shape it had.
        assertBuiltBundle(epA, expectA, "A");
        assertBuiltBundle(epB, expectB, "B");
        for (final Expect followUp : followUpExpectA) {
            assertBuiltBundle(epA, followUp, "A (follow-up)");
        }
        if (maxHopsPerBundleA != null) {
            assertThat(epA.logs().matching("(?s).*catch-up truncated at " + maxHopsPerBundleA + " hops.*"))
                    .as("endpoint A truncated its catch-up at the hop cap")
                    .isNotEmpty();
        }

        if (!votesA.isEmpty()) {
            assertThat(validatorsOf(besuA))
                    .as("chain A's final set")
                    .hasSize(votesA.getLast().validatorCountAfter());
        }
        if (!votesB.isEmpty()) {
            assertThat(validatorsOf(besuB))
                    .as("chain B's final set")
                    .hasSize(votesB.getLast().validatorCountAfter());
        }
        for (final EvmEndpoint endpoint : new EvmEndpoint[] {epA, epB}) {
            assertThat(endpoint.metrics().gauge("clpr_sync_channels_failing", Map.of()))
                    .as(endpoint.id() + " reports no failing channels")
                    .isEqualTo(0.0);
        }
        for (final BesuNetwork network : env.besuNetworks().all()) {
            assertThat(network.inspect()
                            .revertedTransactions(0, network.inspect().headBlockNumber()))
                    .as("no reverted transactions on " + network.id())
                    .isEmpty();
        }
    }

    private static void assertBuiltBundle(final EvmEndpoint endpoint, final Expect expect, final String side) {
        if (expect == null) {
            return;
        }
        final String regex = "(?s).*bundle CONSTRUCTED \\(header mode\\).*hops=" + expect.hops() + " trustedSetSize="
                + expect.trustedSetSize() + ".*";
        assertThat(endpoint.logs().matching(regex))
                .as("endpoint " + side + " built a bundle with " + expect.hops() + " hop(s) on a "
                        + expect.trustedSetSize() + "-member trusted set")
                .isNotEmpty();
    }

    private static void applyVotes(final BesuNetwork besu, final List<Vote> votes) {
        for (final Vote vote : votes) {
            final BesuNode target = besu.nodes().get(vote.targetNodeIndex());
            for (final int voter : vote.voters()) {
                try (RawJsonRpc rpc = new RawJsonRpc(besu.validator(voter).jsonRpcUrl())) {
                    rpc.call(
                            "qbft_proposeValidatorVote",
                            RawJsonRpc.str(target.nodeKey().address()),
                            Boolean.toString(vote.add()));
                }
            }
            awaitValidatorCount(besu, vote.validatorCountAfter());
        }
    }

    private static List<String> validatorsOf(final BesuNetwork besu) {
        try (RawJsonRpc rpc = new RawJsonRpc(besu.jsonRpcUrl())) {
            final JsonNode validators = rpc.call("qbft_getValidatorsByBlockNumber", RawJsonRpc.str("latest"));
            final List<String> out = new ArrayList<>();
            validators.forEach(v -> out.add(v.asText()));
            return out;
        }
    }

    private static void awaitValidatorCount(final BesuNetwork besu, final int expected) {
        final Instant deadline = Instant.now().plus(Duration.ofMinutes(2));
        List<String> current = validatorsOf(besu);
        while (current.size() != expected && Instant.now().isBefore(deadline)) {
            try {
                Thread.sleep(1_000);
            } catch (final InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("interrupted waiting for " + expected + " validators", e);
            }
            current = validatorsOf(besu);
        }
        assertThat(current)
                .as("validator set of " + besu.id() + " after the vote")
                .hasSize(expected);
    }

    /** Wires {@code endpoint} to serve {@code local}'s side of {@code channel} in hop-based header mode. */
    private static void configureEndpoint(
            final EvmEndpoint endpoint,
            final BesuNetwork local,
            final BesuNetwork peer,
            final Channel channel,
            final Integer maxHopsPerBundle) {
        final EvmEndpointSpec spec = endpoint.spec();
        endpoint.addLocalNetwork(new RelayYamlWriter.LocalNetwork(
                local.id(),
                local.chainId(),
                local.endpointRpcUrl(),
                spec.pollInterval().toMillis(),
                spec.requestTimeoutMs(),
                spec.maxRpcRetries(),
                spec.maxGasPriceCapWei(),
                spec.maxMessagesPerBundle(),
                null,
                maxHopsPerBundle));
        endpoint.addService(new RelayYamlWriter.Service(
                local.contracts().clprService(),
                local.id(),
                endpoint.signingKeySlot(),
                spec.discoverChannels(),
                List.of(channel.idHex())));
        endpoint.addPeerProofType(peer.caip2(), "QBFT");
    }
}
