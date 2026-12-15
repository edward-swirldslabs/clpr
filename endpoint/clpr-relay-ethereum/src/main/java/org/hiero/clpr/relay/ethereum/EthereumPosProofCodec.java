// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.List;
import org.hiero.clpr.ClprBundleContent;
import org.hiero.clpr.ClprQueueMetadata;
import org.hiero.clpr.relay.core.BundlePayloadCodec;
import org.hiero.clpr.relay.core.ParsedBundle;
import org.hiero.clpr.relay.evm.common.RlpReader;
import org.jspecify.annotations.Nullable;

/**
 * Handles the Ethereum-PoS proof format produced by {@link EthereumPosBundleConstructor}: a top-level
 * RLP list of two items {@code [rotations, delivery]}, or a single item {@code [rotations]} for a
 * rotation-only catch-up bundle (no delivery, hence no messages).
 *
 * <ul>
 *   <li>{@code rotations} — an ordered RLP list of committee-rotation steps (empty in steady state), each
 *       advancing the peer's trusted sync committee by one period.</li>
 *   <li>{@code delivery} — the message/state step verified against the post-rotation committee: a fixed list
 *       of {@value #DELIVERY_SIZE} items
 *       {@code [attestedHeader, signatureSlot, syncAggregate, nonSignerProofs, finalizedExecution,
 *       finalizedBranch, accountProof, storageProof, rlp(ClprBundleContent), manifestProof, manifestPreimage]}.
 *       The last two
 *       are empty placeholders ({@code 0xc0}, {@code 0x80}) when no endpoint-manifest proof is attached — the
 *       field count is always {@value #DELIVERY_SIZE}, matching the on-chain verifier.</li>
 * </ul>
 *
 * <p>This codec <b>parses</b> the bundle — it extracts the queue metadata and messages from the embedded
 * {@link ClprBundleContent} carried in {@code delivery} (index {@value #DELIVERY_BUNDLE_CONTENT_INDEX})
 * and passes the raw proof bytes through unchanged for on-chain submission. The {@code rotations} list is
 * opaque to it (no messages live there). It performs <b>no</b> cryptographic verification: the BLS
 * sync-committee signatures, the SSZ branches, and the Merkle-Patricia account/storage proofs are
 * validated by the peer's verifier during submission.
 *
 * <p>Read-only format: the SSZ proofs are anchored to specific beacon blocks; re-encoding with a trimmed
 * message set would require re-fetching proofs from the beacon node, which this module does not have
 * access to. {@link #parseBundle} therefore returns the original bytes verbatim, leaving already-received
 * messages for the on-chain replay guard.
 */
public final class EthereumPosProofCodec implements BundlePayloadCodec {

    /** The top-level tuple is {@code [rotations, delivery]}, or {@code [rotations]} for a rotation-only bundle. */
    private static final int TOP_LEVEL_SIZE = 2;
    /** Top-level size of a rotation-only catch-up bundle: {@code [rotations]} with the delivery item omitted. */
    private static final int ROTATION_ONLY_TOP_LEVEL_SIZE = 1;
    /** Index of the {@code delivery} sub-tuple within the top-level list. */
    private static final int DELIVERY_INDEX = 1;
    /** Fixed number of RLP elements in the {@code delivery} sub-tuple (manifest pair empty when unused). */
    private static final int DELIVERY_SIZE = 11;
    /** Index of the RLP-wrapped {@link ClprBundleContent} within the {@code delivery} sub-tuple. */
    private static final int DELIVERY_BUNDLE_CONTENT_INDEX = 8;

    @Override
    public ParsedBundle decodeBundle(final Bytes proofBytes) {
        // A rotation-only catch-up bundle carries no delivery and therefore no messages: it advances the
        // peer's trusted committee window only. Represent it as an empty parsed bundle (default metadata, no
        // messages) with the proof bytes passed through verbatim; dedup falls back to exact-byte identity.
        final ClprBundleContent content = extractBundleContent(proofBytes);
        if (content == null) {
            return new ParsedBundle(ClprQueueMetadata.DEFAULT, List.of(), proofBytes);
        }
        return new ParsedBundle(content.metadata(), content.messages(), proofBytes);
    }

    @Override
    public ParsedBundle parseBundle(final Bytes proofBytes, final long receivedMessageId) {
        // Read-only format: SSZ proofs are anchored to specific beacon blocks and cannot be re-encoded
        // client-side. Return the bundle verbatim; the on-chain replay guard handles already-received
        // messages.
        return decodeBundle(proofBytes);
    }

    /** @return the embedded bundle content, or {@code null} for a rotation-only bundle (no delivery). */
    private static @Nullable ClprBundleContent extractBundleContent(final Bytes proofBytes) {
        try {
            final List<Bytes> top = RlpReader.splitList(proofBytes);
            if (top.size() == ROTATION_ONLY_TOP_LEVEL_SIZE) {
                return null;
            }
            if (top.size() != TOP_LEVEL_SIZE) {
                throw new IllegalArgumentException("expected " + TOP_LEVEL_SIZE + " (or "
                        + ROTATION_ONLY_TOP_LEVEL_SIZE + " for a rotation-only bundle)"
                        + " top-level RLP elements in Ethereum-PoS bundle, got " + top.size());
            }
            final List<Bytes> delivery = RlpReader.splitList(top.get(DELIVERY_INDEX));
            if (delivery.size() != DELIVERY_SIZE) {
                throw new IllegalArgumentException("expected " + DELIVERY_SIZE
                        + " RLP elements in the Ethereum-PoS delivery, got " + delivery.size());
            }
            final Bytes contentBytes = RlpReader.bytesValue(delivery.get(DELIVERY_BUNDLE_CONTENT_INDEX));
            return ClprBundleContent.PROTOBUF.parse(contentBytes);
        } catch (final Exception e) {
            throw new IllegalArgumentException("Failed to parse Ethereum-PoS bundle proof", e);
        }
    }
}
