// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.client;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import com.swirlds.logging.api.Logger;
import com.swirlds.logging.api.Loggers;
import io.grpc.CallOptions;
import io.grpc.ManagedChannel;
import io.grpc.MethodDescriptor;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.netty.shaded.io.grpc.netty.GrpcSslContexts;
import io.grpc.netty.shaded.io.grpc.netty.NettyChannelBuilder;
import io.grpc.netty.shaded.io.netty.handler.ssl.NotSslRecordException;
import io.grpc.netty.shaded.io.netty.handler.ssl.SslContext;
import io.grpc.stub.ClientCallStreamObserver;
import io.grpc.stub.ClientCalls;
import io.grpc.stub.StreamObserver;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.ConnectException;
import java.nio.channels.ClosedChannelException;
import java.security.cert.CertificateException;
import java.time.Duration;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.stream.Collectors;
import javax.net.ssl.SSLException;
import javax.net.ssl.X509TrustManager;
import org.hiero.clpr.ClprSyncPayload;
import org.jspecify.annotations.Nullable;

/**
 * gRPC client for the {@code sync} RPC against peer CLPR endpoints.
 *
 * <p>Uses {@code grpc-netty-shaded}'s {@code NettyChannelBuilder} for outbound
 * HTTP/2 transport and standard grpc-java {@link ClientCalls} for the bidirectional-streaming
 * {@code sync} RPC against remote peers.
 *
 * <p>We do <b>not</b> use Helidon's {@code GrpcClient} or PBJ's
 * {@code pbj-grpc-client-helidon} here: both omit the {@code TE: trailers}
 * HTTP/2 request header that grpc-java's Netty server enforces, so a Hiero
 * consensus node (which uses grpc-java/Netty) returns {@code NOT_FOUND} for
 * every gRPC call from a Helidon-backed client. Once the upstream PBJ bug
 * (see {@code clpr-e2e/docs/PBJ-BUG-TE-trailers.md}) is fixed, we can move
 * back to a single transport.
 *
 * <p>Transport is plaintext unless a {@link ClientTlsMode} says otherwise. Over TLS the peer's
 * certificate is accepted if its hash is pinned or it chains to a trusted CA
 * (see {@link PeerCertificateTrustManager}); there is no hostname check, since peers are dialed by IP.
 */
public class ClprEndpointClient implements AutoCloseable {

    private static final Logger LOGGER = Loggers.getLogger(ClprEndpointClient.class);

    /** The gRPC service name. */
    private static final String SERVICE_NAME = "proto.ClprEndpointService";

    /**
     * Default read timeout for gRPC calls. Sent as the {@code grpc-timeout} HTTP/2 header.
     * Computed as 5* RECEIPT_POLL_ATTEMPTS * RECEIPT_POLL_SLEEP_MS to provide comfortable headroom.
     */
    private static final Duration DEFAULT_READ_TIMEOUT = Duration.ofMillis(20 * 100 * 5);

    /**
     * How long a peer learned to be plaintext stays plaintext before {@link ClientTlsMode#AUTO} tries TLS
     * on it again, so a peer that later enables TLS is picked up without restarting the relay.
     */
    private static final Duration PLAINTEXT_REPROBE_INTERVAL = Duration.ofMinutes(10);

    /**
     * grpc-netty's description when the connection closes during the TLS handshake — what a plaintext server
     * that simply drops the unintelligible ClientHello looks like.
     */
    private static final String CLOSED_DURING_HANDSHAKE = "while performing TLS negotiation";

    /** The wire transport of one peer connection. */
    enum Transport {
        PLAINTEXT,
        TLS
    }

    /** A cached channel and the transport it was built for. */
    private record PeerChannel(Transport transport, ManagedChannel channel) {}

    /** What {@link ClientTlsMode#AUTO} has learned about a peer, and when. */
    private record LearnedTransport(Transport transport, long learnedAtNanos) {
        boolean isStale() {
            return transport == Transport.PLAINTEXT
                    && System.nanoTime() - learnedAtNanos > PLAINTEXT_REPROBE_INTERVAL.toNanos();
        }
    }

    /** Maximum inbound gRPC message size in bytes; applied to every cached channel. */
    private final int maxInboundMessageSize;

    /** How peers are dialed. */
    private final ClientTlsMode tlsMode;

    /** TLS client context shared by every TLS channel; {@code null} in {@link ClientTlsMode#PLAINTEXT}. */
    private final @Nullable SslContext sslContext;

