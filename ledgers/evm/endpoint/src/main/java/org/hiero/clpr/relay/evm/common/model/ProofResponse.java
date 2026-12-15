// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.evm.common.model;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.List;

/**
 * An {@code eth_getProof} result.
 *
 * @param storageHash the account's storage trie root, or {@link Bytes#EMPTY} when the node did not report
 *     it (a caller that needs the root must treat that as unknown)
 */
public record ProofResponse(List<Bytes> accountProof, List<StorageProofEntry> storageProof, Bytes storageHash) {

    /** A response with no reported storage root. */
    public ProofResponse(final List<Bytes> accountProof, final List<StorageProofEntry> storageProof) {
        this(accountProof, storageProof, Bytes.EMPTY);
    }

    public record StorageProofEntry(Bytes key, Bytes value, List<Bytes> proof) {}
}
