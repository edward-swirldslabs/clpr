// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.client;

import java.util.Arrays;
import java.util.Locale;

/**
 * How {@link ClprEndpointClient} reaches peer endpoints. A gRPC channel is either plaintext or TLS, so
 * the transport has to be decided before the first byte is sent; the peer manifest does not say which a
 * peer speaks, so {@link #AUTO} finds out by trying.
 */
public enum ClientTlsMode {

    /** Always dial plaintext. Never negotiates TLS. This is the default. */
    PLAINTEXT,

    /**
     * Dial TLS first; if the peer turns out not to speak TLS, retry in plaintext and remember the answer.
     * A peer that has answered over TLS is never downgraded afterwards. A failed certificate check, a
     * refused connection or a timeout never falls back to plaintext.
     */
    AUTO,

    /** Always dial TLS. A peer that does not speak TLS is unreachable; there is no plaintext fallback. */
    TLS;

    /**
     * Parses a configuration value, ignoring case and surrounding whitespace.
     *
     * @param value {@code plaintext}, {@code auto} or {@code tls}
     * @return the matching mode
     * @throws IllegalArgumentException if the value is not one of the modes
     */
    public static ClientTlsMode parse(final String value) {
        final String normalized = value == null ? "" : value.trim().toUpperCase(Locale.ROOT);
        for (final ClientTlsMode mode : values()) {
            if (mode.name().equals(normalized)) {
                return mode;
            }
        }
        throw new IllegalArgumentException("Unknown client TLS mode '" + value + "'; expected one of "
                + Arrays.stream(values())
                        .map(m -> m.name().toLowerCase(Locale.ROOT))
                        .toList());
    }
}
