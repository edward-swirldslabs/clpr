// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum.beacon;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.stream.Collectors;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * Covers {@link BeaconApiClient}'s Gloas light-client parsing via {@code getBootstrap} — the one public
 * entry point that reaches {@code parseHeader} and {@code parseSyncCommittee} without needing a valid BLS
 * G2 aggregate signature (which the finality/update path decompresses). A loopback {@link HttpServer}
 * serves canned responses, mirroring {@code EvmJsonRpcClientTest}.
 */
class BeaconApiClientTest {

    private HttpServer server;

    @AfterEach
    void stopServer() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

    @Test
    void getBootstrap_parsesGloasHeaderAndCommittee() throws IOException {
        final int port = startServer(bootstrapJson(4));
        final LightClientBootstrap bootstrap = clientFor(port).getBootstrap("0xdeadbeef");

        // Gloas header shape: beacon fields + execution_block_hash + depth-11 execution branch, no execution object.
        final LightClientHeader header = bootstrap.header();
        assertThat(header.beacon().slot()).isEqualTo(100L);
        assertThat(header.beacon().proposerIndex()).isEqualTo(7L);
        assertThat(header.executionBlockHash().toByteArray()).hasSize(32);
        assertThat(header.executionBranch()).hasSize(11);

        assertThat(bootstrap.currentSyncCommittee().pubkeys()).hasSize(4);
        assertThat(bootstrap.currentSyncCommitteeBranch()).isNotEmpty();
    }

    @Test
    void getBootstrap_rejectsNonPowerOfTwoCommittee() throws IOException {
        // The committee size is not configured; it is taken from the response. A non-power-of-two key
        // count (here 3) can't merkleize as an SSZ Vector, so SyncCommittee's constructor rejects it and
        // the parse path surfaces that rejection.
        final int port = startServer(bootstrapJson(3));
        assertThatThrownBy(() -> clientFor(port).getBootstrap("0xdeadbeef"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("power of two");
    }

    // -------------------------------------------------------------------------

    private static String hex(final int byteLen, final int seed) {
        final StringBuilder sb = new StringBuilder("0x");
        for (int i = 0; i < byteLen; i++) {
            sb.append(String.format("%02x", (seed + i) & 0xff));
        }
        return sb.toString();
    }

    /** A {@code light_client/bootstrap} response wrapping a Gloas header + a {@code committeeSize}-key committee. */
    private static String bootstrapJson(final int committeeSize) {
        final String branch = jsonArray(11, i -> '"' + hex(32, 0x30 + i) + '"');
        final String pubkeys = jsonArray(committeeSize, i -> '"' + hex(48, 0x40 + i) + '"');
        return """
            {"data":{
              "header":{
                "beacon":{
                  "slot":"100","proposer_index":"7",
                  "parent_root":"%s","state_root":"%s","body_root":"%s"
                },
                "execution_block_hash":"%s",
                "execution_branch":%s
              },
              "current_sync_committee":{"pubkeys":%s,"aggregate_pubkey":"%s"},
              "current_sync_committee_branch":%s
            }}
            """.formatted(
                        hex(32, 0x11),
                        hex(32, 0x22),
                        hex(32, 0x33),
                        hex(32, 0x55),
                        branch,
                        pubkeys,
                        hex(48, 0x99),
                        jsonArray(6, i -> '"' + hex(32, 0x70 + i) + '"'));
    }

    private static String jsonArray(final int n, final java.util.function.IntFunction<String> element) {
        return IntStream.range(0, n).mapToObj(element).collect(Collectors.joining(",", "[", "]"));
    }

    private int startServer(final String body) throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            final byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            try (var os = exchange.getResponseBody()) {
                os.write(bytes);
            }
        });
        server.start();
        return server.getAddress().getPort();
    }

    private static BeaconApiClient clientFor(final int port) {
        return new BeaconApiClient("http://127.0.0.1:" + port, 0, Duration.ofSeconds(5));
    }
}
