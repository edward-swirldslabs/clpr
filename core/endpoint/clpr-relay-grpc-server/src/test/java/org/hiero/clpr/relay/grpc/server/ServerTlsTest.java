// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.server;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.EncryptedPrivateKeyInfo;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * Pins which PEM private-key encodings {@link ServerTls} loads, because the answer comes from Helidon and is
 * easy to get wrong in documentation: RSA loads as PKCS#8 or PKCS#1, ECDSA only as PKCS#8, and an encrypted key
 * is rejected. cert-manager's default for ECDSA is SEC1 ({@code BEGIN EC PRIVATE KEY}), which is rejected.
 *
 * <p>If a Helidon upgrade changes any of this, a test here fails: update the key-format wording in
 * {@code ServerTls}, {@code docs/configuration.md}, {@code docs/sync-protocol.md},
 * {@code relay-config-example.yaml} and {@code charts/values.yaml} together with it.
 *
 * <p>The PKCS#1 and SEC1 forms are derived from a keytool-generated PKCS#8 key at test time, so no key material
 * is checked in.
 */
class ServerTlsTest {

    private static void load(final TestPki.Material material) {
        new ServerTls(material.certificateChainFile(), material.privateKeyFile()).toHelidonTls();
    }

    @Test
    void ecdsaPkcs8_loads(@TempDir final Path dir) throws Exception {
        final var material = TestPki.generate(dir);

        assertThatCode(() -> load(material)).doesNotThrowAnyException();
    }

    @Test
    void rsaPkcs8_loads(@TempDir final Path dir) throws Exception {
        final var material = TestPki.generateRsa(dir);

        assertThatCode(() -> load(material)).doesNotThrowAnyException();
    }

    @Test
    void rsaPkcs1_loads(@TempDir final Path dir) throws Exception {
        final var material = TestPki.generateRsa(dir);
        final byte[] pkcs1 = innerKey(pkcs8Der(material.privateKeyFile()));
        Files.writeString(material.privateKeyFile(), TestPki.pem("RSA PRIVATE KEY", pkcs1));

        assertThatCode(() -> load(material)).doesNotThrowAnyException();
    }

    @Test
    void ecdsaSec1_isRejectedWithAnActionableMessage(@TempDir final Path dir) throws Exception {
        final var material = TestPki.generate(dir);
        // Only the PEM header decides here: Helidon refuses "EC PRIVATE KEY" before looking at the bytes.
        final byte[] sec1 = innerKey(pkcs8Der(material.privateKeyFile()));
        Files.writeString(material.privateKeyFile(), TestPki.pem("EC PRIVATE KEY", sec1));

        assertThatThrownBy(() -> load(material))
                .isInstanceOf(IllegalStateException.class)
                // Helidon's own wording: if it stops saying this, SEC1 may now load and the docs are stale.
                .hasMessageContaining("PKCS#1 EC private key is not supported")
                .hasMessageContaining("SEC1")
                .hasMessageContaining("openssl pkcs8 -topk8 -nocrypt");
    }

    @Test
    void encryptedPkcs8_isRejected(@TempDir final Path dir) throws Exception {
        final var material = TestPki.generateRsa(dir);
        final byte[] encrypted = encrypt(pkcs8Der(material.privateKeyFile()));
        Files.writeString(material.privateKeyFile(), TestPki.pem("ENCRYPTED PRIVATE KEY", encrypted));

        assertThatThrownBy(() -> load(material))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Failed to load gRPC TLS key material")
                .hasMessageContaining("unencrypted");
    }

    // ── helpers ──────────────────────────────────────────────────────────────────────────────────

    /** The DER inside a {@code BEGIN PRIVATE KEY} PEM file (a PKCS#8 structure). */
    private static byte[] pkcs8Der(final Path keyFile) throws Exception {
        final StringBuilder base64 = new StringBuilder();
        for (final String line : Files.readAllLines(keyFile)) {
            if (!line.startsWith("-----")) {
                base64.append(line.trim());
            }
        }
        return Base64.getDecoder().decode(base64.toString());
    }

    /**
     * The key inside a PKCS#8 wrapper ({@code SEQUENCE { version, AlgorithmIdentifier, OCTET STRING key }}): the
     * PKCS#1 {@code RSAPrivateKey} for an RSA key, the SEC1 {@code ECPrivateKey} for an EC key.
     */
    private static byte[] innerKey(final byte[] pkcs8) {
        final int[] outer = element(pkcs8, 0);
        int position = outer[1];
        position = element(pkcs8, position)[2]; // skip the version INTEGER
        position = element(pkcs8, position)[2]; // skip the AlgorithmIdentifier SEQUENCE
        final int[] key = element(pkcs8, position);
        if (outer[0] != 0x30 || key[0] != 0x04) {
            throw new IllegalStateException("not a PKCS#8 PrivateKeyInfo");
        }
        return Arrays.copyOfRange(pkcs8, key[1], key[2]);
    }

    /** Reads the DER element at {@code position}: {@code {tag, contentStart, contentEnd}}. */
    private static int[] element(final byte[] der, final int position) {
        final int tag = der[position] & 0xff;
        int length = der[position + 1] & 0xff;
        int start = position + 2;
        if (length >= 0x80) {
            final int lengthBytes = length & 0x7f;
            length = 0;
            for (int i = 0; i < lengthBytes; i++) {
                length = (length << 8) | (der[start++] & 0xff);
            }
        }
        return new int[] {tag, start, start + length};
    }

    /** Password-encrypts a PKCS#8 key into the DER of a {@code BEGIN ENCRYPTED PRIVATE KEY} PEM. */
    private static byte[] encrypt(final byte[] pkcs8) throws Exception {
        // A PKCS#12-style PBE the JDK can map to an OID when writing EncryptedPrivateKeyInfo.
        final String algorithm = "PBEWithSHA1AndDESede";
        final var key = SecretKeyFactory.getInstance(algorithm).generateSecret(new PBEKeySpec("secret".toCharArray()));
        final Cipher cipher = Cipher.getInstance(algorithm);
        cipher.init(Cipher.ENCRYPT_MODE, key);
        final byte[] encrypted = cipher.doFinal(pkcs8);
        return new EncryptedPrivateKeyInfo(cipher.getParameters(), encrypted).getEncoded();
    }
}
