// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.server;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.IOException;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.time.Duration;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import org.hiero.clpr.ClprLedgerConfigurationResponse;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ClprGrpcServerTest {

    private static final int MAX_MSG = 1 << 20;

    private ClprGrpcServer server;

    @AfterEach
    void stop() {
        if (server != null) {
            server.stop();
        }
    }

    /** Returns a momentarily-free local port. */
    private static int freePort() throws IOException {
        try (final var s = new ServerSocket(0)) {
            return s.getLocalPort();
        }
    }

    private static GetLedgerConfigurationHandler handler() {
        return new GetLedgerConfigurationHandler(
                _ -> {
                    throw new UnsupportedOperationException("not exercised");
                },
                CommitmentLevel.FINALIZED);
    }

    @Test
    void startsOnConfiguredPort() throws Exception {
        final int port = freePort();
        server = new ClprGrpcServer(port, MAX_MSG, null, handler(), "test");

        server.start();

        assertThat(server.isRunning()).isTrue();
        assertThat(server.port()).isEqualTo(port);
        assertThat(server.isTlsEnabled())
                .as("plaintext unless TLS key material is supplied")
                .isFalse();
    }

    // -------------------------------------------------------------------------
    // TLS
    // -------------------------------------------------------------------------

    /** A handler that answers every {@code getLedgerConfiguration} call with an empty (successful) response. */
    private static GetLedgerConfigurationHandler answeringHandler() {
        return new GetLedgerConfigurationHandler(
                _ -> _ -> ClprLedgerConfigurationResponse.DEFAULT, CommitmentLevel.FINALIZED);
    }

    /** An HTTP/2 client that trusts exactly {@code material}'s certificate and presents no client certificate. */
    private static HttpClient tlsClient(final TestPki.Material material) throws Exception {
        final var trustStore = KeyStore.getInstance(KeyStore.getDefaultType());
        trustStore.load(null, null);
        trustStore.setCertificateEntry("server", material.certificate());
        final var tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(trustStore);
        final var ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tmf.getTrustManagers(), null);
        return HttpClient.newBuilder()
                .sslContext(ctx)
                .version(HttpClient.Version.HTTP_2)
                .connectTimeout(Duration.ofSeconds(10))
                .build();
    }

    /** An empty unary gRPC call to {@code getLedgerConfiguration}: one zero-length message frame. */
    private static HttpRequest getLedgerConfigurationCall(final String scheme, final int port) {
        return HttpRequest.newBuilder(URI.create(
                        scheme + "://127.0.0.1:" + port + "/proto.ClprEndpointService/getLedgerConfiguration"))
                .version(HttpClient.Version.HTTP_2)
                .timeout(Duration.ofSeconds(10))
                .header("content-type", "application/grpc")
                .header("te", "trailers")
                .POST(HttpRequest.BodyPublishers.ofByteArray(new byte[5]))
                .build();
    }

    @Test
    void tls_servesGrpcOverHttp2(@TempDir final Path tmp) throws Exception {
        final var material = TestPki.generate(tmp);
        final int port = freePort();
        server = new ClprGrpcServer(
                port,
                MAX_MSG,
                null,
                answeringHandler(),
                "test",
                new ServerTls(material.certificateChainFile(), material.privateKeyFile()));

        server.start();

        assertThat(server.isTlsEnabled()).isTrue();
        // No client certificate is configured on the client: TLS is server-authenticated only.
        final var response = tlsClient(material)
                .send(getLedgerConfigurationCall("https", port), HttpResponse.BodyHandlers.ofByteArray());
        assertThat(response.version()).isEqualTo(HttpClient.Version.HTTP_2);
        assertThat(response.statusCode()).isEqualTo(200);
        assertThat(response.headers().firstValue("content-type"))
                .hasValueSatisfying(v -> assertThat(v).startsWith("application/grpc"));
        // A gRPC-level error is returned as a trailers-only response carrying grpc-status in the headers.
        assertThat(response.headers().firstValue("grpc-status")).isEmpty();
        assertThat(response.body()).as("a length-prefixed gRPC message frame").hasSizeGreaterThanOrEqualTo(5);
    }

    @Test
    void tls_rejectsPlaintextClients(@TempDir final Path tmp) throws Exception {
        final var material = TestPki.generate(tmp);
        final int port = freePort();
        server = new ClprGrpcServer(
                port,
                MAX_MSG,
                null,
                answeringHandler(),
                "test",
                new ServerTls(material.certificateChainFile(), material.privateKeyFile()));
        server.start();

        // HTTP/2 with prior knowledge over plaintext must not get a gRPC answer from a TLS port.
        final var plaintext = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_2)
                .connectTimeout(Duration.ofSeconds(10))
                .build();
        assertThatThrownBy(() -> plaintext.send(
                        getLedgerConfigurationCall("http", port), HttpResponse.BodyHandlers.ofByteArray()))
                .isInstanceOf(IOException.class);
    }

    @Test
    void tls_missingKeyMaterial_failsAtConstruction(@TempDir final Path tmp) throws Exception {
        final var material = TestPki.generate(tmp);
        final var missingKey = tmp.resolve("does-not-exist.key");

        assertThatThrownBy(() -> new ClprGrpcServer(
                        freePort(),
                        MAX_MSG,
                        null,
                        handler(),
                        "test",
                        new ServerTls(material.certificateChainFile(), missingKey)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("private key")
                .hasMessageContaining(missingKey.getFileName().toString());
    }

    @Test
    void tls_malformedKeyMaterial_failsAtConstruction(@TempDir final Path tmp) throws Exception {
        final var material = TestPki.generate(tmp);
        final var garbage = tmp.resolve("garbage.key");
        Files.writeString(garbage, "-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n");

        assertThatThrownBy(() -> new ClprGrpcServer(
                        freePort(),
                        MAX_MSG,
                        null,
                        handler(),
                        "test",
                        new ServerTls(material.certificateChainFile(), garbage)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Failed to load gRPC TLS key material");
    }
}
