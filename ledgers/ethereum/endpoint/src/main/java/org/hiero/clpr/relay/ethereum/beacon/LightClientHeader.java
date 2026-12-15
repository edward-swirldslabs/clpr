// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum.beacon;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.ArrayList;
import java.util.List;
import org.hiero.clpr.relay.ethereum.ssz.Ssz;

/**
 * A Gloas (EIP-7732 ePBS) {@code LightClientHeader}. Gloas removed the execution payload from the beacon
 * block body, so the header no longer carries an {@code ExecutionPayloadHeader} or a provable execution
 * {@code state_root}; it carries only the execution <b>block hash</b> and the depth-11 SSZ branch proving
 * it under the beacon block {@code bodyRoot} (gindex 2856). A consumer recovers the execution state root
 * from the EVM block header whose keccak equals this block hash.
 *
 * <p>This relay targets Gloas only; pre-Gloas (Capella…Fulu) light-client headers are not supported.
 *
 * @param beacon             the beacon block header
 * @param executionBlockHash the execution-layer block hash committed by the beacon block
 * @param executionBranch    the depth-11 {@code execution_block_hash}-in-body branch (bottom-up siblings)
 */
public record LightClientHeader(BeaconBlockHeader beacon, Bytes executionBlockHash, List<Bytes> executionBranch) {

    public LightClientHeader {
        executionBranch = List.copyOf(executionBranch);
    }

    /** The depth-11 branch as raw node arrays. */
    public byte[][] executionBranchNodes() {
        final List<byte[]> nodes = new ArrayList<>(executionBranch.size());
        for (final Bytes b : executionBranch) {
            nodes.add(b.toByteArray());
        }
        return nodes.toArray(new byte[0][]);
    }

    /**
     * Validates that {@link #executionBranch} folds the execution block hash to the beacon body root at
     * gindex 2856 — the producer-side self-check mirroring the peer verifier's fold.
     */
    public boolean executionBlockHashBranchVerifies() {
        if (executionBranch.size() != Ssz.EXECUTION_BLOCK_HASH_BRANCH_DEPTH_GLOAS) {
            return false;
        }
        return Ssz.verifyBranch(
                executionBlockHash.toByteArray(),
                executionBranchNodes(),
                beacon.bodyRoot().toByteArray(),
                Ssz.EXECUTION_BLOCK_HASH_LEAF_INDEX_GLOAS);
    }
}
