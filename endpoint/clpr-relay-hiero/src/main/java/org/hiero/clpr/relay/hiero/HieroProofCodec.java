// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.hiero;

import com.hedera.pbj.runtime.ParseException;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.ArrayList;
import java.util.List;
import org.hiero.clpr.ClprMessagePayload;
import org.hiero.clpr.ClprQueueMetadata;
import org.hiero.clpr.hiero.ClprChannelView;
import org.hiero.clpr.hiero.ClprMerklePathView;
import org.hiero.clpr.hiero.ClprStateProofView;
import org.hiero.clpr.hiero.ClprStateValueView;
import org.hiero.clpr.relay.core.BundlePayloadCodec;
import org.hiero.clpr.relay.core.ParsedBundle;

/**
 * Handles the Hiero proof format: a serialised {@code com.hedera.hapi.block.stream.StateProof}, as
 * produced by a Hiero consensus node's CLPR sync responder ({@code ClprStateProofManager}).
 *
 * <p>The spec leaves {@code bundle_payload} opaque ("format is verifier-specific"); a Hiero node emits
 * its native block-stream {@code StateProof} — a list of Merkle paths from the signed block root to each
 * proven leaf, plus a TSS block signature. This handler performs <b>no</b> cryptographic verification
 * (that is the on-chain verifier contract's job). It extracts the two leaf kinds the relay needs: the
 * {@code ClprChannel} leaf (from which the queue metadata is reconstructed) and each
 * {@code ClprMessageValue} leaf (whose payloads form the bundle's message list).
 *
 * <p>A tagged-ID channel (see {@code ClprBundleRequest.current_trust_anchor_id}) instead receives a
 * {@code HieroProof} version-1 envelope built by the Hiero node: a compact-signature {@code StateProof}
 * (optionally with a provenance chain), or a chain plus block witness that only advances the trust anchor
 * ({@link HieroProofEnvelope}). Envelopes are detected by their leading {@code 0x08} tag. Either way the
 * relay reads what it needs and submits the received bytes unchanged.
 *
 * <p>Decoding goes through {@link ClprStateProofView} — a minimal generated "lens" that declares only
 * the subset of the {@code StateProof} tree we traverse. PBJ parses non-strict by default, so every
 * other field (the TSS proof, sibling hashes, the other {@code StateValue} variants, …) is skipped
 * rather than fatal, keeping the decode tolerant of Hiero-side schema growth while staying fully
 * type-safe.
 */
public final class HieroProofCodec implements BundlePayloadCodec {
    /** Maximum Merkle paths a Hiero compact bundle carries; the compact verifier's decoder arrays hold 64. */
    public static final int MAX_COMPACT_PATHS = 64;

    private static final int COMPACT_ANCHOR_ID_LENGTH = 33;
    private static final byte COMPACT_ANCHOR_TAG = 0x01;

    /**
     * Whether a channel's stored trust anchor ID is the compact Hiero verifier's {@code 0x01 || keccak256(hintsVk)},
     * which makes the Hiero peer reply with a {@code HieroProof} envelope instead of a native proof.
     */
    public static boolean isCompactAnchorId(final Bytes trustAnchorId) {
        return trustAnchorId.length() == COMPACT_ANCHOR_ID_LENGTH && trustAnchorId.getByte(0) == COMPACT_ANCHOR_TAG;
    }

    /** Whether the bytes are a {@code HieroProof} envelope (as opposed to a bare native {@code StateProof}). */
    public static boolean isEnvelope(final Bytes proofBytes) {
        return HieroProofEnvelope.isEnvelope(proofBytes);
    }

    @Override
    public ParsedBundle decodeBundle(final Bytes proofBytes) {
        try {
            return decode(proofBytes);
        } catch (final Exception e) {
            throw new IllegalArgumentException("Failed to parse Hiero bundle proof", e);
        }
    }

