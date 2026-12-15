// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.client;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import io.grpc.MethodDescriptor;
import io.grpc.Server;
import io.grpc.ServerServiceDefinition;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.netty.shaded.io.grpc.netty.GrpcSslContexts;
import io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import io.grpc.netty.shaded.io.netty.handler.ssl.NotSslRecordException;
import io.grpc.stub.ServerCallStreamObserver;
import io.grpc.stub.ServerCalls;
import io.grpc.stub.StreamObserver;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.ServerSocket;
import java.nio.channels.ClosedChannelException;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import org.hiero.clpr.ClprSyncPayload;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ClprEndpointClientTest {

    private static ClprSyncPayload emptyPayload() {
        return ClprSyncPayload.newBuilder().channelId(Bytes.wrap(new byte[32])).build();
    }

    /**
     * Regression: after {@link ClprEndpointClient#close()} a still-running sync task must not be able
     * to build and cache a fresh channel — otherwise that channel outlives the drain and grpc-java's
     * orphan detector logs a {@code SEVERE} when it is garbage collected. The call must fail fast
     * without leaving anything in the cache (no network connection is attempted).
     */
    @Test
    void syncAfterClose_throwsAndLeavesNoCachedChannel() {
        final ClprEndpointClient client = new ClprEndpointClient(1_048_576);
        client.close();

        assertThatThrownBy(() -> client.sync("127.0.0.1", 1, emptyPayload(), reply -> reply))
                .isInstanceOf(IllegalStateException.class);

        assertThat(client.cachedChannels())
                .as("no channel may be cached once the client is closed")
                .isEmpty();
    }

    /** Returns a port number that is (momentarily) free, so a connect attempt is refused. */
    private static int closedPort() throws Exception {
        try (var socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        }
    }

    @Test
    void close_shutsDownAndClearsCachedChannels() throws Exception {
        final int deadPort = closedPort();
        // connection-refused surfaces as UNAVAILABLE (immediate) regardless of timeout — only
        // DEADLINE_EXCEEDED auto-evicts, so the refused channel stays cached for close() to drain.
        final var client = new ClprEndpointClient(1_048_576);
        final var payload = ClprSyncPayload.newBuilder()
                .channelId(Bytes.wrap(new byte[] {1}))
                .build();

        // The call fails, but the lazily-created channel stays cached (we only evict on
        // DEADLINE_EXCEEDED) — this is exactly the channel that would otherwise be leaked.
        assertThatThrownBy(() -> client.sync("127.0.0.1", deadPort, payload, reply -> reply))
                .isInstanceOf(StatusRuntimeException.class);

        final var cached = client.cachedChannels();
        assertThat(cached).hasSize(1);
        assertThat(cached.get(0).isShutdown()).isFalse();

        client.close();

        assertThat(client.cachedChannels()).isEmpty();
        assertThat(cached.get(0).isShutdown()).isTrue();
    }

    @Test
    void close_isIdempotentAndSafeOnEmptyClient() {
        final var client = new ClprEndpointClient(1_048_576);
        assertThatCode(client::close).doesNotThrowAnyException();
        assertThatCode(client::close).doesNotThrowAnyException();
    }

    @Test
    void rejectsNonPositiveMaxMessageSize() {
        assertThatThrownBy(() -> new ClprEndpointClient(0)).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void samePeer_reusesOneChannel() throws Exception {
        final int deadPort = closedPort();
        final var client = new ClprEndpointClient(1_048_576);

        // connection-refused is UNAVAILABLE (immediate), so the channel stays cached after each failed call.
        assertThatThrownBy(() -> client.sync("127.0.0.1", deadPort, emptyPayload(), reply -> reply))
                .isInstanceOf(StatusRuntimeException.class);
        assertThatThrownBy(() -> client.sync("127.0.0.1", deadPort, emptyPayload(), reply -> reply))
                .isInstanceOf(StatusRuntimeException.class);

        assertThat(client.cachedChannels())
                .as("repeated dials to one host:port reuse a single channel")
                .hasSize(1);

        client.close();
    }

    /**
     * Regression: when the phase-2 {@code followUpFactory} throws (e.g. the local {@code createBundle}
     * hits an EVM-RPC failure) <em>after</em> the peer's phase-1 reply has already arrived, {@code sync}
     * must cancel the half-open call in its {@code finally}. Otherwise the client stream and the peer's
     * {@code ClprSyncSession} stay pinned until the ~10s {@code CallOptions} deadline fires — a stream
     * leaked per failing cycle under a sustained outage. We stand up a minimal gRPC server that answers
     * phase 1 once and never completes, drive a phase-2 factory that throws, and assert the server
     * observes the cancellation promptly rather than at the deadline.
     */
    @Test
    void followUpFactoryThrows_cancelsHalfOpenCallPromptly() throws Exception {
        final CountDownLatch serverSawCancel = new CountDownLatch(1);
        final Server server = startReplyOnceThenAwaitServer(serverSawCancel);
        try (var client = new ClprEndpointClient(1 << 20)) {
            final int port = server.getPort();

            assertThatThrownBy(() -> client.sync("127.0.0.1", port, emptyPayload(), reply -> {
                        throw new RuntimeException("phase-2 build failed");
                    }))
                    .isInstanceOf(RuntimeException.class)
                    .hasMessageContaining("phase-2 build failed");

            // With the cancel-on-abnormal-exit fix this fires in milliseconds; without it the server
            // would only see cancellation once the client's ~10s CallOptions deadline elapsed.
            assertThat(serverSawCancel.await(5, TimeUnit.SECONDS))
                    .as("the peer must observe the aborted call cancelled promptly, not at the deadline")
                    .isTrue();
        } finally {
            server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
        }
    }

    /** Raw byte marshaller mirroring the one {@link ClprEndpointClient} uses for the {@code sync} RPC. */
    private static final MethodDescriptor.Marshaller<byte[]> BYTE_MARSHALLER = new MethodDescriptor.Marshaller<>() {
        @Override
        public InputStream stream(final byte[] value) {
            return new ByteArrayInputStream(value);
        }

        @Override
        public byte[] parse(final InputStream stream) {
            try {
                return stream.readAllBytes();
            } catch (final Exception e) {
                throw new RuntimeException(e);
            }
        }
    };

    /** The same {@code proto.ClprEndpointService/sync} bidi descriptor the client dials. */
    private static final MethodDescriptor<byte[], byte[]> SYNC_METHOD = MethodDescriptor.<byte[], byte[]>newBuilder()
            .setType(MethodDescriptor.MethodType.BIDI_STREAMING)
            .setFullMethodName(MethodDescriptor.generateFullMethodName("proto.ClprEndpointService", "sync"))
            .setRequestMarshaller(BYTE_MARSHALLER)
            .setResponseMarshaller(BYTE_MARSHALLER)
            .build();

    /**
     * Starts a Netty gRPC server on an ephemeral port whose {@code sync} handler answers the first
     * inbound message with one reply and then deliberately leaves the stream open (mirroring a responder
     * waiting in {@code AWAITING_FOLLOW_UP}). {@code sawCancel} counts down when the call is cancelled.
     */
    private static Server startReplyOnceThenAwaitServer(final CountDownLatch sawCancel) throws Exception {
        final byte[] reply = ClprSyncPayload.PROTOBUF.toBytes(emptyPayload()).toByteArray();
        final ServerServiceDefinition service = ServerServiceDefinition.builder("proto.ClprEndpointService")
                .addMethod(SYNC_METHOD, ServerCalls.asyncBidiStreamingCall(responseObserver -> {
                    final ServerCallStreamObserver<byte[]> resp = (ServerCallStreamObserver<byte[]>) responseObserver;
                    resp.setOnCancelHandler(sawCancel::countDown);
                    return new StreamObserver<>() {
                        private boolean replied = false;

                        @Override
                        public void onNext(final byte[] value) {
                            if (!replied) {
                                replied = true;
                                resp.onNext(reply); // phase-1 answer; never onCompleted — stay open
                            }
                        }

                        @Override
                        public void onError(final Throwable t) {}

                        @Override
                        public void onCompleted() {}
                    };
                }))
                .build();
        return NettyServerBuilder.forPort(0).addService(service).build().start();
    }

    @Test
    void differentPeers_keepSeparateChannels() throws Exception {
        final int portA;
        final int portB;
        try (var s1 = new ServerSocket(0);
                var s2 = new ServerSocket(0)) {
            portA = s1.getLocalPort();
            portB = s2.getLocalPort();
        }
        final var client = new ClprEndpointClient(1_048_576);

        assertThatThrownBy(() -> client.sync("127.0.0.1", portA, emptyPayload(), reply -> reply))
                .isInstanceOf(StatusRuntimeException.class);
        assertThatThrownBy(() -> client.sync("127.0.0.1", portB, emptyPayload(), reply -> reply))
                .isInstanceOf(StatusRuntimeException.class);

        assertThat(client.cachedChannels())
                .as("distinct peers keep distinct channels")
                .hasSize(2);

        client.close();
    }

    // ── TLS transport ────────────────────────────────────────────────────────────────────────────

    /** A TLS or plaintext grpc-netty server that answers a sync exchange; counts exchanges the client completed. */
    private static final class PeerServer implements AutoCloseable {
        private final Server server;
        private final AtomicInteger completedExchanges = new AtomicInteger();

        private PeerServer(final TestPki.@Nullable Material tls, final int port) throws Exception {
            final byte[] reply =
                    ClprSyncPayload.PROTOBUF.toBytes(emptyPayload()).toByteArray();
            final ServerServiceDefinition service = ServerServiceDefinition.builder("proto.ClprEndpointService")
                    .addMethod(
                            SYNC_METHOD, ServerCalls.asyncBidiStreamingCall(responseObserver -> new StreamObserver<>() {
                                private boolean replied = false;

                                @Override
                                public void onNext(final byte[] value) {
                                    if (!replied) {
                                        replied = true;
                                        responseObserver.onNext(reply);
                                    }
                                }

                                @Override
                                public void onError(final Throwable t) {}

                                @Override
                                public void onCompleted() {
                                    completedExchanges.incrementAndGet();
                                    responseObserver.onCompleted();
                                }
                            }))
                    .build();
            final NettyServerBuilder builder = NettyServerBuilder.forPort(port).addService(service);
            if (tls != null) {
                builder.sslContext(GrpcSslContexts.forServer(
                                tls.certificateFile().toFile(),
                                tls.privateKeyFile().toFile())
                        .build());
            }
            this.server = builder.build().start();
        }

        static PeerServer plaintext() throws Exception {
            return new PeerServer(null, 0);
        }

        static PeerServer tls(final TestPki.Material material) throws Exception {
            return new PeerServer(material, 0);
        }

        /** Binds {@code port}, retrying briefly while a just-stopped server's socket is released. */
        static PeerServer plaintextOn(final int port) throws Exception {
            Exception last = null;
            for (int attempt = 0; attempt < 20; attempt++) {
                try {
                    return new PeerServer(null, port);
                } catch (final Exception e) {
                    last = e;
                    Thread.sleep(100);
                }
            }
            throw last;
        }

        int port() {
            return server.getPort();
        }

        int completedExchanges() {
            return completedExchanges.get();
        }

        @Override
        public void close() throws InterruptedException {
            server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
        }
    }

    /** A trust manager that trusts no CA, standing in for a default store that does not know the peer. */
    private static final X509TrustManager TRUSTS_NO_CA = new X509TrustManager() {
        @Override
        public void checkClientTrusted(final X509Certificate[] chain, final String authType)
                throws CertificateException {
            throw new CertificateException("no trusted CA");
        }

        @Override
        public void checkServerTrusted(final X509Certificate[] chain, final String authType)
                throws CertificateException {
            throw new CertificateException("no trusted CA");
        }

        @Override
        public X509Certificate[] getAcceptedIssuers() {
            return new X509Certificate[0];
        }
    };

    /** A trust manager whose only trust anchor is {@code anchor}, standing in for a CA that issued the peer. */
    private static X509TrustManager trustAnchor(final X509Certificate anchor) throws Exception {
        final KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
        store.load(null, null);
        store.setCertificateEntry("anchor", anchor);
        final TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        factory.init(store);
        return (X509TrustManager) factory.getTrustManagers()[0];
    }

    /** A certificate whose only SAN is a DNS name, so it can never match the IP the client dials. */
    private static TestPki.Material dnsOnlyCertificate(final Path dir) throws Exception {
        return TestPki.generate(dir, "SAN=dns:peer.example.test");
    }

    private static ClprEndpointClient client(
            final ClientTlsMode mode, final Set<String> pins, final X509TrustManager caTrust) {
        return new ClprEndpointClient(1 << 20, mode, pins, caTrust);
    }

    private static String hostAndPort(final int port) {
        return "127.0.0.1:" + port;
    }

    private static Status.Code codeOf(final Throwable t) {
        return ((StatusRuntimeException) t).getStatus().getCode();
    }

    @Test
    void constructor_rejectsPinsWhenPlaintext() {
        assertThatThrownBy(
                        () -> new ClprEndpointClient(1 << 20, ClientTlsMode.PLAINTEXT, Set.of("0x" + "ab".repeat(48))))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("plaintext");
    }

    @Test
    void constructor_rejectsMalformedPin() {
        assertThatThrownBy(() -> client(ClientTlsMode.TLS, Set.of("not-a-hash"), TRUSTS_NO_CA))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("SHA-384");
    }

    @Test
    void tls_pinnedSelfSignedPeer_isReachedEvenThoughItsCertDoesNotNameTheDialedIp(@TempDir final Path dir)
            throws Exception {
        final var pki = dnsOnlyCertificate(dir);
        try (var server = PeerServer.tls(pki);
                var client = client(
                        ClientTlsMode.TLS, Set.of(CertificateHashes.pemSha384(pki.certificate())), TRUSTS_NO_CA)) {

            assertThat(client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply))
                    .isNotNull();
            assertThat(server.completedExchanges()).isEqualTo(1);
        }
    }

    @Test
    void tls_caTrustedPeer_isReachedByChainAloneWithoutAHostnameMatch(@TempDir final Path dir) throws Exception {
        final var pki = dnsOnlyCertificate(dir);
        try (var server = PeerServer.tls(pki);
                var client = client(ClientTlsMode.TLS, Set.of(), trustAnchor(pki.certificate()))) {

            assertThat(client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply))
                    .isNotNull();
        }
    }

    @Test
    void tls_peerThatIsNeitherPinnedNorCaTrusted_isRejectedAndNamesItsHash(@TempDir final Path dir) throws Exception {
        final var pki = dnsOnlyCertificate(dir);
        final String hash = CertificateHashes.pemSha384(pki.certificate());
        // Pin a different certificate: the peer's own hash is not on the list.
        try (var server = PeerServer.tls(pki);
                var client = client(ClientTlsMode.TLS, Set.of("ab".repeat(48)), TRUSTS_NO_CA)) {

            assertThatThrownBy(() -> client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply))
                    .isInstanceOfSatisfying(StatusRuntimeException.class, e -> {
                        assertThat(e.getStatus().getCode()).isEqualTo(Status.Code.UNAVAILABLE);
                        assertThat(ClprEndpointClient.isNotTlsPeer(e)).isFalse();
                        assertThat(causeMessages(e)).contains(hash);
                    });
            assertThat(server.completedExchanges()).isZero();
        }
    }

    @Test
    void tls_plaintextPeer_isUnreachableAndNeverFallsBack() throws Exception {
        try (var server = PeerServer.plaintext();
                var client = client(ClientTlsMode.TLS, Set.of(), TRUSTS_NO_CA)) {

            assertThatThrownBy(() -> client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply))
                    .isInstanceOf(StatusRuntimeException.class);
            assertThat(server.completedExchanges()).isZero();
            assertThat(client.cachedTransport(hostAndPort(server.port()))).isEqualTo(ClprEndpointClient.Transport.TLS);
        }
    }

    @Test
    void plaintext_cannotReachATlsPeer(@TempDir final Path dir) throws Exception {
        final var pki = TestPki.generate(dir);
        try (var server = PeerServer.tls(pki);
                var client = new ClprEndpointClient(1 << 20)) {

            assertThatThrownBy(() -> client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply))
                    .isInstanceOf(StatusRuntimeException.class);
            assertThat(server.completedExchanges()).isZero();
        }
    }

    @Test
    void auto_tlsPeer_isReachedOverTlsAndLearned(@TempDir final Path dir) throws Exception {
        final var pki = dnsOnlyCertificate(dir);
        try (var server = PeerServer.tls(pki);
                var client = client(
                        ClientTlsMode.AUTO, Set.of(CertificateHashes.pemSha384(pki.certificate())), TRUSTS_NO_CA)) {

            client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply);

            assertThat(client.learnedTransport(hostAndPort(server.port()))).isEqualTo(ClprEndpointClient.Transport.TLS);
            assertThat(client.cachedTransport(hostAndPort(server.port()))).isEqualTo(ClprEndpointClient.Transport.TLS);
        }
    }

    @Test
    void auto_plaintextPeer_isReachedByFallbackAndLearned() throws Exception {
        try (var server = PeerServer.plaintext();
                var client = client(ClientTlsMode.AUTO, Set.of(), TRUSTS_NO_CA)) {

            client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply);
            client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply);

            assertThat(server.completedExchanges()).isEqualTo(2);
            assertThat(client.learnedTransport(hostAndPort(server.port())))
                    .isEqualTo(ClprEndpointClient.Transport.PLAINTEXT);
            assertThat(client.cachedChannels())
                    .as("the failed TLS channel was replaced, not kept alongside")
                    .hasSize(1);
        }
    }

    @Test
    void auto_tlsPeerWithAnUntrustedCertificate_doesNotFallBackToPlaintext(@TempDir final Path dir) throws Exception {
        final var pki = TestPki.generate(dir);
        try (var server = PeerServer.tls(pki);
                var client = client(ClientTlsMode.AUTO, Set.of(), TRUSTS_NO_CA)) {

            assertThatThrownBy(() -> client.sync("127.0.0.1", server.port(), emptyPayload(), reply -> reply))
                    .isInstanceOf(StatusRuntimeException.class);

            assertThat(client.learnedTransport(hostAndPort(server.port()))).isNull();
            assertThat(client.cachedTransport(hostAndPort(server.port())))
                    .as("no plaintext channel was ever opened")
                    .isEqualTo(ClprEndpointClient.Transport.TLS);
        }
    }

    @Test
    void auto_unreachablePeer_doesNotFallBackToPlaintext() throws Exception {
        final int deadPort = closedPort();
        try (var client = client(ClientTlsMode.AUTO, Set.of(), TRUSTS_NO_CA)) {

            assertThatThrownBy(() -> client.sync("127.0.0.1", deadPort, emptyPayload(), reply -> reply))
                    .satisfies(t -> assertThat(codeOf(t)).isEqualTo(Status.Code.UNAVAILABLE));

            assertThat(client.learnedTransport(hostAndPort(deadPort))).isNull();
            assertThat(client.cachedTransport(hostAndPort(deadPort))).isEqualTo(ClprEndpointClient.Transport.TLS);
        }
    }

    @Test
    void auto_peerThatAnsweredOverTls_isNeverDowngradedToPlaintext(@TempDir final Path dir) throws Exception {
        final var pki = TestPki.generate(dir);
        final int port;
        try (var client =
                client(ClientTlsMode.AUTO, Set.of(CertificateHashes.pemSha384(pki.certificate())), TRUSTS_NO_CA)) {
            try (var tlsServer = PeerServer.tls(pki)) {
                port = tlsServer.port();
                client.sync("127.0.0.1", port, emptyPayload(), reply -> reply);
            }
            assertThat(client.learnedTransport(hostAndPort(port))).isEqualTo(ClprEndpointClient.Transport.TLS);

            // The same address now serves plaintext, as it would if the peer (or someone in the path) dropped TLS.
            try (var plaintextServer = PeerServer.plaintextOn(port)) {
                assertThatThrownBy(() -> client.sync("127.0.0.1", port, emptyPayload(), reply -> reply))
                        .isInstanceOfSatisfying(
                                StatusRuntimeException.class, e -> assertThat(ClprEndpointClient.isNotTlsPeer(e))
                                        .as(
                                                "the failure itself looks like a plaintext peer, so only stickiness blocks the fallback")
                                        .isTrue());
                assertThat(plaintextServer.completedExchanges()).isZero();
            }
            assertThat(client.learnedTransport(hostAndPort(port))).isEqualTo(ClprEndpointClient.Transport.TLS);
        }
    }

    // ── isNotTlsPeer ─────────────────────────────────────────────────────────────────────────────

    private static StatusRuntimeException unavailable(final String description, final Throwable cause) {
        return Status.UNAVAILABLE.withDescription(description).withCause(cause).asRuntimeException();
    }

    private static String causeMessages(final Throwable t) {
        final StringBuilder all = new StringBuilder();
        int depth = 0;
        for (Throwable c = t; c != null && depth++ < 16; c = c.getCause()) {
            all.append(c.getMessage()).append('\n');
        }
        return all.toString();
    }

    @Test
    void describe_reportsARejectedCertificateByItsOwnMessageSoTheHashToPinIsLogged() {
        final var rejected =
                new CertificateException("peer certificate (SHA-384 abc123) is neither pinned nor trusted");
        rejected.initCause(new CertificateException("PKIX path building failed"));
        final var handshake = new SSLHandshakeException("General OpenSslEngine problem");
        handshake.initCause(rejected);

        assertThat(ClprEndpointClient.describe(unavailable("io exception", handshake)))
                .contains("UNAVAILABLE")
                .contains("SHA-384 abc123");
    }

    @Test
    void describe_fallsBackToTheDeepestCauseAndToTheStatusAlone() {
        assertThat(ClprEndpointClient.describe(unavailable("io exception", new ConnectException("refused"))))
                .isEqualTo("UNAVAILABLE (io exception): refused");
        assertThat(ClprEndpointClient.describe(Status.UNAVAILABLE.asRuntimeException()))
                .isEqualTo("UNAVAILABLE");
    }

    @Test
    void isNotTlsPeer_trueWhenThePeerAnsweredWithNonTlsBytes() {
        assertThat(ClprEndpointClient.isNotTlsPeer(
                        unavailable("io exception", new NotSslRecordException("not an SSL/TLS record: 0000"))))
                .isTrue();
    }

    @Test
    void isNotTlsPeer_trueWhenThePeerClosedDuringTheHandshake() {
        assertThat(ClprEndpointClient.isNotTlsPeer(unavailable(
                        "Connection closed while performing TLS negotiation", new ClosedChannelException())))
                .isTrue();
    }

    @Test
    void isNotTlsPeer_falseForAClosedChannelOutsideTheHandshake() {
        assertThat(ClprEndpointClient.isNotTlsPeer(
                        unavailable("Network closed for unknown reason", new ClosedChannelException())))
                .isFalse();
    }

    @Test
    void isNotTlsPeer_falseWhenTheCertificateWasRejected() {
        final var handshake = new SSLHandshakeException("General OpenSslEngine problem");
        handshake.initCause(new CertificateException("peer certificate is neither pinned nor issued by a trusted CA"));
        assertThat(ClprEndpointClient.isNotTlsPeer(unavailable("io exception", handshake)))
                .isFalse();
    }

    @Test
    void isNotTlsPeer_falseWhenTheConnectionWasRefused() {
        assertThat(ClprEndpointClient.isNotTlsPeer(unavailable("io exception", new ConnectException("refused"))))
                .isFalse();
    }

    @Test
    void isNotTlsPeer_falseForAnythingButUnavailable() {
        final var timedOut = Status.DEADLINE_EXCEEDED
                .withCause(new NotSslRecordException("x"))
                .asRuntimeException();
        assertThat(ClprEndpointClient.isNotTlsPeer(timedOut)).isFalse();
    }
}
