// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.sync;

import java.util.List;
import java.util.Optional;
import java.util.Random;
import java.util.concurrent.ConcurrentHashMap;
import org.hiero.clpr.ClprEndpoint;
import org.hiero.clpr.relay.core.PeerEndpointCache;
import org.hiero.clpr.relay.core.SyncPeer.OutboundSyncPeer;
import org.jspecify.annotations.NonNull;

/**
 * Selects which peer to sync with using weighted random selection.
 *
 * <p>Peers with more recorded successes receive proportionally higher weight. Peers currently in
 * an exponential back-off window are excluded from selection; if all peers are backed off, the
 * selector falls back to uniform random selection from the full peer list.
 *
 * <p>Statistics are tracked per peer identity (see {@link OutboundSyncPeer#peerKey()}), not per
 * {@code account_id}.
 */
public class PeerSelector {

    private final PeerEndpointCache cache;
    private final ConcurrentHashMap<String, PeerStats> stats = new ConcurrentHashMap<>();
    private final Random random = new Random();

    /**
     * Creates a new {@code PeerSelector} backed by the given {@link PeerEndpointCache}.
     *
     * @param cache the peer cache to draw candidates from; must not be {@code null}
     */
    public PeerSelector(@NonNull final PeerEndpointCache cache) {
        this.cache = cache;
    }

    /**
     * Select a peer for syncing.
     *
     * <p>Returns {@link Optional#empty()} when no peers are known. Backed-off peers are excluded;
     * if all peers are in back-off the selection falls back to uniform random from the full list.
     *
     * @return the chosen peer, or empty if none are available
     */
    @NonNull
    public Optional<ClprEndpoint> selectPeer() {
        var peers = cache.allPeers();
        if (peers.isEmpty()) {
            return Optional.empty();
        }

        // Resolve each peer's statistics once: looking them up costs a key build per call, and this runs every
        // sync cycle on every channel.
        var candidates = peers.stream().map(p -> new Candidate(p, getStats(p))).toList();
        var eligible = candidates.stream().filter(c -> !c.stats().isBackedOff()).toList();
        if (eligible.isEmpty()) {
            // All peers backed off — fall back to uniform random from full list
            return Optional.of(peers.get(random.nextInt(peers.size())));
        }

        return Optional.of(weightedSelect(eligible));
    }

    /**
     * Record a successful sync with the given peer.
     *
     * @param peer the peer that succeeded; must not be {@code null}
     */
    public void recordSuccess(@NonNull final ClprEndpoint peer) {
        getStats(peer).recordSuccess();
    }

    /**
     * Record a failed sync with the given peer. Triggers exponential back-off.
     *
     * @param peer the peer that failed; must not be {@code null}
     */
    public void recordFailure(@NonNull final ClprEndpoint peer) {
        getStats(peer).recordFailure();
    }

    // -------------------------------------------------------------------------
    // Private helpers
    // -------------------------------------------------------------------------

    /** A roster peer paired with its already-resolved statistics, for one selection pass. */
    private record Candidate(ClprEndpoint peer, PeerStats stats) {}

    private ClprEndpoint weightedSelect(final List<Candidate> eligible) {
        double totalWeight =
                eligible.stream().mapToDouble(c -> c.stats().weight()).sum();
        double r = random.nextDouble() * totalWeight;
        double cumulative = 0;
        for (var candidate : eligible) {
            cumulative += candidate.stats().weight();
            if (r <= cumulative) {
                return candidate.peer();
            }
        }
        return eligible.getLast().peer(); // numerical-precision fallback
    }

    private PeerStats getStats(final ClprEndpoint peer) {
        return stats.computeIfAbsent(new OutboundSyncPeer(peer).peerKey(), k -> new PeerStats());
    }
}
