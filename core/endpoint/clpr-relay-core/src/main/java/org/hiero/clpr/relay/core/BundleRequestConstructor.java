// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.core;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import org.hiero.clpr.BundleRequest;
import org.hiero.clpr.ClprChannelStatus;

public interface BundleRequestConstructor {
    BundleRequest createBundleRequest();

    /**
     * Builds the peer-facing request from the channel's current state, read fresh on every call so an accepted
     * trust-anchor rotation is reflected in the next request. {@code trustAnchorId} is forwarded byte for byte; the
     * peer interprets it (e.g. Hiero reads a tagged {@code 0x01 || H} ID to pick its proof format).
     *
     * @param stateReader reads the channel on the local ledger
     * @param channelId the channel
     * @return the request: the messages, status, trust anchor and manifest version this side holds
     */
    static BundleRequest fromChannelState(final ContractStateReader stateReader, final Bytes channelId) {
        final var channelStateOpt = stateReader.readChannelState(channelId, "pending");
        if (channelStateOpt.isEmpty()) {
            return BundleRequest.newBuilder()
                    .currentReceivedMessageId(0L)
                    .currentStatus(ClprChannelStatus.PENDING)
                    .build();
        }
        final var channel = channelStateOpt.get();

        return BundleRequest.newBuilder()
                .currentReceivedMessageId(channel.receivedMessageId())
                .currentStatus(channel.status())
                .currentTrustAnchorId(channel.trustAnchorId())
                // The version of the peer's endpoint manifest we currently hold, cached on-chain in the
                // Channel struct — so the peer re-proves its manifest only when it has advanced past this.
                .currentEndpointManifestVersion(channel.endpointManifestVersion())
                .build();
    }
}
