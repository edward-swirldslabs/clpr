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
import org.hiero.clpr.relay.e2e.endpoint.EvmEndpoint;
import org.hiero.clpr.relay.e2e.endpoint.EvmEndpointSpec;
import org.hiero.clpr.relay.e2e.endpoint.RelayYamlWriter;
import org.hiero.clpr.relay.e2e.load.InjectionRun;
import org.hiero.clpr.relay.e2e.load.MessageShape;

/**
 * A channel between two independent Besu QBFT chains, completed against the real
 * {@code QbftHeaderModeVerifier}: the hop-based format of Besu's "header" validator-selection mode,
 * driven via {@code Channels#wireHeaderMode} and the {@code QBFT} proof type.
 *
 * <p>Covers, in both directions against the real verifier: {@code verifyConfig} (via
 * {@code QbftConfigProofBuilder}) and {@code verifyBundle} in the steady state, exercising
 * {@code QbftBundleConstructor} in {@code clpr-relay-evm}. It does <b>not</b> cover a
 * validator-set rotation (a "hop"): both chains keep their single validator throughout, so every
 * bundle carries an empty hop list and the {@code 0xc0} trusted-set shortcut. It also never calls
 * {@code getLedgerConfiguration}, so {@code QbftLedgerConfigurationProvider} is not
 * exercised here.
 *
 * <p>Bypasses {@link E2EEnvironment#startAll()} (which wires every declared channel through the
 * standard path) and replicates its sequence manually, as {@code ContractModeChannelE2ETest} does,
 * with a {@code qbft} block in the endpoints' {@code relay.yaml}.
 */
class QbftChannelE2ETest {

    private static final int MESSAGES_PER_SIDE = 2;

    @E2ETest(timeoutSeconds = 900)
    void channel_delivers_messages_in_both_directions_with_the_real_header_mode_verifier(final E2EEnvironment env) {
        final BesuNetwork besuA = env.besuNetworks().add(BesuNetworkSpec.singleNode());
        final BesuNetwork besuB = env.besuNetworks().add(BesuNetworkSpec.singleNode());

        final EvmEndpoint epA = env.endpoints().add(EvmEndpointSpec.defaults().withId("ep-a"));
        final EvmEndpoint epB = env.endpoints().add(EvmEndpointSpec.defaults().withId("ep-b"));

        final Channel channel =
                env.channels().create(ChannelSpec.between(besuA, besuB).endpoints(epA, epB));

        env.besuNetworks().startAll();
        env.besuNetworks().deployAll();
        env.channels().wireHeaderMode(channel);
        configureEndpoint(epA, besuA, besuB, channel);
        configureEndpoint(epB, besuB, besuA, channel);
        env.endpoints().startAll();

        assertThat(channel.idHex()).hasSize(66).startsWith("0x");
        assertThat(channel.a().status()).isEqualTo(ClprChannelStatus.ACTIVE);
        assertThat(channel.b().status()).isEqualTo(ClprChannelStatus.ACTIVE);
        assertThat(channel.a().queueDepth()).isZero();
        assertThat(channel.b().queueDepth()).isZero();

        for (final EvmEndpoint endpoint : new EvmEndpoint[] {epA, epB}) {
            env.await().channelLive(endpoint, channel.metricLabel(), Duration.ofMinutes(3));
        }

        // channelLive only asserts a sync cycle happened. Sending in both directions and requiring delivery
        // is what exercises QbftBundleConstructor's output against the real on-chain verifier,
        // including the five-slot channel proof a bundle ending at the latest message now carries.
        final InjectionRun runFromA = env.messages().enqueue(channel.a(), MESSAGES_PER_SIDE, MessageShape.small());
        final InjectionRun runFromB = env.messages().enqueue(channel.b(), MESSAGES_PER_SIDE, MessageShape.small());

        runFromA.awaitAllConfirmed(Duration.ofMinutes(3));
        runFromB.awaitAllConfirmed(Duration.ofMinutes(3));
        assertThat(runFromA.reverted()).as("no side A send reverted").isZero();
        assertThat(runFromB.reverted()).as("no side B send reverted").isZero();

        env.await().peerReceivedAll(channel.a(), runFromA.messageIds(), Duration.ofMinutes(5));
        env.await().peerReceivedAll(channel.b(), runFromB.messageIds(), Duration.ofMinutes(5));
        env.await().queueDrained(channel.a(), Duration.ofMinutes(5));
        env.await().queueDrained(channel.b(), Duration.ofMinutes(5));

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

        assertThat(epA.logs().errorLines()).as("relay A logged no errors").isEmpty();
        assertThat(epB.logs().errorLines()).as("relay B logged no errors").isEmpty();
    }

    /**
     * Wires {@code endpoint} to serve {@code local}'s side of {@code channel} with a {@code qbft}
     * block, the one piece {@link EvmEndpoint#serve} cannot express.
     */
    private static void configureEndpoint(
            final EvmEndpoint endpoint, final BesuNetwork local, final BesuNetwork peer, final Channel channel) {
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
                null));
        endpoint.addService(new RelayYamlWriter.Service(
                local.contracts().clprService(),
                local.id(),
                endpoint.signingKeySlot(),
                spec.discoverChannels(),
                List.of(channel.idHex())));
        endpoint.addPeerProofType(peer.caip2(), "QBFT");
    }
}
