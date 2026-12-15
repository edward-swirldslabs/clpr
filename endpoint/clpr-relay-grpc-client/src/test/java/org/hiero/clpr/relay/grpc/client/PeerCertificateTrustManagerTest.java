// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.client;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.file.Path;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Set;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class PeerCertificateTrustManagerTest {

    private static final String AUTH_TYPE = "ECDHE_ECDSA";

    /** Trusts no CA: any certificate that is not pinned must be rejected. */
    private static final X509TrustManager TRUSTS_NO_CA = new X509TrustManager() {
        @Override
        public void checkClientTrusted(final X509Certificate[] chain, final String authType)
                throws CertificateException {
            throw new CertificateException("no trusted CA");
        }

        @Override
        public void checkServerTrusted(final X509Certificate[] chain, final String authType)
                throws CertificateException {
            throw new CertificateException("no trusted CA");
        }

        @Override
        public X509Certificate[] getAcceptedIssuers() {
            return new X509Certificate[0];
        }
    };

    private static X509TrustManager trustAnchor(final X509Certificate anchor) throws Exception {
        final KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
        store.load(null, null);
        store.setCertificateEntry("anchor", anchor);
        final TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        factory.init(store);
        return (X509TrustManager) factory.getTrustManagers()[0];
    }

    @Test
    void pinnedCertificate_isAcceptedWithoutAnyCaTrust() throws Exception {
        final X509Certificate node = CertificateHashesTest.mainnetNode3();
        final var trustManager = new PeerCertificateTrustManager(
                Set.of(CertificateHashes.normalize(CertificateHashesTest.MIRROR_NODE_HASH)), TRUSTS_NO_CA);

        assertThatCode(() -> trustManager.checkServerTrusted(new X509Certificate[] {node}, AUTH_TYPE))
                .doesNotThrowAnyException();
    }

    @Test
    void unpinnedCertificateFromNoTrustedCa_isRejectedAndTheMessageCarriesItsHash() throws Exception {
        final X509Certificate node = CertificateHashesTest.mainnetNode3();
        final var trustManager = new PeerCertificateTrustManager(Set.of("ab".repeat(48)), TRUSTS_NO_CA);

        assertThatThrownBy(() -> trustManager.checkServerTrusted(new X509Certificate[] {node}, AUTH_TYPE))
                .isInstanceOf(CertificateException.class)
                .hasMessageContaining(CertificateHashesTest.MIRROR_NODE_HASH.substring(2))
                .hasMessageContaining("neither pinned nor issued by a trusted CA");
    }

    @Test
    void certificateFromATrustedCa_isAcceptedByChainAloneEvenWhenItsNamesDoNotMatchAnything(@TempDir final Path dir)
            throws Exception {
        final var pki = TestPki.generate(dir, "SAN=dns:peer.example.test");
        final var trustManager = new PeerCertificateTrustManager(Set.of(), trustAnchor(pki.certificate()));

        // None of the Socket/SSLEngine overloads a hostname check would hang off is consulted.
        assertThatCode(() -> trustManager.checkServerTrusted(new X509Certificate[] {pki.certificate()}, AUTH_TYPE))
                .doesNotThrowAnyException();
        assertThatCode(() -> trustManager.checkServerTrusted(
                        new X509Certificate[] {pki.certificate()}, AUTH_TYPE, (javax.net.ssl.SSLEngine) null))
                .doesNotThrowAnyException();
        assertThatCode(() -> trustManager.checkServerTrusted(
                        new X509Certificate[] {pki.certificate()}, AUTH_TYPE, (java.net.Socket) null))
                .doesNotThrowAnyException();
    }

    @Test
    void emptyChain_isRejected() {
        final var trustManager = new PeerCertificateTrustManager(Set.of(), TRUSTS_NO_CA);

        assertThatThrownBy(() -> trustManager.checkServerTrusted(new X509Certificate[0], AUTH_TYPE))
                .isInstanceOf(CertificateException.class)
                .hasMessageContaining("no certificate");
        assertThatThrownBy(() -> trustManager.checkServerTrusted(null, AUTH_TYPE))
                .isInstanceOf(CertificateException.class);
    }

    @Test
    void clientCertificates_areNeverTrusted() throws Exception {
        final var trustManager = new PeerCertificateTrustManager(Set.of(), TRUSTS_NO_CA);

        assertThatThrownBy(() -> trustManager.checkClientTrusted(
                        new X509Certificate[] {CertificateHashesTest.mainnetNode3()}, AUTH_TYPE))
                .isInstanceOf(CertificateException.class);
    }

    @Test
    void defaultCaTrust_loadsThePlatformStore() {
        assertThat(PeerCertificateTrustManager.defaultCaTrust().getAcceptedIssuers())
                .as("the JDK ships a non-empty cacerts store")
                .isNotEmpty();
    }
}
