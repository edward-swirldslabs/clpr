// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.core;

import com.hedera.pbj.runtime.io.buffer.Bytes;

@FunctionalInterface
public interface InboundBundleQueue {
    /**
     * Hands a peer's bundle payload to the channel's inbound path.
     *
     * @param rawBundleBytes the peer's bundle payload
     * @param peer           the peer the bundle came from
     */
    void offer(Bytes rawBundleBytes, SyncPeer peer);
}
