// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.app;

import static org.assertj.core.api.Assertions.assertThat;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.List;
import java.util.Optional;
import org.hiero.clpr.BundleRequest;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprLedgerConfiguration;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.junit.jupiter.api.Test;

class ClprChannelHandlerBundleRequestTest {
    private static final Bytes CHANNEL_ID = Bytes.wrap(new byte[32]);

    private final StubStateReader reader = new StubStateReader();

    private static Bytes taggedId(final int fill) {
        final byte[] id = new byte[33];
        java.util.Arrays.fill(id, (byte) fill);
        id[0] = 0x01;
        return Bytes.wrap(id);
    }

    private static ClprChannel channel(final Bytes trustAnchorId) {
        return ClprChannel.newBuilder()
                .channelId(CHANNEL_ID)
                .status(ClprChannelStatus.ACTIVE)
                .receivedMessageId(7L)
                .endpointManifestVersion(3L)
                .trustAnchorId(trustAnchorId)
                .build();
    }

    @Test
    void echoesTheStoredTaggedTrustAnchorIdByteForByte() {
        final Bytes stored = taggedId(0xab);
        reader.script(Optional.of(channel(stored)));

        final BundleRequest request = ClprChannelHandler.buildBundleRequest(reader, CHANNEL_ID);

        assertThat(request.currentTrustAnchorId()).isEqualTo(stored);
        assertThat(request.currentTrustAnchorId().length()).isEqualTo(33L);
        assertThat(request.currentReceivedMessageId()).isEqualTo(7L);
        assertThat(request.currentStatus()).isEqualTo(ClprChannelStatus.ACTIVE);
        assertThat(request.currentEndpointManifestVersion()).isEqualTo(3L);
    }

    @Test
    void nextRequestReflectsAnAcceptedRotation() {
        final Bytes before = taggedId(0x11);
        final Bytes after = taggedId(0x22);
        reader.script(Optional.of(channel(before)));
        reader.script(Optional.of(channel(after)));

        assertThat(ClprChannelHandler.buildBundleRequest(reader, CHANNEL_ID).currentTrustAnchorId())
                .isEqualTo(before);
        assertThat(ClprChannelHandler.buildBundleRequest(reader, CHANNEL_ID).currentTrustAnchorId())
                .isEqualTo(after);
    }

    @Test
    void emptyStoredIdStaysEmptySoThePeerChoosesTheNativePath() {
        reader.script(Optional.of(channel(Bytes.EMPTY)));

        assertThat(ClprChannelHandler.buildBundleRequest(reader, CHANNEL_ID).currentTrustAnchorId())
                .isEqualTo(Bytes.EMPTY);
    }

    @Test
    void trustAnchorIdIsField3OnTheWireByteForByte() {
        final Bytes stored = taggedId(0xcd);
        reader.script(Optional.of(channel(stored)));

        final byte[] wire = BundleRequest.PROTOBUF
                .toBytes(ClprChannelHandler.buildBundleRequest(reader, CHANNEL_ID))
                .toByteArray();

        // tag 0x1a = field 3, length-delimited; 0x21 = 33 bytes; then the stored ID untouched.
        final byte[] expected = new byte[2 + 33];
        expected[0] = 0x1a;
        expected[1] = 33;
        System.arraycopy(stored.toByteArray(), 0, expected, 2, 33);
        assertThat(indexOf(wire, expected)).isGreaterThanOrEqualTo(0);
        // And it round-trips: a peer parsing the request sees exactly the stored ID.
        assertThat(parse(wire).currentTrustAnchorId()).isEqualTo(stored);
    }

    private static BundleRequest parse(final byte[] wire) {
        try {
            return BundleRequest.PROTOBUF.parse(Bytes.wrap(wire));
        } catch (final com.hedera.pbj.runtime.ParseException e) {
            throw new AssertionError(e);
        }
    }

    private static int indexOf(final byte[] haystack, final byte[] needle) {
        outer:
        for (int i = 0; i + needle.length <= haystack.length; i++) {
            for (int j = 0; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) {
                    continue outer;
                }
            }
            return i;
        }
        return -1;
    }

    @Test
    void missingChannelStateYieldsThePendingRequest() {
        reader.script(Optional.empty());

        final BundleRequest request = ClprChannelHandler.buildBundleRequest(reader, CHANNEL_ID);

        assertThat(request.currentStatus()).isEqualTo(ClprChannelStatus.PENDING);
        assertThat(request.currentReceivedMessageId()).isZero();
        assertThat(request.currentTrustAnchorId()).isEqualTo(Bytes.EMPTY);
    }

    /**
     * A {@link ContractStateReader} whose {@code readChannelState} results are scripted per test, one consumed per
     * call with the last one repeating. The request builder reads nothing else.
     */
    private static final class StubStateReader implements ContractStateReader {
        private final Deque<Optional<ClprChannel>> scripted = new ArrayDeque<>();

        void script(final Optional<ClprChannel> result) {
            scripted.add(result);
        }

        @Override
        public Optional<ClprChannel> readChannelState(final Bytes channelId, final String blockTag) {
            assertThat(channelId).isEqualTo(CHANNEL_ID);
            assertThat(blockTag).isEqualTo("pending");
            return scripted.size() > 1 ? scripted.removeFirst() : scripted.peekFirst();
        }

        @Override
        public List<ContractStateReader.QueuedMessage> readQueuedMessages(
                final Bytes channelId, final long fromId, final long toId, final String blockTag) {
            throw new UnsupportedOperationException("not used by the request builder");
        }

        @Override
        public ClprLedgerConfiguration readLedgerConfiguration(final CommitmentLevel commitmentLevel) {
            throw new UnsupportedOperationException("not used by the request builder");
        }
    }
}
