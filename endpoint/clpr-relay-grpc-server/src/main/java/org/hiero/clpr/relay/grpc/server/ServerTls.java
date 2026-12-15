// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.server;

import io.helidon.common.configurable.Resource;
import io.helidon.common.pki.Keys;
import io.helidon.common.tls.Tls;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Objects;

/**
 * Key material for serving the gRPC port over TLS: the certificate chain the server presents and the
 * matching private key.
 *
 * <p>TLS is server-authenticated only. Clients are not asked for a certificate, because bundle
 * integrity and authenticity come from the state proofs the receiving ledger verifies, not from the
 * transport; TLS provides confidentiality.
 *
 * <p>Both files are PEM: an X.509 certificate chain with the leaf first, and an <b>unencrypted</b> private
 * key matching the leaf certificate. Helidon accepts these private-key encodings (pinned by
 * {@code ServerTlsTest}):
 *
 * <ul>
 *   <li>RSA, PKCS#8 ({@code -----BEGIN PRIVATE KEY-----}) or PKCS#1 ({@code -----BEGIN RSA PRIVATE KEY-----});</li>
 *   <li>ECDSA, PKCS#8 ({@code -----BEGIN PRIVATE KEY-----}).</li>
 * </ul>
 *
 * ECDSA keys in SEC1 form ({@code -----BEGIN EC PRIVATE KEY-----}) are <b>rejected</b>, as are encrypted keys.
 * Convert with {@code openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.p8.pem}. cert-manager writes SEC1 for
 * ECDSA unless the {@code Certificate} sets {@code privateKey.encoding: PKCS8}.
 *
 * @param certificateChainFile PEM certificate chain, leaf first
 * @param privateKeyFile       unencrypted PEM private key matching the leaf certificate: RSA (PKCS#1 or PKCS#8)
 *                             or ECDSA (PKCS#8)
 */
public record ServerTls(Path certificateChainFile, Path privateKeyFile) {

    public ServerTls {
        Objects.requireNonNull(certificateChainFile, "certificateChainFile");
        Objects.requireNonNull(privateKeyFile, "privateKeyFile");
    }

    /**
     * Loads the key material and builds the Helidon {@link Tls} the listener uses. Called when the server
     * is constructed so a missing or malformed file fails before the relay accepts traffic.
     *
     * @return the server-side TLS configuration (no client authentication)
     * @throws IllegalStateException if a file is missing, unreadable, or not valid PEM key material
     */
    Tls toHelidonTls() {
        requireReadable("certificate chain", certificateChainFile);
        requireReadable("private key", privateKeyFile);
        try {
            final Keys keys = Keys.builder()
                    .pem(pem ->
                            pem.key(Resource.create(privateKeyFile)).certChain(Resource.create(certificateChainFile)))
                    .build();
            // privateKey(Keys)/privateKeyCertChain(Keys) pull the key and the chain out of the PEM keys.
            return Tls.builder().privateKey(keys).privateKeyCertChain(keys).build();
        } catch (final RuntimeException e) {
            throw new IllegalStateException(
                    "Failed to load gRPC TLS key material (certificate chain "
                            + certificateChainFile + ", private key " + privateKeyFile + "): " + e.getMessage()
                            + ". Expected a PEM certificate chain and an unencrypted PEM private key: RSA (PKCS#1 or"
                            + " PKCS#8) or ECDSA (PKCS#8; SEC1 'BEGIN EC PRIVATE KEY' is not supported). Convert with:"
                            + " openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.p8.pem",
                    e);
        }
    }

    private static void requireReadable(final String what, final Path file) {
        if (!Files.isRegularFile(file) || !Files.isReadable(file)) {
            throw new IllegalStateException(
                    "gRPC TLS " + what + " file is not a readable file: " + file.toAbsolutePath());
        }
    }
}
