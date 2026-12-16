// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.core;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.List;
import java.util.Optional;
import org.hiero.clpr.ClprBundleContent;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprMessagePayload;
import org.hiero.clpr.ClprMessageValue;
import org.hiero.clpr.ClprQueueMetadata;

/**
 * Chain-independent steps that every {@link BundleConstructor} for an EVM-state channel repeats: reading the
 * channel, choosing which messages to carry, deciding whether there is anything to send, and building the
 * {@link ClprBundleContent} that rides in the bundle. How the state is <em>proven</em> (MPT, ICS-23, beacon
 * light client) stays in each constructor.
 */
public final class BundleBuildSupport {

    private BundleBuildSupport() {}

    /**
     * Reads the channel at {@code blockTag}, empty when it does not exist there or is still {@code PENDING}
     * (a bundle for either could not be verified by the peer).
     */
    public static Optional<ClprChannel> readServeableChannel(
            final ContractStateReader stateReader, final Bytes channelId, final String blockTag) {
        return stateReader
                .readChannelState(channelId, blockTag)
                .filter(channel -> !ClprChannelStatus.PENDING.equals(channel.status()));
    }

    /**
     * Sender-side trim: the queued messages from the id after the one the peer reports having received, up to
     * (excluding) the channel's {@code nextMessageId}, read at {@code blockTag}.
     */
    public static List<ContractStateReader.QueuedMessage> pendingMessages(
            final ContractStateReader stateReader,
            final Bytes channelId,
            final ClprChannel channel,
            final long peerReceivedMessageId,
            final String blockTag) {
        final long fromId = Math.max(1L, peerReceivedMessageId + 1);
        return fromId >= channel.nextMessageId()
                ? List.of()
                : stateReader.readQueuedMessages(channelId, fromId, channel.nextMessageId(), blockTag);
    }

    /** At most {@code maxMessagesPerBundle} of {@code pending}, oldest first. */
    public static List<ContractStateReader.QueuedMessage> capMessages(
            final List<ContractStateReader.QueuedMessage> pending, final int maxMessagesPerBundle) {
        return pending.subList(0, Math.min(maxMessagesPerBundle, pending.size()));
    }

    /**
     * Whether {@code status} is one the peer must be told about even when nothing else rides along: it drives the
     * peer's own lifecycle forward.
     */
    public static boolean conveysLifecycle(final ClprChannelStatus status) {
        return status == ClprChannelStatus.CLOSING || status == ClprChannelStatus.DRAINED;
    }

    /**
     * Whether there is nothing the peer needs: no message, no trust-anchor progress (hops or rotations), no
     * acknowledgement to carry, and no lifecycle status.
     *
     * @param progressCount the hops, rotations or validator-set updates the bundle would carry
     */
    public static boolean hasNothingToSend(
            final ClprChannel channel,
            final List<ContractStateReader.QueuedMessage> messages,
            final int progressCount) {
        return messages.isEmpty()
                && progressCount == 0
                && channel.receivedMessageId() <= 0
                && !conveysLifecycle(channel.status());
    }

    /** The channel's queue metadata, as carried in the bundle content. */
    public static ClprQueueMetadata queueMetadata(final ClprChannel channel) {
        return ClprQueueMetadata.newBuilder()
                .nextMessageId(channel.nextMessageId())
                .sentRunningHash(channel.sentRunningHash())
                .receivedMessageId(channel.receivedMessageId())
                .receivedRunningHash(channel.receivedRunningHash())
                .status(channel.status())
                .trustAnchorId(channel.trustAnchorId())
                .endpointManifestVersion(channel.endpointManifestVersion())
                .build();
    }

    /** The serialized {@link ClprBundleContent}: the channel's queue metadata and the messages' payloads. */
    public static Bytes serializeContent(
            final ClprChannel channel, final List<ContractStateReader.QueuedMessage> messages) {
        final List<ClprMessagePayload> payloads = messages.stream()
                .map(ContractStateReader.QueuedMessage::value)
                .map(ClprMessageValue::payload)
                .toList();
        return ClprBundleContent.PROTOBUF.toBytes(ClprBundleContent.newBuilder()
                .metadata(queueMetadata(channel))
                .messages(payloads)
                .build());
    }
}
