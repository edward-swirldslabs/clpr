// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.client;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.cert.CertificateEncodingException;
import java.security.cert.X509Certificate;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Locale;

/**
 * Certificate hashes in the form Hedera publishes as {@code node_cert_hash} (mirror node
 * {@code /api/v1/network/nodes}): the SHA-384 of the certificate in <b>PEM text</b> form, not of its DER
 * bytes. The PEM text is the {@code BEGIN}/{@code END CERTIFICATE} armor around the base64 DER in
 * 64-character lines, each line (including the last) terminated by {@code \n}. It is ASCII, so the UTF-8
 * encoding and NFKD normalization the HAPI definition asks for change nothing.
 */
public final class CertificateHashes {

    /** Number of hex characters in a SHA-384 digest. */
    public static final int HASH_HEX_LENGTH = 96;

    private static final byte[] LINE_SEPARATOR = {'\n'};

    private CertificateHashes() {}

    /**
     * Computes the Hedera-style hash of a certificate.
     *
     * @param certificate the certificate, typically the server's leaf
     * @return the lower-case hex SHA-384 of its PEM encoding, without a {@code 0x} prefix
     * @throws CertificateEncodingException if the certificate cannot be encoded
     */
    public static String pemSha384(final X509Certificate certificate) throws CertificateEncodingException {
        final String pem = "-----BEGIN CERTIFICATE-----\n"
                + Base64.getMimeEncoder(64, LINE_SEPARATOR).encodeToString(certificate.getEncoded())
                + "\n-----END CERTIFICATE-----\n";
        try {
            return HexFormat.of()
                    .formatHex(MessageDigest.getInstance("SHA-384").digest(pem.getBytes(StandardCharsets.UTF_8)));
        } catch (final NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-384 is required by the Java platform", e);
        }
    }

    /**
     * Normalizes a configured hash: trims it, drops an optional {@code 0x} prefix, lower-cases it, and
     * checks that it is a SHA-384 digest in hex.
     *
     * @param hash the configured hash, as published by the mirror node (with {@code 0x}) or bare hex
     * @return the lower-case hex form without prefix
     * @throws IllegalArgumentException if the value is not 96 hex characters
     */
    public static String normalize(final String hash) {
        String normalized = hash == null ? "" : hash.trim().toLowerCase(Locale.ROOT);
        if (normalized.startsWith("0x")) {
            normalized = normalized.substring(2);
        }
        if (normalized.length() != HASH_HEX_LENGTH || !isHex(normalized)) {
            throw new IllegalArgumentException("Invalid certificate hash '" + hash + "': expected a SHA-384 digest as "
                    + HASH_HEX_LENGTH + " hex characters (optionally prefixed with 0x)");
        }
        return normalized;
    }

    private static boolean isHex(final String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.digit(value.charAt(i), 16) < 0) {
                return false;
            }
        }
        return true;
    }
}
