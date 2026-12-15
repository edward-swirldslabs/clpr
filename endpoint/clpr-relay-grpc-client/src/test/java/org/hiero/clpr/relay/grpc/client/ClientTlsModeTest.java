// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.client;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;

class ClientTlsModeTest {

    @Test
    void parse_ignoresCaseAndWhitespace() {
        assertThat(ClientTlsMode.parse("plaintext")).isEqualTo(ClientTlsMode.PLAINTEXT);
        assertThat(ClientTlsMode.parse(" Auto ")).isEqualTo(ClientTlsMode.AUTO);
        assertThat(ClientTlsMode.parse("TLS")).isEqualTo(ClientTlsMode.TLS);
    }

    @Test
    void parse_rejectsUnknownValuesAndListsTheValidOnes() {
        assertThatThrownBy(() -> ClientTlsMode.parse("mtls"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("mtls")
                .hasMessageContaining("plaintext")
                .hasMessageContaining("auto")
                .hasMessageContaining("tls");
        assertThatThrownBy(() -> ClientTlsMode.parse(null)).isInstanceOf(IllegalArgumentException.class);
    }
}
