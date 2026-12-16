// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.hiero;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import org.hiero.clpr.ClprQueueMetadata;
import org.hiero.clpr.relay.core.ParsedBundle;
import org.junit.jupiter.api.Test;

/**
 * HieroProof v1 envelopes (tagged-ID verifier). The inner state proof is the captured {@code stateProof.bin}
 * fixture; the relay only reads leaves from it, so its signature length is irrelevant here.
 */
class HieroProofEnvelopeTest {
    private static final byte[] CHAIN = new byte[] {7, 7, 7, 7};
    private static final byte[] WITNESS = new byte[] {9, 9, 9};

    private final HieroProofCodec codec = new HieroProofCodec();

    @Test
    void stateProofEnvelopeIsReadFromTheInnerProofAndSubmittedVerbatim() throws IOException {
        final Bytes inner = resource("/stateProof.bin");
        final Bytes envelope = Bytes.wrap(envelope(inner.toByteArray(), null, null));

        final ParsedBundle parsed = codec.parseBundle(envelope, 0L);
        final ParsedBundle native_ = codec.parseBundle(inner, 0L);

        assertThat(parsed.rawBundleBytes()).isEqualTo(envelope);
        assertThat(parsed.metadata()).isEqualTo(native_.metadata());
        assertThat(parsed.messages()).isEqualTo(native_.messages());
        assertThat(parsed.messages()).isNotEmpty();
        assertThat(parsed.submissionIdentity()).isNotNull();
    }

    @Test
    void stateProofWithProvenanceChainIsSubmittedVerbatimAndHasItsOwnIdentity() throws IOException {
        final byte[] inner = resource("/stateProof.bin").toByteArray();
        final Bytes plain = Bytes.wrap(envelope(inner, null, null));
        final Bytes chained = Bytes.wrap(envelope(inner, CHAIN, null));

        final ParsedBundle parsed = codec.parseBundle(chained, 0L);

        assertThat(parsed.rawBundleBytes()).isEqualTo(chained);
        assertThat(parsed.messages()).isEqualTo(codec.parseBundle(plain, 0L).messages());
        assertThat(parsed.submissionIdentity())
                .isNotEqualTo(codec.parseBundle(plain, 0L).submissionIdentity());
    }

    @Test
    void authorityOnlyEnvelopeHasNoMessagesNoMetadataAndIsNotAnEmptyActiveBundle() {
        final Bytes envelope = Bytes.wrap(envelope(null, CHAIN, WITNESS));

        final ParsedBundle parsed = codec.parseBundle(envelope, 5L);

        assertThat(parsed.rawBundleBytes()).isEqualTo(envelope);
        assertThat(parsed.messages()).isEmpty();
        assertThat(parsed.metadata()).isEqualTo(ClprQueueMetadata.DEFAULT);
        // The submitter drops only ACTIVE next<=1/acked==0 bundles; default (PENDING) must not be one.
        assertThat(parsed.metadata().status().name()).isEqualTo("PENDING");
    }

    @Test
    void authorityOnlyIdentityDedupsTheSameAdvanceAndSeparatesDifferentOnes() {
        final Bytes a = Bytes.wrap(envelope(null, CHAIN, WITNESS));
        final Bytes same = Bytes.wrap(envelope(null, CHAIN, WITNESS));
        final Bytes otherWitness = Bytes.wrap(envelope(null, CHAIN, new byte[] {1}));
        final Bytes otherChain = Bytes.wrap(envelope(null, new byte[] {1}, WITNESS));

        assertThat(codec.decodeBundle(a).submissionIdentity())
                .isNotNull()
                .isEqualTo(codec.decodeBundle(same).submissionIdentity())
                .isNotEqualTo(codec.decodeBundle(otherWitness).submissionIdentity())
                .isNotEqualTo(codec.decodeBundle(otherChain).submissionIdentity());
    }

    @Test
    void nativeProofStillTakesTheNativePath() throws IOException {
        final Bytes nativeProof = resource("/stateProof.bin");

        final ParsedBundle parsed = codec.parseBundle(nativeProof, 0L);

        assertThat(parsed.rawBundleBytes()).isEqualTo(nativeProof);
        assertThat(parsed.messages()).isNotEmpty();
    }

