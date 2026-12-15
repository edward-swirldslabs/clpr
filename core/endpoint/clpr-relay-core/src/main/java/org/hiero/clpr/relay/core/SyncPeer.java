// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.core;

import java.net.InetSocketAddress;
import java.net.SocketAddress;
import java.util.Objects;
import org.hiero.clpr.ClprEndpoint;
import org.hiero.clpr.ClprServiceEndpoint;
import org.jspecify.annotations.Nullable;

/**
 * The peer on the other end of a sync exchange, as the inbound bundle path sees it.
 *
 * <p>It is either an {@link OutboundSyncPeer} (a peer we dialled, known by its advertised endpoint from the
 * on-ledger roster) or an {@link InboundSyncPeer} (a peer that dialled us, known only by what the transport
 * reveals about it). Code that handles a peer's bundle takes a {@code SyncPeer}, never a bare endpoint, so
 * the way peers are told apart can change in one place.
 *
 * <p>The two nested records are the only implementations; switch over them exhaustively if the distinction
 * matters.
 */
public sealed interface SyncPeer {

    /**
     * Opaque identity of this peer, used to group state per peer (for example the one-bundle-per-peer submit
     * queue). Two {@code SyncPeer}s denote the same peer for that purpose exactly when their keys are equal.
     * Callers must treat the value as opaque and only compare it for equality; the scheme that produces it is
     * private to the implementations and may change.
     *
     * <p>Compare <em>keys</em>, not the peers themselves: the implementing records' {@code equals()} is plain
     * value equality over everything they carry (an {@link OutboundSyncPeer}'s whole roster entry, an
     * {@link InboundSyncPeer}'s full remote address including the ephemeral source port), which is finer than
     * a peer's identity. Two peers can therefore have equal keys and still not be {@code equals()}.
     *
     * @return the peer's identity key
     */
    String peerKey();

    /**
     * Short human-readable label for logs and metric tags ({@code peer=...}). Unlike {@link #peerKey()}, the
     * label must have <em>bounded cardinality</em>: it is exposed as a Prometheus label, so it must not let an
     * unauthenticated remote create unbounded series.
     *
     * @return the label identifying this peer in logs and metrics
     */
    String label();

    /**
     * A peer we dialled: one of the endpoints on the channel's on-ledger peer roster.
     *
     * <p>Identified by its advertised service endpoint {@code (host, port)} and labelled {@code host:port}.
     *
     * <p>This is the one place that decides how roster peers are told apart, for every consumer that holds them
     * (the {@link PeerEndpointCache}, {@code PeerSelector}'s statistics, the submit queue).
     *
     * @param endpoint the peer's roster entry
     */
    record OutboundSyncPeer(ClprEndpoint endpoint) implements SyncPeer {

        public OutboundSyncPeer {
            Objects.requireNonNull(endpoint, "endpoint");
        }

        /**
         * {@inheritDoc}
         *
         * <p>The advertised service endpoint {@code (host, port)}. {@code ClprEndpoint.account_id} is
         * deliberately not used — the spec does not define it, the network does not rely on it, and it may be
         * empty or duplicated. An endpoint without a service endpoint is keyed as host {@code ""}, port
         * {@code 0}; such an endpoint is not dialable, so collapsing all of them into one key is harmless.
         */
        @Override
        public String peerKey() {
            final var service = endpoint.serviceEndpointOrElse(ClprServiceEndpoint.DEFAULT);
            return "endpoint:" + service.ipAddress() + ":" + service.port();
        }

        /**
         * {@inheritDoc}
         *
         * <p>{@code host:port} of the advertised service endpoint, or {@code unknown} when the endpoint
         * advertises none (or a blank host).
         */
        @Override
        public String label() {
            final var service = endpoint.serviceEndpoint();
            if (service != null && !service.ipAddress().isBlank()) {
                return service.ipAddress() + ":" + service.port();
            }
            return "unknown";
        }

        /** A concise log form ({@code host:port}) rather than the full roster entry. */
        @Override
        public String toString() {
            return label();
        }
    }

    /**
     * A peer that dialled us. The transport only reveals where the connection came from, and that is
     * <em>unauthenticated</em>, so this is deliberately a weak identity.
     *
     * <p><b>Key.</b> The peer is identified by the remote <em>host</em> only, never the port: the source port
     * of an inbound connection is ephemeral, so keying on it would make every connection its own peer. Peers
     * behind one NAT therefore share a key. The key is namespaced ({@code inbound:}) so it never equals an
     * {@link OutboundSyncPeer} key, even for the same machine — the two cannot be linked without a real
     * identity.
     *
     * <p><b>Label.</b> Always {@value #LABEL}, the same series inbound bundles have always used. The remote
     * address must not become a metric label: anyone who can reach the port would be able to create unbounded
     * series.
     *
     * @param remoteAddress where the connection came from, as reported by the transport
     */
    record InboundSyncPeer(SocketAddress remoteAddress) implements SyncPeer {

        /** The metric/log label shared by every inbound peer. */
        public static final String LABEL = "anonymous";

        private static final String UNKNOWN_HOST = "unknown";

        public InboundSyncPeer {
            Objects.requireNonNull(remoteAddress, "remoteAddress");
        }

        /**
         * Creates the peer for a connection, tolerating a transport that does not report its remote address
         * (all such connections share one peer, keyed {@code inbound:unknown}).
         *
         * @param remoteAddress the remote address reported by the transport, or {@code null} if it did not
         *                      report one
         * @return the inbound peer
         */
        public static InboundSyncPeer of(@Nullable final SocketAddress remoteAddress) {
            return new InboundSyncPeer(
                    remoteAddress != null ? remoteAddress : InetSocketAddress.createUnresolved(UNKNOWN_HOST, 0));
        }

        @Override
        public String peerKey() {
            return "inbound:" + host();
        }

        @Override
        public String label() {
            return LABEL;
        }

        /** The log form keeps the remote address (it is useful in logs, unlike in metric labels). */
        @Override
        public String toString() {
            return "inbound " + remoteAddress;
        }

        private String host() {
            if (remoteAddress instanceof InetSocketAddress inet) {
                final var address = inet.getAddress();
                return address != null ? address.getHostAddress() : inet.getHostString();
            }
            return remoteAddress.toString();
        }
    }
}