    /**
     * Construct a plaintext client. The read timeout is always {@link #DEFAULT_READ_TIMEOUT}.
     *
     * @param maxInboundMessageSize maximum inbound gRPC message size in bytes; must be positive
     */
    public ClprEndpointClient(final int maxInboundMessageSize) {
        this(maxInboundMessageSize, ClientTlsMode.PLAINTEXT, Set.of());
    }

    /**
     * Construct a client with the given transport policy. Pinned hashes and the JDK default trust store
     * decide which peer certificates are accepted over TLS.
     *
     * @param maxInboundMessageSize  maximum inbound gRPC message size in bytes; must be positive
     * @param tlsMode                how to dial peers
     * @param pinnedCertificateHashes SHA-384 PEM hashes ({@link CertificateHashes}) of peer certificates to
     *                               accept regardless of chain; must be empty in {@link ClientTlsMode#PLAINTEXT}
     * @throws IllegalArgumentException if a hash is malformed, or hashes are given in plaintext mode
     * @throws IllegalStateException    if the TLS context cannot be built
     */
    public ClprEndpointClient(
            final int maxInboundMessageSize, final ClientTlsMode tlsMode, final Set<String> pinnedCertificateHashes) {
        this(
                maxInboundMessageSize,
                tlsMode,
                pinnedCertificateHashes,
                tlsMode == ClientTlsMode.PLAINTEXT ? null : PeerCertificateTrustManager.defaultCaTrust());
    }

    /**
     * As {@link #ClprEndpointClient(int, ClientTlsMode, Set)}, with the CA trust supplied by the caller
     * so tests can stand in for the JDK default store.
     */
    ClprEndpointClient(
            final int maxInboundMessageSize,
            final ClientTlsMode tlsMode,
            final Set<String> pinnedCertificateHashes,
            @Nullable final X509TrustManager caTrust) {
        if (maxInboundMessageSize <= 0) {
            throw new IllegalArgumentException("maxInboundMessageSize must be positive, got " + maxInboundMessageSize);
        }
        final Set<String> pins = pinnedCertificateHashes.stream()
                .map(CertificateHashes::normalize)
                .collect(Collectors.toUnmodifiableSet());
        if (tlsMode == ClientTlsMode.PLAINTEXT && !pins.isEmpty()) {
            throw new IllegalArgumentException(
                    "pinned certificate hashes have no effect when the client TLS mode is plaintext");
        }
        this.maxInboundMessageSize = maxInboundMessageSize;
        this.tlsMode = tlsMode;
        if (tlsMode == ClientTlsMode.PLAINTEXT) {
            this.sslContext = null;
        } else {
            try {
                this.sslContext = GrpcSslContexts.forClient()
                        .trustManager(new PeerCertificateTrustManager(pins, Objects.requireNonNull(caTrust, "caTrust")))
                        .build();
            } catch (final SSLException e) {
                throw new IllegalStateException("Failed to initialise the client TLS context: " + e.getMessage(), e);
            }
        }
    }

