// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpBytes;
import static org.hiero.clpr.relay.evm.common.AbiCodec.rlpList;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.List;
import org.hiero.clpr.ClprBundleContent;
import org.hiero.clpr.ClprMessage;
import org.hiero.clpr.ClprMessagePayload;
import org.hiero.clpr.ClprQueueMetadata;
import org.hiero.clpr.relay.core.ParsedBundle;
import org.junit.jupiter.api.Test;

class EthereumPosProofCodecTest {

    private static final EthereumPosProofCodec CODEC = new EthereumPosProofCodec();

    private static byte[] item(final int seed, final int len) {
        final byte[] b = new byte[len];
        for (int i = 0; i < len; i++) {
            b[i] = (byte) (seed + i);
        }
        return rlpBytes(b);
    }

    /**
     * An 11-element {@code delivery} sub-tuple whose element at index {@code 8} wraps {@code content} and whose
     * trailing manifest pair is the empty placeholders ({@code 0xc0}, {@code 0x80}) — matching
     * {@link EthereumPosBundleConstructor}'s manifest-less delivery output {@code [attestedHeader, signatureSlot,
     * syncAggregate, nonSignerProofs, finalizedExecution, finalizedBranch, accountProof, storageProof,
     * bundleContent]}.
     */
    private static byte[] delivery(final ClprBundleContent content) {
        final byte[] serialized = ClprBundleContent.PROTOBUF.toBytes(content).toByteArray();
        return rlpList(
                item(0x01, 8), // [0] attestedHeader
                item(0x07, 8), // [1] signatureSlot (opaque to the codec)
                item(0x02, 8), // [2] syncAggregate
                rlpList(), // [3] nonSignerProofs
                item(0x03, 8), // [4] finalizedExecution
                item(0x04, 8), // [5] finalizedBranch
                item(0x05, 8), // [6] accountProof
                item(0x06, 8), // [7] storageProof
                rlpBytes(serialized), // [8] bundleContent
                rlpList(), // [9] manifestProof placeholder (empty list, 0xc0)
                rlpBytes(new byte[0])); // [10] manifestPreimage placeholder (empty bytes, 0x80)
    }

    /** The 11-element delivery sub-tuple with a real (non-empty) trailing manifest proof + preimage. */
    private static byte[] deliveryWithManifest(final ClprBundleContent content) {
        final byte[] serialized = ClprBundleContent.PROTOBUF.toBytes(content).toByteArray();
        return rlpList(
                item(0x01, 8), // [0] attestedHeader
                item(0x07, 8), // [1] signatureSlot (opaque to the codec)
                item(0x02, 8), // [2] syncAggregate
                rlpList(), // [3] nonSignerProofs
                item(0x03, 8), // [4] finalizedExecution
                item(0x04, 8), // [5] finalizedBranch
                item(0x05, 8), // [6] accountProof
                item(0x06, 8), // [7] storageProof
                rlpBytes(serialized), // [8] bundleContent
                rlpList(item(0x09, 8)), // [9] manifestProof (entry-wrapped placeholder)
                item(0x0A, 8)); // [10] manifestPreimage
    }

    /** A committee-rotation sub-tuple (7 elements) — opaque to the codec; used to prove it is ignored. */
    private static byte[] rotation() {
        return rlpList(
                item(0x11, 8), item(0x12, 8), rlpList(), item(0x13, 8), item(0x14, 8), item(0x15, 8), item(0x16, 8));
    }

    /** Wraps a (pre-encoded) rotations list and delivery tuple into the top-level {@code [rotations, delivery]}. */
    private static Bytes bundle(final byte[] rotationsList, final byte[] deliveryTuple) {
        return Bytes.wrap(rlpList(rotationsList, deliveryTuple));
    }

    private static ClprBundleContent contentWithOneMessage() {
        final ClprMessage message = ClprMessage.newBuilder()
                .messageData(Bytes.wrap(new byte[] {0x11, 0x22}))
                .build();
        final ClprMessagePayload payload =
                ClprMessagePayload.newBuilder().message(message).build();
        final ClprQueueMetadata metadata =
                ClprQueueMetadata.newBuilder().nextMessageId(42L).build();
        return ClprBundleContent.newBuilder()
                .metadata(metadata)
                .messages(List.of(payload))
                .build();
    }