    @Test
    void compactAnchorIdAndEnvelopeDetection() {
        final byte[] tagged = new byte[33];
        tagged[0] = 0x01;
        assertThat(HieroProofCodec.isCompactAnchorId(Bytes.wrap(tagged))).isTrue();
        assertThat(HieroProofCodec.isCompactAnchorId(Bytes.EMPTY)).isFalse();
        assertThat(HieroProofCodec.isCompactAnchorId(Bytes.wrap(new byte[32]))).isFalse();
        tagged[0] = 0x02;
        assertThat(HieroProofCodec.isCompactAnchorId(Bytes.wrap(tagged))).isFalse();

        assertThat(HieroProofCodec.isEnvelope(Bytes.wrap(envelope(null, CHAIN, WITNESS))))
                .isTrue();
        assertThat(HieroProofCodec.isEnvelope(Bytes.wrap(new byte[] {0x0a, 0x00})))
                .isFalse();
        assertThat(HieroProofCodec.isEnvelope(Bytes.EMPTY)).isFalse();
    }

    @Test
    void malformedEnvelopesAreRejected() throws IOException {
        final byte[] inner = resource("/stateProof.bin").toByteArray();
        final byte[] state = lengthDelimited(2, inner);
        final byte[] chain = lengthDelimited(3, CHAIN);
        final byte[] witness = lengthDelimited(4, WITNESS);
        final byte[] v1 = {0x08, 0x01};

        // wrong version
        assertRejected(concat(new byte[] {0x08, 0x02}, state));
        assertRejected(concat(new byte[] {0x08, 0x00}, state));
        // version only
        assertRejected(v1);
        // witness without a chain, and state proof with a witness
        assertRejected(concat(v1, witness));
        assertRejected(concat(v1, state, witness));
        assertRejected(concat(v1, state, chain, witness));
        // chain alone
        assertRejected(concat(v1, chain));
        // out of order / duplicated fields
        assertRejected(concat(v1, chain, state));
        assertRejected(concat(v1, state, state));
        assertRejected(concat(v1, chain, chain, witness));
        // unknown field
        assertRejected(concat(v1, state, lengthDelimited(5, new byte[] {1})));
        // truncated length and trailing junk
        assertRejected(concat(v1, new byte[] {0x12, 100, 1, 2}));
        assertRejected(concat(v1, state, new byte[] {0x00}));
        // double wrap: an envelope inside an envelope has no channel leaf in its "state proof"
        assertRejected(concat(v1, lengthDelimited(2, concat(v1, state))));
    }

    private void assertRejected(final byte[] bytes) {
        assertThatThrownBy(() -> codec.parseBundle(Bytes.wrap(bytes), 0L)).isInstanceOf(IllegalArgumentException.class);
    }

    private static byte[] envelope(final byte[] stateProof, final byte[] chain, final byte[] witness) {
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.writeBytes(new byte[] {0x08, 0x01});
        if (stateProof != null) {
            out.writeBytes(lengthDelimited(2, stateProof));
        }
        if (chain != null) {
            out.writeBytes(lengthDelimited(3, chain));
        }
        if (witness != null) {
            out.writeBytes(lengthDelimited(4, witness));
        }
        return out.toByteArray();
    }

    private static byte[] lengthDelimited(final int field, final byte[] value) {
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write((field << 3) | 2);
        int len = value.length;
        while ((len & ~0x7f) != 0) {
            out.write((len & 0x7f) | 0x80);
            len >>>= 7;
        }
        out.write(len);
        out.writeBytes(value);
        return out.toByteArray();
    }

    private static byte[] concat(final byte[]... parts) {
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (final byte[] p : parts) {
            out.writeBytes(p);
        }
        return out.toByteArray();
    }

    private static Bytes resource(final String name) throws IOException {
        try (InputStream in = HieroProofEnvelopeTest.class.getResourceAsStream(name)) {
            assertThat(in).isNotNull();
            return Bytes.wrap(in.readAllBytes());
        }
    }
}
