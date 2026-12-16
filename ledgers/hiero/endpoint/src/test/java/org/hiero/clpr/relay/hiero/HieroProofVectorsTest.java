// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.hiero;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.ClprQueueMetadata;
import org.hiero.clpr.relay.core.ParsedBundle;
import org.junit.jupiter.api.Test;

/**
 * Real {@code HieroProof} v1 bundles produced by hiero-consensus-node's {@code ClprHieroProofInteropTest}
 * (see {@code hiero-v1/README.md}); the same bytes the tagged-ID {@code HieroVerifier} is tested against.
 */
class HieroProofVectorsTest {
    private final HieroProofCodec codec = new HieroProofCodec();

    @Test
    void pinnedVectorsMatchHcnsSha256() throws Exception {
        final String pinned = new String(resource("pinned.sha256").toByteArray(), StandardCharsets.UTF_8);
        int checked = 0;
        for (final String line : pinned.strip().split("\n")) {
            final String[] parts = line.trim().split("\\s+");
            final byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(resource(parts[1]).toByteArray());
            assertThat(HexFormat.of().formatHex(digest)).as(parts[1]).isEqualTo(parts[0]);
            checked++;
        }
        assertThat(checked).isEqualTo(4);
    }

    @Test
    void stateProofAloneIsReadFromTheInnerProofAndSubmittedVerbatim() throws IOException {
        assertStateProofEnvelope("matching-anchor.bin", false);
    }

    @Test
    void stateProofWithShortProvenanceChainIsSubmittedVerbatim() throws IOException {
        assertStateProofEnvelope("short-rotation.bin", true);
    }

    @Test
    void stateProofWithTwoLinkChainIsSubmittedVerbatim() throws IOException {
        assertStateProofEnvelope("rotations-state.bin", true);
    }

    @Test
    void authorityOnlyBundleHasNoMessagesNoCursorAndIsSubmittedVerbatim() throws IOException {
        for (final String name : new String[] {"rotations-first.bin", "rotations-second.bin"}) {
            final Bytes bundle = resource(name);
            final HieroProofEnvelope envelope = HieroProofEnvelope.parse(bundle);

            final ParsedBundle parsed = codec.parseBundle(bundle, 5L);

            assertThat(envelope.isAuthorityOnly()).as(name).isTrue();
            assertThat(parsed.rawBundleBytes()).as(name).isEqualTo(bundle);
            assertThat(parsed.messages()).as(name).isEmpty();
            assertThat(parsed.metadata()).as(name).isEqualTo(ClprQueueMetadata.DEFAULT);
            assertThat(parsed.submissionIdentity()).as(name).isNotNull();
        }
    }

    @Test
    void authorityOnlyIdentitiesDifferBetweenDistinctAdvances() throws IOException {
        assertThat(codec.decodeBundle(resource("rotations-first.bin")).submissionIdentity())
                .isNotEqualTo(
                        codec.decodeBundle(resource("rotations-second.bin")).submissionIdentity());
    }

    @Test
    void chainWithoutAWitnessAndWithoutAStateProofIsRejected() throws IOException {
        // HCN uses this shape as its "witness not yet published" case; it is not a valid bundle.
        final Bytes bundle = resource("rotations-missing-witness.bin");
        assertThatThrownBy(() -> codec.parseBundle(bundle, 0L)).isInstanceOf(IllegalArgumentException.class);
    }

    /** The envelope decodes to exactly what the bare inner StateProof would, and is submitted unchanged. */
    private void assertStateProofEnvelope(final String name, final boolean hasChain) throws IOException {
        final Bytes bundle = resource(name);
        final HieroProofEnvelope envelope = HieroProofEnvelope.parse(bundle);
        assertThat(envelope.isAuthorityOnly()).isFalse();
        assertThat(envelope.provenanceChain() != null).as("has chain").isEqualTo(hasChain);

        final ParsedBundle parsed = codec.parseBundle(bundle, 0L);
        final ParsedBundle inner = codec.decodeBundle(envelope.stateProof());

        assertThat(parsed.rawBundleBytes()).isEqualTo(bundle);
        assertThat(parsed.metadata()).isEqualTo(inner.metadata());
        assertThat(parsed.messages()).isEqualTo(inner.messages());
        // Every state-proof vector carries the channel leaf plus one queued message.
        assertThat(parsed.messages()).hasSize(1);
        assertThat(parsed.metadata().nextMessageId()).isEqualTo(2L);
        assertThat(parsed.metadata().receivedMessageId()).isEqualTo(1L);
        assertThat(parsed.metadata().status()).isEqualTo(ClprChannelStatus.ACTIVE);
        assertThat(parsed.submissionIdentity()).isNotNull();
    }

    private static Bytes resource(final String name) throws IOException {
        try (InputStream in = HieroProofVectorsTest.class.getResourceAsStream("/hiero-v1/" + name)) {
            assertThat(in).as(name).isNotNull();
            return Bytes.wrap(in.readAllBytes());
        }
    }
}
