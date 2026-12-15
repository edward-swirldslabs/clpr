// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.e2e.tests;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import org.hiero.clpr.relay.e2e.E2EEnvironment;
import org.hiero.clpr.relay.e2e.E2ETest;
import org.hiero.clpr.relay.e2e.chain.BesuNetwork;
import org.hiero.clpr.relay.e2e.chain.BesuNetworkSpec;
import org.hiero.clpr.relay.e2e.chain.RawJsonRpc;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

/**
 * Generates the real Besu QBFT header fixture used by {@code QbftRealBesuHeadersTest} in {@code
 * clpr-relay-evm}. <b>Not a test:</b> it is skipped unless {@code CLPR_FIXTURES_DIR} names an output
 * directory, so no pipeline ever runs it, and it asserts only that it captured what it set out to.
 *
 * <p>Starts a real four-validator Besu chain (the e2e image, header validator-selection mode), then votes
 * two validators out in turn (4 to 3 to 2) and records every block from just before the first change to just
 * after the second. For each block it stores the node's own {@code eth_getBlockByNumber} JSON, the raw header
 * RLP from {@code debug_getRawHeader} (the bytes the validators sealed over), and the validator list Besu
 * itself reports through {@code qbft_getValidatorsByBlockNumber}. The unit tests then check our codec and
 * decoder against what a real node produced, without Docker.
 *
 * <pre>
 * CLPR_FIXTURES_DIR=/tmp/besu-headers RUN_E2E_TESTS=1 \
 *   ./gradlew :clpr-relay-e2e-tests:test --tests '*BesuHeaderFixtureGenerator'
 * </pre>
 *
 * Copy {@code chain.json} into {@code clpr-relay-evm/src/test/resources/besu-headers/}.
 */
class BesuHeaderFixtureGenerator {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int VALIDATORS = 4;

    @EnabledIfEnvironmentVariable(named = "CLPR_FIXTURES_DIR", matches = ".+")
    @E2ETest(timeoutSeconds = 900)
    void captureHeadersAcrossTwoValidatorRemovals(final E2EEnvironment env) throws IOException {
        final Path outDir = Path.of(System.getenv("CLPR_FIXTURES_DIR"));
        final BesuNetwork besu =
                env.besuNetworks().add(BesuNetworkSpec.singleNode().withValidators(VALIDATORS));
        env.besuNetworks().startAll();

        try (RawJsonRpc rpc = new RawJsonRpc(besu.jsonRpcUrl())) {
            awaitBlockAtLeast(rpc, 3);
            final long firstBlock = blockNumber(rpc) - 1; // keep one block of slack before the first change

            removeValidator(besu, 3, List.of(0, 1, 2));
            awaitValidatorCount(rpc, VALIDATORS - 1);
            removeValidator(besu, 2, List.of(0, 1));
            awaitValidatorCount(rpc, VALIDATORS - 2);
            awaitBlockAtLeast(rpc, blockNumber(rpc) + 2);
            final long lastBlock = blockNumber(rpc);

            final ObjectNode root = MAPPER.createObjectNode();
            root.put("besuImage", besu.spec().image());
            root.put("validatorSelectionMode", "header");
            final ArrayNode nodeAddresses = root.putArray("validatorNodeAddresses");
            for (int i = 0; i < VALIDATORS; i++) {
                nodeAddresses.add(besu.validator(i).nodeKey().address());
            }
            final ArrayNode blocks = root.putArray("blocks");
            for (long n = firstBlock; n <= lastBlock; n++) {
                final String hex = "0x" + Long.toHexString(n);
                final ObjectNode entry = blocks.addObject();
                entry.put("number", n);
                entry.set("json", rpc.call("eth_getBlockByNumber", RawJsonRpc.str(hex), "false"));
                entry.put(
                        "rawRlp",
                        rpc.call("debug_getRawHeader", RawJsonRpc.str(hex)).asText());
                final ArrayNode validators = entry.putArray("validators");
                rpc.call("qbft_getValidatorsByBlockNumber", RawJsonRpc.str(hex))
                        .forEach(v -> validators.add(v.asText()));
            }

            Files.createDirectories(outDir);
            MAPPER.writerWithDefaultPrettyPrinter()
                    .writeValue(outDir.resolve("chain.json").toFile(), root);

            // Sanity only: the capture spans both changes, so the unit tests have a real hop to find.
            final List<Integer> sizes = new ArrayList<>();
            blocks.forEach(b -> sizes.add(b.get("validators").size()));
            assertThat(sizes).startsWith(VALIDATORS).endsWith(VALIDATORS - 2).contains(VALIDATORS - 1);
        }
    }

    private static long blockNumber(final RawJsonRpc rpc) {
        return Long.decode(rpc.call("eth_blockNumber").asText());
    }

    private static void awaitBlockAtLeast(final RawJsonRpc rpc, final long target) {
        awaitUntil("block " + target, () -> blockNumber(rpc) >= target);
    }

    private static void awaitValidatorCount(final RawJsonRpc rpc, final int expected) {
        awaitUntil("validator count " + expected, () -> {
            final JsonNode validators = rpc.call("qbft_getValidatorsByBlockNumber", RawJsonRpc.str("latest"));
            return validators.size() == expected;
        });
    }

    private static void removeValidator(
            final BesuNetwork besu, final int targetIndex, final List<Integer> voterIndexes) {
        final String target = besu.validator(targetIndex).nodeKey().address();
        for (final int voter : voterIndexes) {
            try (RawJsonRpc rpc = new RawJsonRpc(besu.validator(voter).jsonRpcUrl())) {
                rpc.call("qbft_proposeValidatorVote", RawJsonRpc.str(target), "false");
            }
        }
    }

    private static void awaitUntil(final String what, final BooleanSupplier condition) {
        final Instant deadline = Instant.now().plus(Duration.ofMinutes(3));
        while (!condition.getAsBoolean()) {
            if (Instant.now().isAfter(deadline)) {
                throw new IllegalStateException("timed out waiting for " + what);
            }
            try {
                Thread.sleep(1_000);
            } catch (final InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("interrupted waiting for " + what, e);
            }
        }
    }
}
