// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;

class QbftBundleLimitsTest {

    @Test
    void keepsEachLimitUnderItsOwnName() {
        final var limits = new QbftBundleLimits(7, 3, 65_536L);

        assertThat(limits.maxMessagesPerBundle()).isEqualTo(7);
        assertThat(limits.maxHopsPerBundle()).isEqualTo(3);
        assertThat(limits.maxBundleSize()).isEqualTo(65_536L);
    }

    @Test
    void rejectsNonPositiveLimitsNamingTheOffendingOne() {
        assertThatThrownBy(() -> new QbftBundleLimits(0, 1, 1))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("maxMessagesPerBundle");
        assertThatThrownBy(() -> new QbftBundleLimits(1, 0, 1))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("maxHopsPerBundle");
        assertThatThrownBy(() -> new QbftBundleLimits(1, 1, 0))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("maxBundleSize");
    }
}
