// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.client;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.HexFormat;
import org.junit.jupiter.api.Test;

class CertificateHashesTest {

    /**
     * Hedera mainnet node 0.0.3's TLS certificate as it serves it on port 50212 (public data, valid until
     * 2295). Its {@code node_cert_hash} from the mirror node
     * ({@code /api/v1/network/nodes}, fetched 2026-11-12) is {@link #MIRROR_NODE_HASH}.
     */
    static final String MAINNET_NODE_3_PEM = """
            -----BEGIN CERTIFICATE-----
            MIICnjCCAiWgAwIBAgIUZWoT9TlgbZy+syLbqZhO5++1cVgwCgYIKoZIzj0EAwMw
            gYQxCzAJBgNVBAYTAlVTMQswCQYDVQQIDAJUWDETMBEGA1UEBwwKUmljaGFyZHNv
            bjEPMA0GA1UECgwGSGVkZXJhMQ8wDQYDVQQLDAZIZWRlcmExEDAOBgNVBAMMBzAw
            MDAwMDAxHzAdBgkqhkiG9w0BCQEWEGFkbWluQGhlZGVyYS5jb20wIBcNMjEwODIz
            MjI0MjQ3WhgPMjI5NTA2MDcyMjQyNDdaMIGEMQswCQYDVQQGEwJVUzELMAkGA1UE
            CAwCVFgxEzARBgNVBAcMClJpY2hhcmRzb24xDzANBgNVBAoMBkhlZGVyYTEPMA0G
            A1UECwwGSGVkZXJhMRAwDgYDVQQDDAcwMDAwMDAwMR8wHQYJKoZIhvcNAQkBFhBh
            ZG1pbkBoZWRlcmEuY29tMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE8NhDGK/dgWvD
            RHEJ8af7CBDdhvujH5XIrLen33GTLY8DbJwJW2jdsLGx3+DRVVmeNQZxCbcGj0e2
            IyypkG6s0mtnmeymD8mI3JU8m1aZiuIptZSH3Bw1BNn2hKU4x42co1QwUjAPBgNV
            HREECDAGhwR/AAABMAsGA1UdDwQEAwIEsDATBgNVHSUEDDAKBggrBgEFBQcDATAd
            BgNVHQ4EFgQUbYGliiNtMkGaroQxXWCl+kYHDBwwCgYIKoZIzj0EAwMDZwAwZAIw
            ImTOEYu0y73Ggt4NAjFFsN2sV7CsEL3NoJqJ7MZ6U+b3Ax1hnc1eE0oei6xH4VNF
            AjBB4iZNvAn6Esiu4k+JPlYuMesplgMv33fU5GsfvLIovN8pOJDe0c+CUmsnfGbP
            OsQ=
            -----END CERTIFICATE-----
            """;

    static final String MIRROR_NODE_HASH =
            "0x34244d50a8ed4d4cbadf25620d1ab88a32081977d2f8d70ba82ba52b3305a4560824cf6b0106d635ed5c39272fffabe8";

    static X509Certificate mainnetNode3() throws Exception {
        return (X509Certificate) CertificateFactory.getInstance("X.509")
                .generateCertificate(new ByteArrayInputStream(MAINNET_NODE_3_PEM.getBytes(StandardCharsets.US_ASCII)));
    }

    @Test
    void pemSha384_matchesTheHashTheMirrorNodePublishes() throws Exception {
        assertThat("0x" + CertificateHashes.pemSha384(mainnetNode3())).isEqualTo(MIRROR_NODE_HASH);
    }

    @Test
    void pemSha384_isNotTheHashOfTheDerBytes() throws Exception {
        final X509Certificate certificate = mainnetNode3();
        final String derHash =
                HexFormat.of().formatHex(MessageDigest.getInstance("SHA-384").digest(certificate.getEncoded()));

        assertThat(CertificateHashes.pemSha384(certificate)).isNotEqualTo(derHash);
    }

    @Test
    void normalize_acceptsThePublishedFormAndBareHexInAnyCase() {
        final String bare = MIRROR_NODE_HASH.substring(2);

        assertThat(CertificateHashes.normalize(MIRROR_NODE_HASH)).isEqualTo(bare);
        assertThat(CertificateHashes.normalize(bare)).isEqualTo(bare);
        assertThat(CertificateHashes.normalize("  0X" + bare.toUpperCase() + " "))
                .isEqualTo(bare);
    }

    @Test
    void normalize_rejectsWrongLengthNonHexAndNull() {
        assertThatThrownBy(() -> CertificateHashes.normalize("0x1234")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> CertificateHashes.normalize("zz".repeat(48)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> CertificateHashes.normalize("")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> CertificateHashes.normalize(null)).isInstanceOf(IllegalArgumentException.class);
    }
}
