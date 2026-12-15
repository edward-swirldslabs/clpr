// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum.beacon;

import static org.assertj.core.api.Assertions.assertThat;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.ArrayList;
import java.util.List;
import org.hiero.clpr.relay.ethereum.ssz.Ssz;
import org.junit.jupiter.api.Test;

class LightClientHeaderTest {

    private static Bytes det(final int len, final int seed) {
        final byte[] b = new byte[len];
        for (int i = 0; i < len; i++) {
            b[i] = (byte) (seed + i * 31);
        }
        return Bytes.wrap(b);
    }

    @Test
    void executionBlockHashBranch_foldsToBodyRoot() {
        // A depth-11 block-hash branch (gindex 2856) with arbitrary siblings; derive the bodyRoot it folds to.
        final Bytes executionBlockHash = det(32, 0x55);
        final byte[][] branch = new byte[Ssz.EXECUTION_BLOCK_HASH_BRANCH_DEPTH_GLOAS][];
        final List<Bytes> executionBranch = new ArrayList<>();
        for (int i = 0; i < Ssz.EXECUTION_BLOCK_HASH_BRANCH_DEPTH_GLOAS; i++) {
            final Bytes sib = det(32, 0x60 + i);
            branch[i] = sib.toByteArray();
            executionBranch.add(sib);
        }
        final byte[] bodyRoot =
                Ssz.branchRoot(executionBlockHash.toByteArray(), branch, Ssz.EXECUTION_BLOCK_HASH_LEAF_INDEX_GLOAS);
        final BeaconBlockHeader beacon =
                new BeaconBlockHeader(200L, 9L, det(32, 0x71), det(32, 0x72), Bytes.wrap(bodyRoot));

        final LightClientHeader header = new LightClientHeader(beacon, executionBlockHash, executionBranch);
        assertThat(header.executionBranchNodes()).hasDimensions(Ssz.EXECUTION_BLOCK_HASH_BRANCH_DEPTH_GLOAS, 32);
        assertThat(header.executionBlockHashBranchVerifies())
                .as("depth-11 branch must fold the execution block hash to the beacon bodyRoot")
                .isTrue();
    }

    @Test
    void tamperedBodyRoot_failsSelfCheck() {
        final Bytes executionBlockHash = det(32, 0x55);
        final List<Bytes> executionBranch = new ArrayList<>();
        for (int i = 0; i < Ssz.EXECUTION_BLOCK_HASH_BRANCH_DEPTH_GLOAS; i++) {
            executionBranch.add(det(32, 0x60 + i));
        }
        final BeaconBlockHeader beacon =
                new BeaconBlockHeader(200L, 9L, det(32, 0x71), det(32, 0x72), det(32, 0x99)); // wrong bodyRoot
        final LightClientHeader header = new LightClientHeader(beacon, executionBlockHash, executionBranch);
        assertThat(header.executionBlockHashBranchVerifies()).isFalse();
    }

    @Test
    void wrongBranchDepth_failsSelfCheck() {
        final Bytes executionBlockHash = det(32, 0x55);
        final List<Bytes> tooShort = List.of(det(32, 0x60), det(32, 0x61)); // not depth 11
        final BeaconBlockHeader beacon = new BeaconBlockHeader(200L, 9L, det(32, 0x71), det(32, 0x72), det(32, 0x73));
        final LightClientHeader header = new LightClientHeader(beacon, executionBlockHash, tooShort);
        assertThat(header.executionBlockHashBranchVerifies()).isFalse();
    }
}
