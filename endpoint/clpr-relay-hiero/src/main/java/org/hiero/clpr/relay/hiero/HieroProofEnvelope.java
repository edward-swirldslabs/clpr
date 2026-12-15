// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.hiero;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import org.jspecify.annotations.Nullable;

/**
 * Splits a Hiero {@code HieroProof} version-1 envelope (the compact format the tagged-ID
 * {@code HieroVerifier} accepts) into its parts. The relay never builds or rewrites one — Hiero does —
 * and submits the original bytes verbatim; this is only a strict read so the relay can do its own
 * bookkeeping.
 *
 * <p>Wire shape: field 1 {@code format_version = 1}, then <b>either</b> field 2 (a {@code StateProof},
 * optionally followed by field 3, a provenance chain) <b>or</b> field 3 followed by field 4 (a block
 * witness: an "authority-only" bundle that only advances the trust anchor). Fields appear once each, in
 * ascending order, with nothing trailing. A native {@code StateProof} starts with field 1 as a
 * length-delimited {@code paths} entry (tag {@code 0x0a}), so a leading {@code 0x08} is unambiguous.
 *
 * @param stateProof the inner {@code StateProof}, or {@code null} for an authority-only envelope
 * @param provenanceChain the raw provenance chain (field 3), or {@code null} when absent
 * @param blockWitness the raw block witness (field 4), or {@code null} unless authority-only
 */
record HieroProofEnvelope(
        @Nullable Bytes stateProof,
        @Nullable Bytes provenanceChain,
        @Nullable Bytes blockWitness) {

    private static final int FORMAT_VERSION = 1;
    private static final int TAG_VERSION = 0x08;
    private static final int TAG_STATE_PROOF = 0x12;
    private static final int TAG_PROVENANCE = 0x1a;
    private static final int TAG_WITNESS = 0x22;

    /** Whether these bytes start with the envelope's {@code format_version} tag rather than a native proof. */
    static boolean isEnvelope(final Bytes bytes) {
        return bytes.length() > 0 && (bytes.getByte(0) & 0xff) == TAG_VERSION;
    }

    boolean isAuthorityOnly() {
        return stateProof == null;
    }

    /**
     * @throws IllegalArgumentException if the bytes are not a well-formed version-1 envelope
     */
    static HieroProofEnvelope parse(final Bytes bytes) {
        final long end = bytes.length();
        long pos = 0;
        if (!isEnvelope(bytes)) {
            throw new IllegalArgumentException("Not a HieroProof envelope");
        }
        final long[] version = readVarint(bytes, 1, end);
        if (version[0] != FORMAT_VERSION) {
            throw new IllegalArgumentException("Unsupported HieroProof format_version " + version[0]);
        }
        pos = version[1];

        Bytes stateProof = null;
        Bytes chain = null;
        Bytes witness = null;
        int lastTag = TAG_VERSION;
        while (pos < end) {
            final int tag = bytes.getByte(pos) & 0xff;
            if (tag <= lastTag || (tag != TAG_STATE_PROOF && tag != TAG_PROVENANCE && tag != TAG_WITNESS)) {
                throw new IllegalArgumentException("Unexpected or out-of-order HieroProof field tag " + tag);
            }
            lastTag = tag;
            final long[] len = readVarint(bytes, pos + 1, end);
            final long start = len[1];
            if (len[0] > end - start) {
                throw new IllegalArgumentException("HieroProof field length exceeds the envelope");
            }
            final Bytes value = bytes.slice(start, len[0]);
            pos = start + len[0];
            switch (tag) {
                case TAG_STATE_PROOF -> stateProof = value;
                case TAG_PROVENANCE -> chain = value;
                default -> witness = value;
            }
        }

        final boolean stateForm = stateProof != null && witness == null;
        final boolean witnessForm = stateProof == null && chain != null && witness != null;
        if (!stateForm && !witnessForm) {
            throw new IllegalArgumentException(
                    "HieroProof must carry a state proof (optionally with a provenance chain) or a chain with a block witness");
        }
        return new HieroProofEnvelope(stateProof, chain, witness);
    }

    /** Returns {@code {value, nextPosition}}. */
    private static long[] readVarint(final Bytes bytes, final long from, final long end) {
        long value = 0;
        long pos = from;
        for (int shift = 0; shift < 63; shift += 7) {
            if (pos >= end) {
                throw new IllegalArgumentException("Truncated varint in HieroProof");
            }
            final int b = bytes.getByte(pos++) & 0xff;
            value |= (long) (b & 0x7f) << shift;
            if ((b & 0x80) == 0) {
                return new long[] {value, pos};
            }
        }
        throw new IllegalArgumentException("Overlong varint in HieroProof");
    }
}