    /** A simple byte-array marshaller for protobuf-encoded messages. */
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
                throw new RuntimeException("Failed to read gRPC response", e);
            }
        }
    };

    /**
     * HTTP/2 keepalive ping interval. Keeps the connection alive through idle periods and
     * allows the OS to detect a dead peer before the next RPC deadline fires.
     */
    private static final Duration KEEPALIVE_TIME = Duration.ofSeconds(20);

    /**
     * How long to wait for a keepalive ping ACK before treating the connection as dead.
     * A short timeout ensures that a broken connection is detected quickly.
     */
    private static final Duration KEEPALIVE_TIMEOUT = Duration.ofSeconds(5);

    /**
     * Per-peer channel cache keyed by {@code "host:port"}.
     *
     * <p>Each {@link ManagedChannel} owns a Netty event-loop group and an HTTP/2 connection.
     * Creating one per RPC is expensive; caching gives us a single long-lived connection per
     * peer that is reused across calls.
     *
     * <p>On {@code DEADLINE_EXCEEDED} the stale channel is evicted so the next call opens a
     * fresh connection rather than inheriting a potentially broken one. A peer has one channel at a
     * time: asking for the other transport replaces (and shuts down) the cached one.
     */
    private final ConcurrentHashMap<String, PeerChannel> channelCache = new ConcurrentHashMap<>();

    /**
     * What {@link ClientTlsMode#AUTO} has learned per {@code "host:port"}: {@code TLS} once the peer has
     * answered a sync over TLS (kept for the life of the client, so the peer is never downgraded), or
     * {@code PLAINTEXT} once it has answered in plaintext (re-probed after {@link #PLAINTEXT_REPROBE_INTERVAL}).
     */
    private final ConcurrentHashMap<String, LearnedTransport> learnedTransports = new ConcurrentHashMap<>();

    /**
     * Set once {@link #close()} begins. Published volatile so a concurrent {@link #channelFor} can
     * observe it and avoid leaving a freshly-built channel behind after the cache has been drained.
     * Without this, a sync task still running after {@code close()} (the orchestrator only signals
     * its tasks, it does not join them) can {@code computeIfAbsent} a new {@link ManagedChannel} that
     * nobody ever shuts down — grpc-java's orphan detector then logs a {@code SEVERE} when it is GC'd.
     */
    private volatile boolean closed = false;

    /** The grpc-java method descriptor for the two-phase sync bidirectional-streaming RPC. */
    private static final MethodDescriptor<byte[], byte[]> SYNC_METHOD_DESCRIPTOR =
            MethodDescriptor.<byte[], byte[]>newBuilder()
                    .setType(MethodDescriptor.MethodType.BIDI_STREAMING)
                    .setFullMethodName(MethodDescriptor.generateFullMethodName(SERVICE_NAME, "sync"))
                    .setRequestMarshaller(BYTE_MARSHALLER)
                    .setResponseMarshaller(BYTE_MARSHALLER)
                    .build();

    /**
     * Runs a two-phase {@code sync} exchange with a peer endpoint over a single bidirectional
     * stream, driven synchronously:
     *
     * <ol>
     *   <li>open the stream and send {@code request} (phase 1),</li>
     *   <li>block until the peer's single response arrives,</li>
     *   <li>derive the follow-up from that response via {@code followUpFactory}, send it (phase 2),
     *       then half-close,</li>
     *   <li>wait for the server to complete the stream.</li>
     * </ol>
     *
     * <p>The peer emits exactly one response (to the phase-1 request); the phase-2 follow-up is not
     * answered. The call is bounded by the read timeout at each blocking step.
     *
     * <p>The transport follows the client's {@link ClientTlsMode}; in {@link ClientTlsMode#AUTO} the first
     * exchange with a peer discovers whether it speaks TLS (see {@link #syncAuto}).
     *
     * @param host            the peer's hostname or IP address
     * @param port            the peer's gRPC port
     * @param request         the phase-1 payload to send
     * @param followUpFactory maps the peer's response to the phase-2 follow-up payload
     * @return the peer's phase-1 response payload
     * @throws Exception if the call fails or does not complete within the read timeout
     */
    public ClprSyncPayload sync(
            final String host,
            final int port,
            final ClprSyncPayload request,
            final Function<ClprSyncPayload, ClprSyncPayload> followUpFactory)
            throws Exception {
        return switch (tlsMode) {
            case PLAINTEXT -> exchange(host, port, Transport.PLAINTEXT, request, followUpFactory);
            case TLS -> exchange(host, port, Transport.TLS, request, followUpFactory);
            case AUTO -> syncAuto(host, port, request, followUpFactory);
        };
    }

    /**
     * {@link ClientTlsMode#AUTO}: picks the transport per peer, learning it from the first exchange.
     *
     * <ul>
     *   <li>A peer that has answered over TLS stays on TLS — never downgraded — even if it later stops
     *       speaking it; that failure surfaces instead of silently moving the peer to plaintext.</li>
     *   <li>A peer known to be plaintext stays plaintext until the re-probe interval elapses.</li>
     *   <li>Otherwise TLS is tried first. Only when the peer is shown not to be speaking TLS
     *       ({@link #isNotTlsPeer}) is the exchange retried in plaintext. A rejected certificate, a refused
     *       connection or a timeout is thrown as is: none of them says the peer is plaintext, and falling back
     *       would let anyone who can break the handshake push the relay onto plaintext.</li>
     * </ul>
     */
    private ClprSyncPayload syncAuto(
            final String host,
            final int port,
            final ClprSyncPayload request,
            final Function<ClprSyncPayload, ClprSyncPayload> followUpFactory)
            throws Exception {
        final String key = host + ":" + port;
        final LearnedTransport learned = learnedTransports.get(key);
        if (learned != null && !learned.isStale()) {
            return exchange(host, port, learned.transport(), request, followUpFactory);
        }
        try {
            return exchange(host, port, Transport.TLS, request, followUpFactory);
        } catch (final StatusRuntimeException e) {
            if (!isNotTlsPeer(e)) {
                LOGGER.warn("TLS exchange with peer {} failed: {}", key, describe(e));
                throw e;
            }
            if (learned == null) {
                LOGGER.info("Peer {} does not speak TLS; using plaintext", key);
            }
            return exchange(host, port, Transport.PLAINTEXT, request, followUpFactory);
        }
    }

    /** Runs one two-phase exchange with a peer over the given transport. */
    private ClprSyncPayload exchange(
            final String host,
            final int port,
            final Transport transport,
            final ClprSyncPayload request,
            final Function<ClprSyncPayload, ClprSyncPayload> followUpFactory)
            throws Exception {
        final String key = host + ":" + port;
        final PeerChannel peer = channelFor(key, host, port, transport);
        final ManagedChannel channel = peer.channel();
        final var callOptions =
                CallOptions.DEFAULT.withDeadlineAfter(DEFAULT_READ_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);

        final BlockingQueue<ClprSyncPayload> replies = new ArrayBlockingQueue<>(2);
        final AtomicReference<Throwable> error = new AtomicReference<>();
        final CountDownLatch completed = new CountDownLatch(1);

        final StreamObserver<byte[]> responseObserver = new StreamObserver<>() {
            @Override
            public void onNext(final byte[] value) {
                try {
                    if (!replies.offer(ClprSyncPayload.PROTOBUF.parse(Bytes.wrap(value)))) {
                        LOGGER.warn("Received more than 2 messages while syncing with peer");
                    }
                } catch (final Exception e) {
                    error.compareAndSet(null, e);
                }
            }

            @Override
            public void onError(final Throwable t) {
                error.compareAndSet(null, t);
                completed.countDown();
            }

            @Override
            public void onCompleted() {
                completed.countDown();
            }
        };

        // asyncBidiStreamingCall always returns a ClientCallStreamObserver; casting lets us cancel the
        // call in the finally below, which onError() alone cannot do once the request stream is half-closed.
        final ClientCallStreamObserver<byte[]> requestObserver =
                (ClientCallStreamObserver<byte[]>) ClientCalls.asyncBidiStreamingCall(
                        channel.newCall(SYNC_METHOD_DESCRIPTOR, callOptions), responseObserver);
        // Only a fully-completed exchange (server finished the stream cleanly) leaves the call in a state
        // that needs no teardown. Every other exit — a phase-2 build failure, an await timeout, a
        // transport error, or no phase-1 reply — must cancel the half-open call so the client stream and
        // the peer's ClprSyncSession are released now, not when the CallOptions deadline eventually fires.
        boolean completedNormally = false;
        try {
            // Phase 1: send the request.
            requestObserver.onNext(ClprSyncPayload.PROTOBUF.toBytes(request).toByteArray());

            // Block for the peer's single response, but stop early if the stream errors or completes —
            // a dead or UNAVAILABLE peer must not cost the full read timeout before we give up on it
            // (PeerSelector / ChannelSyncTask would otherwise lose that timeout per dead peer each cycle).
            ClprSyncPayload reply = null;
            final long deadlineNanos = System.nanoTime() + DEFAULT_READ_TIMEOUT.toNanos();
            while (reply == null
                    && error.get() == null
                    && completed.getCount() > 0
                    && System.nanoTime() < deadlineNanos) {
                reply = replies.poll(50, TimeUnit.MILLISECONDS);
            }
            if (reply == null) {
                // A reply may have landed in the queue just before onError()/onCompleted() fired.
                reply = replies.poll();
            }
            if (reply == null) {
                throw toException(
                        error.get(),
                        Status.DEADLINE_EXCEEDED
                                .withDescription("sync: no response from peer within read timeout")
                                .asRuntimeException());
            }

            // A reply proves the peer speaks this transport; AUTO remembers it for the next exchange.
            if (tlsMode == ClientTlsMode.AUTO) {
                learnedTransports.put(key, new LearnedTransport(transport, System.nanoTime()));
            }

            // Phase 2: send the follow-up derived from the response, then half-close.
            final ClprSyncPayload followUp = followUpFactory.apply(reply);
            requestObserver.onNext(ClprSyncPayload.PROTOBUF.toBytes(followUp).toByteArray());
            requestObserver.onCompleted();

            // Wait for the server to finish the stream.
            if (!completed.await(DEFAULT_READ_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS)) {
                throw Status.DEADLINE_EXCEEDED
                        .withDescription("sync: stream did not complete within read timeout")
                        .asRuntimeException();
            }
            final Throwable t = error.get();
            if (t != null) {
                throw toException(t, null);
            }
            completedNormally = true;
            return reply;
        } catch (final StatusRuntimeException e) {
            if (isTransportError(e)) {
                evictChannel(key, peer);
            }
            throw e;
        } finally {
            if (!completedNormally) {
                // cancel() is idempotent and safe on an already-terminated call; it is the only teardown
                // that works both before and after the half-close (onCompleted) above.
                requestObserver.cancel("sync: aborted before completion", null);
            }
        }
    }

    /**
     * Chooses the exception to surface from a failed {@code sync} call: the observed transport
     * error when present, otherwise the supplied fallback. Re-throws a {@link RuntimeException}
     * directly; wraps anything else.
     */
    private static Exception toException(
            @Nullable final Throwable observed, @Nullable final StatusRuntimeException fallback) {
        final Throwable t = observed != null ? observed : fallback;
        if (t instanceof RuntimeException re) {
            throw re;
        }
        if (t instanceof Exception e) {
            return e;
        }
        return new RuntimeException("sync failed", t);
    }

    /**
     * Returns the cached gRPC channel for {@code key} ({@code host:port}) over {@code transport}, creating
     * one if absent. A cached channel of the other transport is shut down and replaced.
     * Channels are built with HTTP/2 keepalives so idle connections stay alive and broken ones are
     * detected before the next RPC deadline fires. See class-level javadoc for why we use grpc-netty
     * here instead of Helidon.
     */
    private PeerChannel channelFor(final String key, final String host, final int port, final Transport transport) {
        if (closed) {
            throw new IllegalStateException("ClprEndpointClient is closed");
        }
        final PeerChannel peer = channelCache.compute(key, (_, existing) -> {
            if (existing != null && existing.transport() == transport) {
                return existing;
            }
            if (existing != null) {
                existing.channel().shutdownNow();
            }
            return new PeerChannel(transport, buildChannel(host, port, transport));
        });
        // A concurrent close() may have drained the cache after the open-check above. Re-check the
        // published flag: if close() has begun, evict and shut down the channel we just inserted so
        // it can never be orphaned. close() setting the flag happens-before its cache traversal, so
        // exactly one of {close(), this re-check} owns the shutdown — shutdownNow() is idempotent.
        if (closed) {
            evictChannel(key, peer);
            throw new IllegalStateException("ClprEndpointClient is closed");
        }
        return peer;
    }

    /** Build a channel to {@code host:port}, over TLS or plaintext. */
    private ManagedChannel buildChannel(final String host, final int port, final Transport transport) {
        final NettyChannelBuilder builder = NettyChannelBuilder.forAddress(host, port)
                .maxInboundMessageSize(maxInboundMessageSize)
                .keepAliveTime(KEEPALIVE_TIME.toSeconds(), TimeUnit.SECONDS)
                .keepAliveTimeout(KEEPALIVE_TIMEOUT.toSeconds(), TimeUnit.SECONDS)
                .keepAliveWithoutCalls(true);
        if (transport == Transport.TLS) {
            builder.sslContext(sslContext);
        } else {
            builder.usePlaintext();
        }
        return builder.build();
    }

    /**
     * Returns {@code true} when a failed TLS dial shows the peer is not speaking TLS, so a plaintext
     * retry is the right response.
     *
     * <p>Two failure shapes qualify, both observed against real servers: a plaintext HTTP/2 server
     * answers the ClientHello with its own non-TLS bytes ({@link NotSslRecordException}); a server that
     * drops the connection on garbage closes it mid-handshake. Anything else does not qualify — in
     * particular a certificate rejection ({@link CertificateException} in the cause chain: the peer
     * <em>is</em> speaking TLS, and we refused it) and a failure to connect at all.
     */
    static boolean isNotTlsPeer(final StatusRuntimeException e) {
        if (e.getStatus().getCode() != Status.Code.UNAVAILABLE) {
            return false;
        }
        boolean notTlsRecord = false;
        boolean closedMidHandshake = false;
        int depth = 0;
        for (Throwable cause = e.getStatus().getCause(); cause != null && depth++ < 16; cause = cause.getCause()) {
            if (cause instanceof CertificateException || cause instanceof ConnectException) {
                return false;
            }
            notTlsRecord |= cause instanceof NotSslRecordException;
            closedMidHandshake |= cause instanceof ClosedChannelException;
        }
        final String description = e.getStatus().getDescription();
        return notTlsRecord
                || (closedMidHandshake && description != null && description.contains(CLOSED_DURING_HANDSHAKE));
    }

    /**
     * A one-line description of a failed call: its status, then what went wrong underneath. A rejected
     * certificate is reported by its own message — {@link PeerCertificateTrustManager} puts the peer's
     * SHA-384 in it, which is what an operator needs to pin a trusted peer — and anything else by its
     * deepest cause.
     */
    static String describe(final StatusRuntimeException e) {
        Throwable detail = null;
        Throwable root = null;
        int depth = 0;
        for (Throwable cause = e.getStatus().getCause(); cause != null && depth++ < 16; cause = cause.getCause()) {
            if (detail == null && cause instanceof CertificateException) {
                detail = cause;
            }
            root = cause;
        }
        if (detail == null) {
            detail = root;
        }
        final String status = e.getStatus().getCode()
                + (e.getStatus().getDescription() == null
                        ? ""
                        : " (" + e.getStatus().getDescription() + ")");
        return detail == null ? status : status + ": " + detail.getMessage();
    }

    /**
     * Returns {@code true} when the gRPC failure warrants evicting the cached channel.
     *
     * <p>We only evict on {@code DEADLINE_EXCEEDED}: a timed-out call means the peer was
     * reachable but slow, so the channel itself may be stuck. Evicting lets the next call
     * open a fresh connection.
     *
     * <p>We intentionally do <b>not</b> evict on {@code UNAVAILABLE}: this code is typically
     * returned immediately when DNS resolution fails (e.g. the peer's Service hasn't registered
     * yet at startup). Evicting and immediately recreating the channel triggers a tight DNS-retry
     * loop that floods the logs and saturates the DNS server with queries. Instead we let
     * grpc-java's built-in exponential-backoff reconnect logic handle {@code UNAVAILABLE} — the
     * channel will retry with increasing delays and succeed once the peer becomes routable.
     */
    private static boolean isTransportError(final StatusRuntimeException e) {
        final Status.Code code = e.getStatus().getCode();
        return code == Status.Code.DEADLINE_EXCEEDED;
    }

    /**
     * Removes the given channel from the cache (if it is still the current entry for {@code key})
     * and shuts it down immediately.
     */
    private void evictChannel(final String key, final PeerChannel peer) {
        channelCache.remove(key, peer);
        peer.channel().shutdownNow();
    }

    /**
     * Shuts down every cached channel and clears the cache.
     *
     * <p>Each cached {@link ManagedChannel} owns a Netty event-loop group and an HTTP/2 connection;
     * without this they are leaked when the client is discarded, and grpc-java's orphan detector
     * eventually logs a {@code SEVERE} when the channel is garbage collected un-shut-down. Call this
     * when the owning relay stops. Idempotent: a second call sees an empty cache and does nothing.
     *
     * <p>Also marks the client closed so any sync task still in flight after this returns cannot
     * {@link #channelFor build} and cache a new channel that would outlive the drain.
     */
    @Override
    public void close() {
        closed = true;
        int count = 0;
        for (final var entry : channelCache.entrySet()) {
            if (channelCache.remove(entry.getKey(), entry.getValue())) {
                entry.getValue().channel().shutdownNow();
                count++;
            }
        }
        if (count > 0) {
            LOGGER.info("ClprEndpointClient closed {} peer channel(s)", count);
        }
    }

    /** Returns a snapshot of the currently cached channels. Visible for testing. */
    List<ManagedChannel> cachedChannels() {
        return channelCache.values().stream().map(PeerChannel::channel).toList();
    }

    /**
     * Returns the transport {@link ClientTlsMode#AUTO} has learned for {@code host:port}, or {@code null}
     * when none. Visible for testing.
     */
    @Nullable
    Transport learnedTransport(final String hostAndPort) {
        final LearnedTransport learned = learnedTransports.get(hostAndPort);
        return learned == null ? null : learned.transport();
    }

    /** Returns the transport of the channel cached for {@code host:port}, or {@code null}. Visible for testing. */
    @Nullable
    Transport cachedTransport(final String hostAndPort) {
        final PeerChannel peer = channelCache.get(hostAndPort);
        return peer == null ? null : peer.transport();
    }
}
