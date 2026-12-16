// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.e2e.tests;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.relay.e2e.E2EEnvironment;
import org.hiero.clpr.relay.e2e.E2ETest;
import org.hiero.clpr.relay.e2e.chain.BesuNetwork;
import org.hiero.clpr.relay.e2e.chain.BesuNetworkSpec;
import org.hiero.clpr.relay.e2e.channel.Channel;
import org.hiero.clpr.relay.e2e.channel.ChannelSpec;
import org.hiero.clpr.relay.e2e.channel.Channels;
import org.hiero.clpr.relay.e2e.endpoint.EvmEndpoint;
import org.hiero.clpr.relay.e2e.endpoint.EvmEndpointSpec;
import org.hiero.clpr.relay.e2e.endpoint.RelayYamlWriter;
import org.hiero.clpr.relay.e2e.load.InjectionRun;
import org.hiero.clpr.relay.e2e.load.MessageShape;

/**
 * Validator-set rotations crossed by a contract-mode bundle, against the real {@code QbftContractModeVerifier}.
 *
 * <p>The suite's Besu chains stay in header validator-selection mode, so the chain keeps sealing with all of
 * its validators whatever the validator contract lists. The fixture contract is seeded with every validator and
 * rotated with its (unrestricted) {@code setValidators}. The verifier counts only in-set signers, and a set of
 * three needs two of the signers of any header (a header carries at least three of the four validators' seals),
 * so every rotation below to a three-member subset still reaches quorum.
 *
 * <p>Each scenario completes a channel, so the destination verifier anchors on the source chain's validator set
 * at that moment. Then the relays are stopped, so that no bundle can advance an anchor, and the contract is
 * rotated. After the relays restart, a message from each side is only delivered if the destination verifier
 * accepts the bundle: the hops the relay found, with a proof of the whole array at each change block. The
 * {@code bundle CONSTRUCTED} log line shows which shape it had.
 *
 * <p>Not covered: Besu's one-block lag between a change block's state and the set that seals it (the chain here
 * does not run in contract mode), and a write to the validator contract that leaves the array unchanged.
 */
class QbftContractModeRotationE2ETest {

    /** The hops and trusted-list size a bundle from the rotated chain must have been built with. */
    private record Expect(int hops, int trustedSetSize) {}

    private static final int VALIDATORS = 4;

    @E2ETest(timeoutSeconds = 1500)
    void one_rotation_is_crossed_by_one_hop(final E2EEnvironment env) {
        // {0,1,2,3} -> {0,1,2}: the set at the head differs from the anchored set, and the change block is a hop.
        runScenario(env, List.of(List.of(0, 1, 2)), null, new Expect(1, VALIDATORS), List.of());
    }

    @E2ETest(timeoutSeconds = 1800)
    void a_low_hop_cap_catches_a_far_behind_peer_up_over_several_bundles(final E2EEnvironment env) {
        // Four rotations between three-member subsets with a cap of two hops. The first bundle carries two hops
        // and is proven at the third change block; the peer's anchor moves there, and the second bundle carries
        // the fourth change as one hop on a three-member trusted set.
        runScenario(
                env,
                List.of(List.of(0, 1, 2), List.of(0, 1, 3), List.of(0, 2, 3), List.of(1, 2, 3)),
                2,
                new Expect(2, VALIDATORS),
                List.of(new Expect(1, 3)));
    }

    private static void runScenario(
            final E2EEnvironment env,
            final List<List<Integer>> rotations,
            final Integer maxHopsPerBundleA,
            final Expect expectA,
            final List<Expect> followUpExpectA) {
        final BesuNetwork besuA =
                env.besuNetworks().add(BesuNetworkSpec.singleNode().withValidators(VALIDATORS));
        final BesuNetwork besuB = env.besuNetworks().add(BesuNetworkSpec.singleNode());

        final EvmEndpoint epA = env.endpoints().add(EvmEndpointSpec.defaults().withId("ep-a"));
        final EvmEndpoint epB = env.endpoints().add(EvmEndpointSpec.defaults().withId("ep-b"));

        final Channel channel =
                env.channels().create(ChannelSpec.between(besuA, besuB).endpoints(epA, epB));

        env.besuNetworks().startAll();
        env.besuNetworks().deployAll();
        final Channels.ContractModeWiring wiring = env.channels().wireContractMode(channel);
        configureEndpoint(epA, besuA, besuB, channel, wiring.a(), maxHopsPerBundleA);
        configureEndpoint(epB, besuB, besuA, channel, wiring.b(), null);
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

        // With both relays down neither chain can pull a bundle from the other, so each verifier's anchor stays
        // on the original set while the validator contract changes.
        epA.stop();
        epB.stop();
        for (final List<Integer> members : rotations) {
            final List<String> addresses = members.stream()
                    .map(i -> besuA.validator(i).nodeKey().address())
                    .toList();
            besuA.deployer()
                    .setValidators(wiring.a().validatorContract().toHexString(), addresses, Duration.ofMinutes(2));
        }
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
        for (final Expect followUp : followUpExpectA) {
            assertBuiltBundle(epA, followUp, "A (follow-up)");
        }
        if (maxHopsPerBundleA != null) {
            assertThat(epA.logs().matching("(?s).*catch-up truncated at " + maxHopsPerBundleA + " hops.*"))
                    .as("endpoint A truncated its catch-up at the hop cap")
                    .isNotEmpty();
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
        final String regex = "(?s).*bundle CONSTRUCTED \\(contract mode\\).*hops=" + expect.hops() + " trustedSetSize="
                + expect.trustedSetSize() + ".*";
        assertThat(endpoint.logs().matching(regex))
                .as("endpoint " + side + " built a bundle with " + expect.hops() + " hop(s) on a "
                        + expect.trustedSetSize() + "-member trusted set")
                .isNotEmpty();
    }

    /** Wires {@code endpoint} to serve {@code local}'s side of {@code channel} in contract mode. */
    private static void configureEndpoint(
            final EvmEndpoint endpoint,
            final BesuNetwork local,
            final BesuNetwork peer,
            final Channel channel,
            final Channels.ContractModeSide side,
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
                new RelayYamlWriter.ContractValidators(
                        side.validatorContract().toHexString(),
                        "0x" + side.arraySlot().toString(16)),
                maxHopsPerBundle));
        endpoint.addService(new RelayYamlWriter.Service(
                local.contracts().clprService(),
                local.id(),
                endpoint.signingKeySlot(),
                spec.discoverChannels(),
                List.of(channel.idHex())));
        endpoint.addPeerProofType(peer.caip2(), "QBFTContractMode");
    }
}
