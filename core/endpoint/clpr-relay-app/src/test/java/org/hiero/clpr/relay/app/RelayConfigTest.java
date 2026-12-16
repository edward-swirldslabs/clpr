// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.app;

import static org.assertj.core.api.Assertions.assertThat;

import org.hiero.clpr.relay.qbft.QbftBundleLimits;
import org.junit.jupiter.api.Test;

class RelayConfigTest {

    // Distinct values for every field, so a swap of the adjacent int limits changes the result.

    @Test
    void qbftConfigMapsEachFieldToItsOwnLimit() {
        final var config = new RelayConfig.QbftConfig(7, 3, 65_536L);

        assertThat(config.limits()).isEqualTo(new QbftBundleLimits(7, 3, 65_536L));
    }

    @Test
    void qbftContractModeConfigMapsEachFieldToItsOwnLimit() {
        final var config = new RelayConfig.QbftContractModeConfig(
                "0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead", "0x02", 7, 3, 65_536L);

        assertThat(config.limits()).isEqualTo(new QbftBundleLimits(7, 3, 65_536L));
    }
}
