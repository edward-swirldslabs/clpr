// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.hiero;

import com.hedera.pbj.runtime.ParseException;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import org.hiero.clpr.hiero.ClprBundleIdentityView;
import org.hiero.clpr.relay.core.Secp256k1Utils;
import org.jspecify.annotations.Nullable;

/** Identifies repeated Hiero state snapshots without mistaking a changed payload for a duplicate. */
final class HieroBundleIdentity {
    // TSSVerifier's supported block signatures: hints VK || hints signature || Schnorr/WRAPS proof.
    // The 1096-byte VK identifies the authority. The signature/proof changes for every signed block.
    private static final int HINTS_VK_BYTES = 1096;
    private static final int SCHNORR_SIGNATURE_BYTES = 2920;
    private static final int WRAPS_SIGNATURE_BYTES = 3432;
    // HieroProof v1 (tagged-ID verifier): compact VK || signature, and the node's native WRAPS-bearing form.
    private static final int COMPACT_SIGNATURE_BYTES = 2344;
    private static final int NATIVE_WRAPS_SIGNATURE_BYTES = 13_712;

    private HieroBundleIdentity() {}

    /**
     * Unknown signature formats retain exact-byte deduplication. All state and block leaves are
     * included verbatim, not just decoded counters/messages: omitted or changed configuration,
     * manifest, recovery and trust information must never collide with an earlier request.
     * This identity does not authenticate anything and is retained only until submission finishes.
     */
    static @Nullable Bytes of(final Bytes proofBytes) throws ParseException {
        if (!HieroProofEnvelope.isEnvelope(proofBytes)) {
            return ofStateProof(proofBytes, null);
        }
        final HieroProofEnvelope envelope = HieroProofEnvelope.parse(proofBytes);
        if (envelope.isAuthorityOnly()) {
            // An authority-only bundle's only progress is the anchor it moves to, fixed by its chain and
            // witness. Equal chain + witness is the same advance regardless of how it was framed. The
            // submitter uses this only while a copy is queued or in flight; a repeat arriving after the
            // first has landed is rejected by the send-time preview (InvalidAuthorityOnlyResult).
            final var identity = new ByteArrayOutputStream();
            identity.write(6);
            write(identity, envelope.provenanceChain().toByteArray());
            write(identity, envelope.blockWitness().toByteArray());
            return Bytes.wrap(Secp256k1Utils.keccak256(identity.toByteArray()));
        }
        return ofStateProof(envelope.stateProof(), envelope.provenanceChain());
    }

    private static @Nullable Bytes ofStateProof(final Bytes stateProofBytes, final @Nullable Bytes provenanceChain)
            throws ParseException {
        final var proof = ClprBundleIdentityView.PROTOBUF.parse(stateProofBytes);
        if (!proof.hasSignedBlockProof()) {
            return null;
        }
        final Bytes signature = proof.signedBlockProofOrThrow().blockSignature();
        if (signature.length() != SCHNORR_SIGNATURE_BYTES
                && signature.length() != WRAPS_SIGNATURE_BYTES
                && signature.length() != COMPACT_SIGNATURE_BYTES
                && signature.length() != NATIVE_WRAPS_SIGNATURE_BYTES) {
            return null;
        }
        final var identity = new ByteArrayOutputStream();
        if (provenanceChain != null) {
            // The chain moves the anchor, so a snapshot with a different chain is different progress.
            identity.write(7);
            write(identity, provenanceChain.toByteArray());
        }
        // Keep the signature scheme as well as its key; moving between schemes can repair a proof.
        write(
                identity,
                ByteBuffer.allocate(Integer.BYTES)
                        .putInt((int) signature.length())
                        .array());
        write(identity, signature.slice(0, HINTS_VK_BYTES).toByteArray());
        boolean hasState = false;
        for (final var path : proof.paths()) {
            if (path.stateItemLeaf().length() > 0) {
                identity.write(4);
                write(identity, path.stateItemLeaf().toByteArray());
                hasState = true;
            }
            if (path.blockItemLeaf().length() > 0) {
                identity.write(5);
                write(identity, path.blockItemLeaf().toByteArray());
            }
        }
        return hasState ? Bytes.wrap(Secp256k1Utils.keccak256(identity.toByteArray())) : null;
    }

    private static void write(final ByteArrayOutputStream out, final byte[] value) {
        out.writeBytes(ByteBuffer.allocate(Integer.BYTES).putInt(value.length).array());
        out.writeBytes(value);
    }
}
