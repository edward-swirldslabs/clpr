// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum.beacon;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class SyncCommitteeTest {

    private static Bytes pubkey(final int seed) {
        final byte[] b = new byte[48]; // compressed BLS12-381 G1
        for (int i = 0; i < b.length; i++) {
            b[i] = (byte) (seed + i);
        }
        return Bytes.wrap(b);
    }

    private static List<Bytes> pubkeys(final int n) {
        final List<Bytes> keys = new ArrayList<>(n);
        for (int i = 0; i < n; i++) {
            keys.add(pubkey(i + 1));
        }
        return keys;
    }

    @Test
    void rejectsNonPowerOfTwoSize() {
        assertThatThrownBy(() -> new SyncCommittee(pubkeys(3), pubkey(99)))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("power of two")
                .hasMessageContaining("3");
    }

    @Test
    void rejectsEmptyCommittee() {
        assertThatThrownBy(() -> new SyncCommittee(List.of(), pubkey(99)))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("power of two");
    }

    @Test
    void acceptsMinimalPresetSize() {
        final SyncCommittee c = new SyncCommittee(pubkeys(32), pubkey(99));
        assertThat(c.pubkeys()).hasSize(32);
        assertThat(c.pubkeysRoot().toByteArray()).hasSize(32);
        assertThat(c.hashTreeRoot().toByteArray()).hasSize(32);
    }

    @Test
    void pubkeysRootIsDeterministicAndKeyDependent() {
        final Bytes a = new SyncCommittee(pubkeys(4), pubkey(99)).pubkeysRoot();
        final Bytes b = new SyncCommittee(pubkeys(4), pubkey(99)).pubkeysRoot();
        assertThat(a).as("same keys merkleize to the same root").isEqualTo(b);

        final List<Bytes> tampered = new ArrayList<>(pubkeys(4));
        tampered.set(2, pubkey(1000)); // flip one member
        assertThat(new SyncCommittee(tampered, pubkey(99)).pubkeysRoot())
                .as("changing a member changes the pubkeys root")
                .isNotEqualTo(a);
    }

    @Test
    void differentPresetSizesProduceDifferentRoots() {
        // The vector length is part of the SSZ merkleization, so 4 vs 32 keys never collide even if the
        // leading keys match — a guard that the size is actually threaded through, not hard-coded.
        assertThat(new SyncCommittee(pubkeys(4), pubkey(99)).pubkeysRoot())
                .isNotEqualTo(new SyncCommittee(pubkeys(32), pubkey(99)).pubkeysRoot());
    }

    @Test
    void hashTreeRootDependsOnAggregate() {
        assertThat(new SyncCommittee(pubkeys(4), pubkey(1)).hashTreeRoot())
                .isNotEqualTo(new SyncCommittee(pubkeys(4), pubkey(2)).hashTreeRoot());
    }
}
