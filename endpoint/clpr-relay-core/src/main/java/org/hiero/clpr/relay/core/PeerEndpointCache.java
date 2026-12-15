// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.core;

import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.hiero.clpr.ClprEndpoint;
import org.hiero.clpr.relay.core.SyncPeer.OutboundSyncPeer;

/**
 * Per-channel, thread-safe, in-memory cache of known peer endpoints.
 *
 * <p>Keyed by the peer's identity (see {@link OutboundSyncPeer#peerKey()}); {@code account_id} plays no
 * part. The cache mirrors the on-ledger
 * peer endpoint roster (spec §2.4.2) — the authoritative set the chain enforces; the relay does not
 * use gossip-based discovery to populate it, so it is the single source of truth for reachable peer
 * endpoints. The roster is installed at startup and replaced wholesale when it changes on chain.
 *
 * <p>Reads observe an atomic snapshot: a reader sees either the complete set before a mutation or
 * the complete set after it, never a partial or empty intermediate, and never a torn view across
 * threads. Writes are serialized.
 */
public class PeerEndpointCache {

    /** Immutable snapshot of the current peers, swapped atomically on every mutation. */
    private volatile Map<String, ClprEndpoint> entries = Map.of();

    /**
     * Atomically replace the entire set of known peers with the given roster.
     *
     * <p>After this returns the cache reflects exactly {@code roster}, keyed by {@link OutboundSyncPeer#peerKey()}:
     * peers absent from it are dropped, peers present are added or updated. If {@code roster} lists
     * the same peer key more than once, the last entry wins. The replacement is
     * atomic with respect to readers — a concurrent {@link #allPeers()} observes either the complete
     * previous set or the complete new one, never a partial or empty intermediate. An empty
     * collection clears the cache.
     *
     * @param roster the peer set to install; must not be {@code null} and must not contain {@code null}
     */
    public synchronized void replaceAll(final Collection<ClprEndpoint> roster) {
        final var next = new HashMap<String, ClprEndpoint>(roster.size());
        for (final var peer : roster) {
            next.put(new OutboundSyncPeer(peer).peerKey(), peer);
        }
        entries = Map.copyOf(next);
    }

    /**
     * Get all known peers as an immutable snapshot.
     *
     * @return an immutable list of the current peer endpoints
     */
    public List<ClprEndpoint> allPeers() {
        return List.copyOf(entries.values());
    }

    /**
     * Returns {@code true} if the cache currently holds at least one peer.
     *
     * @return whether any peers are known
     */
    public boolean hasPeers() {
        return !entries.isEmpty();
    }

    /**
     * Returns the number of peers currently held.
     *
     * @return the peer count
     */
    public int size() {
        return entries.size();
    }
}
