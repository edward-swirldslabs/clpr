// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.core;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprThrottles;
import org.hiero.clpr.Timestamp;
import org.jspecify.annotations.Nullable;

/**
 * The relay's snapshot of one CLPR channel's on-chain state, as read from the local ledger's
 * {@code ClprService} contract. It is plain relay state: it is never serialized to a peer, so it
 * is not a protobuf message. (The wire carries only the {@link org.hiero.clpr.ClprChannelStatus}, the queue
 * metadata and the messages.)
 *
 * @param channelId The 32-byte channel id.
 * @param chainId The peer ledger's CAIP-2 chain id.
 * @param serviceAddress The peer's ClprService address.
 * @param peerConfigTimestamp Timestamp of the last known peer configuration.
 * @param status The channel's status.
 * @param nextMessageId The next outbound message id.
 * @param ackedMessageId The highest outbound message id the peer has acknowledged.
 * @param sentRunningHash Running hash of the sent messages.
 * @param receivedMessageId The highest inbound message id received.
 * @param receivedRunningHash Running hash of the received messages.
 * @param peerThrottles The peer's throttles.
 * @param trustAnchor The verifier's trust anchor.
 * @param trustAnchorId The id of the verifier's trust anchor.
 * @param endpointManifestVersion The version of the peer's endpoint manifest.
 */
public record ClprChannel(
        Bytes channelId,
        String chainId,
        Bytes serviceAddress,
        @Nullable Timestamp peerConfigTimestamp,
        ClprChannelStatus status,
        long nextMessageId,
        long ackedMessageId,
        Bytes sentRunningHash,
        long receivedMessageId,
        Bytes receivedRunningHash,
        @Nullable ClprThrottles peerThrottles,
        Bytes trustAnchor,
        Bytes trustAnchorId,
        long endpointManifestVersion) {

    /** A channel with every field at its default. */
    public static final ClprChannel DEFAULT = newBuilder().build();

    /**
     * @return a builder with every field at its default
     */
    public static Builder newBuilder() {
        return new Builder();
    }

    /**
     * @return a builder pre-filled with this channel's values
     */
    public Builder copyBuilder() {
        return newBuilder()
                .channelId(channelId)
                .chainId(chainId)
                .serviceAddress(serviceAddress)
                .peerConfigTimestamp(peerConfigTimestamp)
                .status(status)
                .nextMessageId(nextMessageId)
                .ackedMessageId(ackedMessageId)
                .sentRunningHash(sentRunningHash)
                .receivedMessageId(receivedMessageId)
                .receivedRunningHash(receivedRunningHash)
                .peerThrottles(peerThrottles)
                .trustAnchor(trustAnchor)
                .trustAnchorId(trustAnchorId)
                .endpointManifestVersion(endpointManifestVersion);
    }

    /** Builder for {@link ClprChannel}. */
    public static final class Builder {
        private Bytes channelId = Bytes.EMPTY;
        private String chainId = "";
        private Bytes serviceAddress = Bytes.EMPTY;
        private @Nullable Timestamp peerConfigTimestamp = null;
        private ClprChannelStatus status = ClprChannelStatus.PENDING;
        private long nextMessageId = 0L;
        private long ackedMessageId = 0L;
        private Bytes sentRunningHash = Bytes.EMPTY;
        private long receivedMessageId = 0L;
        private Bytes receivedRunningHash = Bytes.EMPTY;
        private @Nullable ClprThrottles peerThrottles = null;
        private Bytes trustAnchor = Bytes.EMPTY;
        private Bytes trustAnchorId = Bytes.EMPTY;
        private long endpointManifestVersion = 0L;

        private Builder() {}

        /**
         * @param value the {@code channelId}
         * @return this builder
         */
        public Builder channelId(final Bytes value) {
            this.channelId = value;
            return this;
        }

        /**
         * @param value the {@code chainId}
         * @return this builder
         */
        public Builder chainId(final String value) {
            this.chainId = value;
            return this;
        }

        /**
         * @param value the {@code serviceAddress}
         * @return this builder
         */
        public Builder serviceAddress(final Bytes value) {
            this.serviceAddress = value;
            return this;
        }

        /**
         * @param value the {@code peerConfigTimestamp}
         * @return this builder
         */
        public Builder peerConfigTimestamp(final @Nullable Timestamp value) {
            this.peerConfigTimestamp = value;
            return this;
        }

        /**
         * @param value the {@code status}
         * @return this builder
         */
        public Builder status(final ClprChannelStatus value) {
            this.status = value;
            return this;
        }

        /**
         * @param value the {@code nextMessageId}
         * @return this builder
         */
        public Builder nextMessageId(final long value) {
            this.nextMessageId = value;
            return this;
        }

        /**
         * @param value the {@code ackedMessageId}
         * @return this builder
         */
        public Builder ackedMessageId(final long value) {
            this.ackedMessageId = value;
            return this;
        }

        /**
         * @param value the {@code sentRunningHash}
         * @return this builder
         */
        public Builder sentRunningHash(final Bytes value) {
            this.sentRunningHash = value;
            return this;
        }

        /**
         * @param value the {@code receivedMessageId}
         * @return this builder
         */
        public Builder receivedMessageId(final long value) {
            this.receivedMessageId = value;
            return this;
        }

        /**
         * @param value the {@code receivedRunningHash}
         * @return this builder
         */
        public Builder receivedRunningHash(final Bytes value) {
            this.receivedRunningHash = value;
            return this;
        }

        /**
         * @param value the {@code peerThrottles}
         * @return this builder
         */
        public Builder peerThrottles(final @Nullable ClprThrottles value) {
            this.peerThrottles = value;
            return this;
        }

        /**
         * @param value the {@code trustAnchor}
         * @return this builder
         */
        public Builder trustAnchor(final Bytes value) {
            this.trustAnchor = value;
            return this;
        }

        /**
         * @param value the {@code trustAnchorId}
         * @return this builder
         */
        public Builder trustAnchorId(final Bytes value) {
            this.trustAnchorId = value;
            return this;
        }

        /**
         * @param value the {@code endpointManifestVersion}
         * @return this builder
         */
        public Builder endpointManifestVersion(final long value) {
            this.endpointManifestVersion = value;
            return this;
        }

        /**
         * @return the channel
         */
        public ClprChannel build() {
            return new ClprChannel(
                    channelId,
                    chainId,
                    serviceAddress,
                    peerConfigTimestamp,
                    status,
                    nextMessageId,
                    ackedMessageId,
                    sentRunningHash,
                    receivedMessageId,
                    receivedRunningHash,
                    peerThrottles,
                    trustAnchor,
                    trustAnchorId,
                    endpointManifestVersion);
        }
    }
}
