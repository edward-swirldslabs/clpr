// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.server;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.hedera.pbj.runtime.grpc.GrpcException;
import com.hedera.pbj.runtime.grpc.Pipeline;
import com.hedera.pbj.runtime.grpc.ServiceInterface;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.net.InetSocketAddress;
import java.net.SocketAddress;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.Flow;
import org.hiero.clpr.BundleRequest;
import org.hiero.clpr.BundleResponse;
import org.hiero.clpr.ClprSyncPayload;
import org.hiero.clpr.relay.core.SyncPeer;
import org.hiero.clpr.relay.core.SyncPeer.InboundSyncPeer;
import org.hiero.clpr.relay.core.metrics.SimpleMetrics;
import org.hiero.clpr.relay.core.testfixtures.MockClprChannelOps;
import org.junit.jupiter.api.Test;

/**
 * Unit tests for {@link ClprSyncService} — the {@code ServiceInterface} hosting the single
 * two-phase {@code sync} bidirectional-streaming RPC.
 */
class ClprSyncServiceTest {

    /** A handler whose channel lookup is never exercised by these method-routing tests. */
    private static ClprSyncHandler handler() {
        return new ClprSyncHandler(channelId -> Optional.empty(), new SimpleMetrics(), "test");
    }

    private static ClprSyncService service() {
        return new ClprSyncService(handler());
    }

    @Test
    void advertisesSync() {
        assertThat(service().methods())
                .extracting(ServiceInterface.Method::name)
                .containsExactly("sync");
    }

    @Test
    void rejectsNonSyncMethods() {
        final var service = service();

        // The guard rejects the method before touching request options/responses, so null args are safe.
        assertThatThrownBy(() -> service.open(() -> "discoverEndpoints", null, null))
                .isInstanceOf(GrpcException.class);
        assertThatThrownBy(() -> service.open(() -> "getLedgerConfiguration", null, null))
                .isInstanceOf(GrpcException.class);
    }

    /** Request options reporting a fixed transport-level remote address (or none). */
    private static ServiceInterface.RequestOptions options(final SocketAddress remote) {
        return new ServiceInterface.RequestOptions() {
            @Override
            public Optional<String> authority() {
                return Optional.empty();
            }

            @Override
            public String contentType() {
                return APPLICATION_GRPC_PROTO;
            }

            @Override
            public SocketAddress remoteAddress() {
                return remote;
            }
        };
    }

    /** Opens a {@code sync} stream, drives both phases, and returns the peers the channel's queue saw. */
    private static List<SyncPeer> peersOfferedFor(final SocketAddress remote) {
        final var channelId = Bytes.wrap(new byte[] {1, 2, 3});
        final var offered = new ArrayList<SyncPeer>();
        final var ops =
                new MockClprChannelOps().channelId(channelId).inboundBundleQueue((bytes, peer) -> offered.add(peer));
        final var service =
                new ClprSyncService(new ClprSyncHandler(id -> Optional.of(ops), new SimpleMetrics(), "test"));
        final Pipeline<Bytes> responses = new Pipeline<>() {
            @Override
            public void onSubscribe(final Flow.Subscription subscription) {}

            @Override
            public void onNext(final Bytes item) {}

            @Override
            public void onError(final Throwable throwable) {}

            @Override
            public void onComplete() {}
        };

        final var inbound = service.open(() -> "sync", options(remote), responses);
        inbound.onNext(ClprSyncPayload.PROTOBUF.toBytes(ClprSyncPayload.newBuilder()
                .channelId(channelId)
                .bundleRequest(BundleRequest.DEFAULT)
                .build()));
        inbound.onNext(ClprSyncPayload.PROTOBUF.toBytes(ClprSyncPayload.newBuilder()
                .channelId(channelId)
                .bundleResponse(BundleResponse.newBuilder()
                        .bundlePayload(Bytes.wrap(new byte[] {0x42}))
                        .build())
                .build()));
        return offered;
    }

    @Test
    void sync_attributesThePhase2BundleToThePeerTheTransportReports() {
        final var remote = new InetSocketAddress("192.0.2.7", 40123);

        assertThat(peersOfferedFor(remote)).containsExactly(new InboundSyncPeer(remote));
    }

    @Test
    void sync_withoutARemoteAddress_usesTheSharedUnknownPeer() {
        assertThat(peersOfferedFor(null)).containsExactly(InboundSyncPeer.of(null));
    }
}
