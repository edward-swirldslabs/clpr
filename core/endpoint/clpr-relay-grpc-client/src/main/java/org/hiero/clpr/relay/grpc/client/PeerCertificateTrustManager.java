// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.client;

import java.net.Socket;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Set;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509ExtendedTrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * Decides whether a peer's TLS server certificate is acceptable. A certificate is accepted if either:
 *
 * <ol>
 *   <li>its {@linkplain CertificateHashes#pemSha384 PEM SHA-384 hash} is in the pinned set — for
 *       self-signed peers such as Hiero consensus nodes, whose hash is published as {@code node_cert_hash};
 *       no chain or hostname check applies, because the pin itself identifies the certificate; or</li>
 *   <li>its chain validates against the trusted CAs (the JDK default store) — for peers presenting a
 *       publicly issued certificate. <b>Only the chain is validated, not the hostname</b>: peers are dialed
 *       by numeric IP address ({@code ClprServiceEndpoint.ip_address}), which a certificate issued for a DNS
 *       name can never match. This path therefore proves the peer holds <em>a</em> certificate from a
 *       trusted CA, not that it is the particular host dialed.</li>
 * </ol>
 *
 * <p>Extending {@link X509ExtendedTrustManager} matters: the JDK wraps a plain {@link X509TrustManager} in
 * an adapter that adds its own hostname check, which would reject every IP-dialed peer.
 */
final class PeerCertificateTrustManager extends X509ExtendedTrustManager {

    private final Set<String> pinnedHashes;
    private final X509TrustManager caTrust;

    /**
     * @param pinnedHashes hashes accepted unconditionally, as normalized by {@link CertificateHashes#normalize}
     * @param caTrust      validates a chain against trusted CAs
     */
    PeerCertificateTrustManager(final Set<String> pinnedHashes, final X509TrustManager caTrust) {
        this.pinnedHashes = Set.copyOf(pinnedHashes);
        this.caTrust = caTrust;
    }

    /**
     * Returns the JDK default trust manager: the {@code cacerts} store, or the store named by
     * {@code -Djavax.net.ssl.trustStore}.
     *
     * @return the platform's default X.509 trust manager
     */
    static X509TrustManager defaultCaTrust() {
        try {
            final TrustManagerFactory factory =
                    TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            factory.init((KeyStore) null);
            for (final TrustManager manager : factory.getTrustManagers()) {
                if (manager instanceof X509TrustManager x509) {
                    return x509;
                }
            }
        } catch (final Exception e) {
            throw new IllegalStateException("Failed to load the default TLS trust store: " + e.getMessage(), e);
        }
        throw new IllegalStateException("The default TLS trust store provides no X.509 trust manager");
    }

    @Override
    public void checkServerTrusted(final X509Certificate[] chain, final String authType) throws CertificateException {
        if (chain == null || chain.length == 0) {
            throw new CertificateException("peer presented no certificate");
        }
        final String hash = CertificateHashes.pemSha384(chain[0]);
        if (pinnedHashes.contains(hash)) {
            return;
        }
        try {
            // The two-argument form validates the chain only; the Socket/SSLEngine forms would add a hostname check.
            caTrust.checkServerTrusted(chain, authType);
        } catch (final CertificateException e) {
            throw new CertificateException(
                    "peer certificate (SHA-384 " + hash + ") is neither pinned nor issued by a trusted CA: "
                            + e.getMessage(),
                    e);
        }
    }

    @Override
    public void checkServerTrusted(final X509Certificate[] chain, final String authType, final Socket socket)
            throws CertificateException {
        checkServerTrusted(chain, authType);
    }

    @Override
    public void checkServerTrusted(final X509Certificate[] chain, final String authType, final SSLEngine engine)
            throws CertificateException {
        checkServerTrusted(chain, authType);
    }

    @Override
    public void checkClientTrusted(final X509Certificate[] chain, final String authType) throws CertificateException {
        throw new CertificateException("client certificate authentication is not supported");
    }

    @Override
    public void checkClientTrusted(final X509Certificate[] chain, final String authType, final Socket socket)
            throws CertificateException {
        checkClientTrusted(chain, authType);
    }

    @Override
    public void checkClientTrusted(final X509Certificate[] chain, final String authType, final SSLEngine engine)
            throws CertificateException {
        checkClientTrusted(chain, authType);
    }

    @Override
    public X509Certificate[] getAcceptedIssuers() {
        return caTrust.getAcceptedIssuers();
    }
}