    @Override
    public ParsedBundle parseBundle(final Bytes proofBytes, final long receivedMessageId) {
        // Read-only format: dropping already-received messages would mean removing ClprMessageValue leaf
        // paths and re-serialising the block-stream StateProof, but this module decodes through the
        // read-only ClprStateProofView lens and does not depend on the full StateProof type. So the
        // bundle is returned unchanged; already-received messages are left for the on-chain replay guard.
        return decodeBundle(proofBytes);
    }

    private static ParsedBundle decode(final Bytes proofBytes) throws ParseException {
        if (!HieroProofEnvelope.isEnvelope(proofBytes)) {
            // Native block-stream StateProof (WRAPS-bearing signature): an empty or untagged trust anchor
            // ID selects this path on the Hiero side.
            return decodeStateProof(proofBytes, proofBytes);
        }
        final HieroProofEnvelope envelope = HieroProofEnvelope.parse(proofBytes);
        if (envelope.isAuthorityOnly()) {
            // Chain + block witness only: it advances the verifier's trust anchor and carries no channel
            // leaf, messages or queue metadata, so nothing about the message cursor changes. The default
            // metadata is status PENDING, which the submitter's empty-initial-state skip (ACTIVE only)
            // does not drop; the original envelope is submitted verbatim.
            return new ParsedBundle(
                    ClprQueueMetadata.DEFAULT, List.of(), proofBytes, HieroBundleIdentity.of(proofBytes));
        }
        // A state-proof envelope: read messages/metadata from the inner StateProof, but keep the whole
        // envelope (including any provenance chain) as the bytes to submit.
        return decodeStateProof(envelope.stateProof(), proofBytes);
    }

    private static ParsedBundle decodeStateProof(final Bytes stateProofBytes, final Bytes submittedBytes)
            throws ParseException {
        // Non-strict parse (PBJ default): fields the view doesn't declare — the TSS signed_block_proof,
        // sibling hashes, StateItem.key, the other StateValue variants — are skipped, not fatal.
        final ClprStateProofView view = ClprStateProofView.PROTOBUF.parse(stateProofBytes);

        ClprChannelView channel = null;
        final List<ClprMessagePayload> messages = new ArrayList<>();
        for (final ClprMerklePathView path : view.paths()) {
            if (!path.hasStateItemLeaf() || !path.stateItemLeaf().hasValue()) {
                continue;
            }
            final ClprStateValueView value = path.stateItemLeaf().value();
            if (value.hasClprChannel()) {
                channel = value.clprChannel();
            } else if (value.hasClprMessageValue()) {
                messages.add(value.clprMessageValue().payload());
            }
        }

        if (channel == null) {
            throw new IllegalArgumentException("Hiero StateProof contained no CLPR channel leaf");
        }

        // nextMessageId is "one past the last message in THIS bundle": the responder includes messages
        // starting at ackedMessageId + 1, so the bundle frontier is acked + 1 + (messages included).
        final ClprQueueMetadata metadata = ClprQueueMetadata.newBuilder()
                .nextMessageId(channel.ackedMessageId() + 1L + messages.size())
                .sentRunningHash(channel.sentRunningHash())
                .receivedMessageId(channel.receivedMessageId())
                .receivedRunningHash(channel.receivedRunningHash())
                .status(channel.status())
                .trustAnchorId(channel.trustAnchorId())
                // The version of THIS endpoint's manifest the Hiero peer holds (from its channel
                // leaf). Carrying it into the parsed metadata lets ClprSyncHandler record it, so our
                // outbound QBFT constructor stops re-attaching the manifest proof once the peer is
                // current (spec §4.2 Step 1b). Omitting it pins the recorded version at 0 for every
                // Hiero peer — read as "peer always behind" — and re-sends the proof on every bundle.
                .endpointManifestVersion(channel.endpointManifestVersion())
                .build();
        return new ParsedBundle(
                metadata, List.copyOf(messages), submittedBytes, HieroBundleIdentity.of(submittedBytes));
    }
}
