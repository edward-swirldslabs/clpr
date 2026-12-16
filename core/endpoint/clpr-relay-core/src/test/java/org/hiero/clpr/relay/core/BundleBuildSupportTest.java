// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.core;

import static org.assertj.core.api.Assertions.assertThat;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.hiero.clpr.ClprBundleContent;
import org.hiero.clpr.ClprChannelStatus;
import org.junit.jupiter.api.Test;

class BundleBuildSupportTest {

    private static final Bytes CHANNEL_ID = Bytes.wrap(new byte[] {1, 2, 3});

    private static ClprChannel channel(final ClprChannelStatus status, final long next, final long received) {
        return ClprChannel.newBuilder()
                .channelId(CHANNEL_ID)
                .status(status)
                .nextMessageId(next)
                .receivedMessageId(received)
                .build();
    }

    private static ContractStateReader.QueuedMessage message(final long id) {
        return new ContractStateReader.QueuedMessage(
                BigInteger.valueOf(id),
                org.hiero.clpr.ClprMessageValue.newBuilder()
                        .payload(org.hiero.clpr.ClprMessagePayload.newBuilder()
                                .message(org.hiero.clpr.ClprMessage.newBuilder()
                                        .messageData(Bytes.wrap(new byte[] {(byte) id}))
                                        .build())
                                .build())
                        .build());
    }

    /** Hand-rolled reader: core has no Mockito. Records every queued-message range it is asked for. */
    private static final class StubReader implements ContractStateReader {
        final Map<String, ClprChannel> channels = new HashMap<>();
        final List<String> queueReads = new ArrayList<>();

        @Override
        public Optional<ClprChannel> readChannelState(final Bytes channelId, final String blockTag) {
            return Optional.ofNullable(channels.get(blockTag));
        }

        @Override
        public List<QueuedMessage> readQueuedMessages(
                final Bytes channelId, final long fromId, final long toId, final String blockTag) {
            queueReads.add(fromId + ".." + toId + "@" + blockTag);
            final var out = new ArrayList<QueuedMessage>();
            for (long id = fromId; id < toId; id++) {
                out.add(message(id));
            }
            return out;
        }

        @Override
        public org.hiero.clpr.ClprLedgerConfiguration readLedgerConfiguration(final CommitmentLevel level) {
            throw new UnsupportedOperationException();
        }
    }

    @Test
    void readServeableChannelFiltersPendingAndMissing() {
        final var reader = new StubReader();
        reader.channels.put("0x2", channel(ClprChannelStatus.PENDING, 1, 0));
        reader.channels.put("0x3", channel(ClprChannelStatus.ACTIVE, 1, 0));

        assertThat(BundleBuildSupport.readServeableChannel(reader, CHANNEL_ID, "0x1"))
                .isEmpty();
        assertThat(BundleBuildSupport.readServeableChannel(reader, CHANNEL_ID, "0x2"))
                .isEmpty();
        assertThat(BundleBuildSupport.readServeableChannel(reader, CHANNEL_ID, "0x3"))
                .isPresent();
    }

    @Test
    void pendingMessagesStartsAfterPeerReceivedAndSkipsReadWhenCaughtUp() {
        final var reader = new StubReader();
        final var active = channel(ClprChannelStatus.ACTIVE, 5, 0);

        assertThat(BundleBuildSupport.pendingMessages(reader, CHANNEL_ID, active, 2, "0x9"))
                .hasSize(2);
        // peer already holds everything we sent: no read at all
        assertThat(BundleBuildSupport.pendingMessages(reader, CHANNEL_ID, active, 4, "0x9"))
                .isEmpty();
        // a nonsensical negative peer id is clamped to message 1
        BundleBuildSupport.pendingMessages(reader, CHANNEL_ID, active, -7, "0x9");

        assertThat(reader.queueReads).containsExactly("3..5@0x9", "1..5@0x9");
    }

    @Test
    void capMessagesKeepsTheOldest() {
        final var all = List.of(message(1), message(2), message(3));
        assertThat(BundleBuildSupport.capMessages(all, 2)).containsExactly(all.get(0), all.get(1));
        assertThat(BundleBuildSupport.capMessages(all, 10)).hasSize(3);
    }

    @Test
    void hasNothingToSendHonoursAckProgressAndLifecycle() {
        final var idle = channel(ClprChannelStatus.ACTIVE, 1, 0);
        assertThat(BundleBuildSupport.hasNothingToSend(idle, List.of(), 0)).isTrue();
        assertThat(BundleBuildSupport.hasNothingToSend(idle, List.of(message(1)), 0))
                .isFalse();
        assertThat(BundleBuildSupport.hasNothingToSend(idle, List.of(), 1)).isFalse();
        assertThat(BundleBuildSupport.hasNothingToSend(channel(ClprChannelStatus.ACTIVE, 1, 4), List.of(), 0))
                .isFalse();
        assertThat(BundleBuildSupport.hasNothingToSend(channel(ClprChannelStatus.CLOSING, 1, 0), List.of(), 0))
                .isFalse();
        assertThat(BundleBuildSupport.hasNothingToSend(channel(ClprChannelStatus.DRAINED, 1, 0), List.of(), 0))
                .isFalse();
    }

    @Test
    void serializeContentCarriesMetadataAndPayloads() throws Exception {
        final var bytes = BundleBuildSupport.serializeContent(
                channel(ClprChannelStatus.ACTIVE, 7, 3), List.of(message(1), message(2)));
        final var parsed = ClprBundleContent.PROTOBUF.parse(bytes);
        assertThat(parsed.metadata().nextMessageId()).isEqualTo(7);
        assertThat(parsed.metadata().receivedMessageId()).isEqualTo(3);
        assertThat(parsed.messages()).hasSize(2);
    }
}