    @Test
    void decodeBundle_extractsContentFromDelivery_steadyState() {
        final ClprBundleContent content = contentWithOneMessage();

        final Bytes b = bundle(rlpList(), delivery(content)); // empty rotations
        final ParsedBundle result = CODEC.decodeBundle(b);

        assertThat(result.metadata().nextMessageId()).isEqualTo(42L);
        assertThat(result.messages()).hasSize(1);
        assertThat(result.messages().getFirst().message().messageData()).isEqualTo(Bytes.wrap(new byte[] {0x11, 0x22}));
        assertThat(result.rawBundleBytes()).isEqualTo(b);
    }

    @Test
    void decodeBundle_ignoresRotationsAndExtractsFromDelivery() {
        final ClprBundleContent content = contentWithOneMessage();

        // Two committee rotations precede the delivery; the codec must skip them and read the delivery.
        final Bytes b = bundle(rlpList(rotation(), rotation()), delivery(content));
        final ParsedBundle result = CODEC.decodeBundle(b);

        assertThat(result.metadata().nextMessageId()).isEqualTo(42L);
        assertThat(result.messages()).hasSize(1);
        assertThat(result.rawBundleBytes()).isEqualTo(b);
    }

    @Test
    void decodeBundle_extractsContentFromDeliveryWithManifestProof() {
        final ClprBundleContent content = contentWithOneMessage();

        final Bytes b = bundle(rlpList(rotation()), deliveryWithManifest(content));
        final ParsedBundle result = CODEC.decodeBundle(b);

        assertThat(result.metadata().nextMessageId()).isEqualTo(42L);
        assertThat(result.messages()).hasSize(1);
        assertThat(result.rawBundleBytes()).isEqualTo(b);
    }

    @Test
    void decodeBundle_rotationOnly_returnsEmptyBundleVerbatim() {
        // A rotation-only catch-up bundle is a single-element top list [rotations] (no delivery item). It
        // carries no messages: the codec returns default metadata and an empty message list, bytes verbatim.
        final Bytes b = Bytes.wrap(rlpList(rlpList(rotation(), rotation())));

        final ParsedBundle result = CODEC.decodeBundle(b);

        assertThat(result.messages()).as("rotation-only bundle has no messages").isEmpty();
        assertThat(result.metadata().nextMessageId())
                .as("default (zero) metadata — the submitter/verifier treat it as authority-only")
                .isEqualTo(0L);
        assertThat(result.rawBundleBytes()).isEqualTo(b);
        assertThat(result.submissionIdentity())
                .as("no structured identity — dedup falls back to exact bytes")
                .isNull();
    }

    @Test
    void parseBundle_rotationOnly_returnsEmptyBundleVerbatim() {
        final Bytes b = Bytes.wrap(rlpList(rlpList(rotation())));

        final ParsedBundle result = CODEC.parseBundle(b, 7L);

        assertThat(result.messages()).isEmpty();
        assertThat(result.rawBundleBytes()).isEqualTo(b);
    }

    @Test
    void decodeBundle_rejectsWrongTopLevelSize() {
        final Bytes bad = Bytes.wrap(rlpList(rlpList(), delivery(contentWithOneMessage()), item(1, 4)));
        assertThatThrownBy(() -> CODEC.decodeBundle(bad))
                .isInstanceOf(IllegalArgumentException.class)
                .hasStackTraceContaining("top-level RLP elements");
    }

    @Test
    void decodeBundle_rejectsWrongDeliverySize() {
        final byte[] badDelivery = rlpList(item(1, 4), item(2, 4), item(3, 4)); // 3 elements
        final Bytes bad = Bytes.wrap(rlpList(rlpList(), badDelivery));
        assertThatThrownBy(() -> CODEC.decodeBundle(bad))
                .isInstanceOf(IllegalArgumentException.class)
                .hasStackTraceContaining("RLP elements in the Ethereum-PoS delivery");
    }

    @Test
    void parseBundle_returnsVerbatimRegardlessOfReceivedMessageId() {
        final ClprQueueMetadata metadata =
                ClprQueueMetadata.newBuilder().nextMessageId(5L).build();
        final ClprBundleContent content =
                ClprBundleContent.newBuilder().metadata(metadata).build();
        final Bytes b = bundle(rlpList(), delivery(content));

        // Read-only format: parseBundle must return the same raw bytes regardless of receivedMessageId.
        final ParsedBundle result = CODEC.parseBundle(b, 3L);
        assertThat(result.rawBundleBytes()).isEqualTo(b);
        assertThat(result.metadata().nextMessageId()).isEqualTo(5L);
    }
}
