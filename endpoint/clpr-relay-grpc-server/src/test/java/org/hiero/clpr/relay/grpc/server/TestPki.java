// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.server;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Generates a throwaway self-signed EC or RSA certificate for the {@code 127.0.0.1} / {@code localhost} loopback at
 * test time, using the JDK's own {@code keytool}, and writes it in the format the relay expects: a PEM
 * certificate and an unencrypted PKCS#8 PEM private key. Nothing is checked in, so there is no key material in
 * the repository.
 */
final class TestPki {

    private static final char[] PASSWORD = "changeit".toCharArray();
    private static final String ALIAS = "server";

    /**
     * @param certificateChainFile PEM certificate file
     * @param privateKeyFile       PKCS#8 PEM private key file
     * @param certificate          the parsed certificate, for building a client trust store
     */
    record Material(Path certificateChainFile, Path privateKeyFile, X509Certificate certificate) {}

    private TestPki() {}

    /** An EC (P-256) certificate and key. */
    static Material generate(final Path dir) throws Exception {
        return generate(dir, false);
    }

    /** An RSA (2048-bit) certificate and key. */
    static Material generateRsa(final Path dir) throws Exception {
        return generate(dir, true);
    }

    private static Material generate(final Path dir, final boolean rsa) throws Exception {
        final Path keystore = dir.resolve("server.p12");
        final Path keytool = Path.of(System.getProperty("java.home"), "bin", "keytool");
        final var command = new ArrayList<>(List.of(
                keytool.toString(),
                "-genkeypair",
                "-alias",
                ALIAS,
                "-keyalg",
                rsa ? "RSA" : "EC",
                rsa ? "-keysize" : "-groupname",
                rsa ? "2048" : "secp256r1",
                "-sigalg",
                rsa ? "SHA256withRSA" : "SHA256withECDSA",
                "-dname",
                "CN=localhost",
                "-ext",
                "SAN=ip:127.0.0.1,dns:localhost",
                "-validity",
                "2",
                "-storetype",
                "PKCS12",
                "-keystore",
                keystore.toString(),
                "-storepass",
                new String(PASSWORD)));
        final var process =
                new ProcessBuilder(command).redirectErrorStream(true).start();
        final String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        if (!process.waitFor(60, TimeUnit.SECONDS) || process.exitValue() != 0) {
            throw new IOException("keytool failed to generate the test certificate: " + output);
        }

        final KeyStore store = KeyStore.getInstance("PKCS12");
        try (InputStream in = Files.newInputStream(keystore)) {
            store.load(in, PASSWORD);
        }
        final X509Certificate certificate = (X509Certificate) store.getCertificate(ALIAS);
        final PrivateKey key = (PrivateKey) store.getKey(ALIAS, PASSWORD);

        final Path certFile = dir.resolve("server.crt");
        final Path keyFile = dir.resolve("server.key");
        Files.writeString(certFile, pem("CERTIFICATE", certificate.getEncoded()));
        // PrivateKey.getEncoded() is PKCS#8 DER, i.e. the body of a "BEGIN PRIVATE KEY" PEM.
        Files.writeString(keyFile, pem("PRIVATE KEY", key.getEncoded()));
        return new Material(certFile, keyFile, certificate);
    }

    /** PEM-armors {@code der} under {@code BEGIN/END <type>} in 64-character lines. */
    static String pem(final String type, final byte[] der) {
        final String body = Base64.getMimeEncoder(64, "\n".getBytes(StandardCharsets.US_ASCII))
                .encodeToString(der);
        return "-----BEGIN " + type + "-----\n" + body + "\n-----END " + type + "-----\n";
    }
}
