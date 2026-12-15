// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.grpc.server;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.hedera.pbj.runtime.grpc.GrpcException;
import com.hedera.pbj.runtime.grpc.GrpcStatus;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import com.swirlds.logging.api.Logger;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import org.hiero.clpr.ClprGetLedgerConfigurationRequest;
import org.hiero.clpr.ClprLedgerConfigurationResponse;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.LedgerConfigurationPayloadProvider;
import org.junit.jupiter.api.Test;

class GetLedgerConfigurationHandlerTest {

    private static final Bytes SERVICE_ADDRESS = Bytes.wrap(new byte[] {0x12, 0x34});

    /** Records the arguments of every {@code warn} call made on {@link #logger}; any other call fails the test. */
    private static final class WarnRecorder {
        final List<List<Object>> warnings = new ArrayList<>();
        final Logger logger = (Logger) Proxy.newProxyInstance(
                Logger.class.getClassLoader(), new Class<?>[] {Logger.class}, (proxy, method, args) -> {
                    if (!"warn".equals(method.getName())) {
                        throw new AssertionError("unexpected logger call: " + method);
                    }
                    final List<Object> flat = new ArrayList<>();
                    for (final Object arg : args) {
                        if (arg instanceof Object[] varargs) {
                            flat.addAll(Arrays.asList(varargs));
                        } else {
                            flat.add(arg);
                        }
                    }
                    warnings.add(flat);
                    return null;
                });
    }

    private static ClprLedgerConfigurationResponse response() {
        // The handler treats the payload as opaque bytes; any serialized network payload will do.
        return ClprLedgerConfigurationResponse.newBuilder()
                .qbft(SERVICE_ADDRESS)
                .build();
    }

    @Test
    void handle_passesConfiguredCommitmentLevelToProvider() {
        final var levelCapture = new AtomicReference<CommitmentLevel>();
        final var expectedResponse = response();
        final LedgerConfigurationPayloadProvider provider = level -> {
            levelCapture.set(level);
            return expectedResponse;
        };

        final var handler = new GetLedgerConfigurationHandler(serviceAddress -> provider, CommitmentLevel.FINALIZED);
        final var result =
                handler.handle(ClprGetLedgerConfigurationRequest.newBuilder().build());

        assertThat(result).isSameAs(expectedResponse);
        assertThat(levelCapture.get()).isEqualTo(CommitmentLevel.FINALIZED);
    }

    @Test
    void handle_routesBySelectedServiceAddress() {
        final var addressCapture = new AtomicReference<Bytes>();
        final var expectedResponse = response();
        final var handler = new GetLedgerConfigurationHandler(
                serviceAddress -> {
                    addressCapture.set(serviceAddress);
                    return level -> expectedResponse;
                },
                CommitmentLevel.FINALIZED);

        final var result = handler.handle(ClprGetLedgerConfigurationRequest.newBuilder()
                .serviceAddress(SERVICE_ADDRESS)
                .build());

        assertThat(result).isSameAs(expectedResponse);
        assertThat(addressCapture.get()).isEqualTo(SERVICE_ADDRESS);
    }

    @Test
    void handle_emptySelectorWithNoProviderReturnsUnimplemented() {
        final var handler = new GetLedgerConfigurationHandler(serviceAddress -> null, CommitmentLevel.FINALIZED);

        assertThatThrownBy(() -> handler.handle(
                        ClprGetLedgerConfigurationRequest.newBuilder().build()))
                .isInstanceOf(GrpcException.class)
                .extracting(e -> ((GrpcException) e).status())
                .isEqualTo(GrpcStatus.UNIMPLEMENTED);
    }

    @Test
    void handle_unknownServiceAddressReturnsNotFound() {
        final var handler = new GetLedgerConfigurationHandler(serviceAddress -> null, CommitmentLevel.FINALIZED);

        assertThatThrownBy(() -> handler.handle(ClprGetLedgerConfigurationRequest.newBuilder()
                        .serviceAddress(SERVICE_ADDRESS)
                        .build()))
                .isInstanceOf(GrpcException.class)
                .extracting(e -> ((GrpcException) e).status())
                .isEqualTo(GrpcStatus.NOT_FOUND);
    }

    @Test
    void handle_mapsProviderFailureToUnavailableAndLogsIt() {
        // What EvmJsonRpcClient throws when Besu answers -39001 for an unknown block tag.
        final var cause = new IllegalStateException("JSON-RPC error -39001: Unknown block");
        final LedgerConfigurationPayloadProvider failing = level -> {
            throw cause;
        };
        final var recorder = new WarnRecorder();
        final var handler = new GetLedgerConfigurationHandler(
                serviceAddress -> failing, CommitmentLevel.FINALIZED, recorder.logger);

        assertThatThrownBy(() -> handler.handle(ClprGetLedgerConfigurationRequest.newBuilder()
                        .serviceAddress(SERVICE_ADDRESS)
                        .build()))
                .isInstanceOfSatisfying(GrpcException.class, e -> {
                    assertThat(e.status()).isEqualTo(GrpcStatus.UNAVAILABLE);
                    assertThat(e.getMessage())
                            .contains("FINALIZED")
                            .contains("service address 0x1234")
                            // The cause stays in the relay's log; it is not sent to the caller.
                            .doesNotContain("-39001");
                });

        assertThat(recorder.warnings).hasSize(1);
        assertThat(recorder.warnings.getFirst())
                .contains(cause, CommitmentLevel.FINALIZED, "service address 0x1234")
                .first()
                .asString()
                .contains("failed to read the ledger configuration");
    }

    @Test
    void handle_namesThePrimaryDeploymentWhenNoSelectorWasSent() {
        final LedgerConfigurationPayloadProvider failing = level -> {
            throw new IllegalStateException("rpc down");
        };
        final var recorder = new WarnRecorder();
        final var handler =
                new GetLedgerConfigurationHandler(serviceAddress -> failing, CommitmentLevel.LATEST, recorder.logger);

        assertThatThrownBy(() -> handler.handle(
                        ClprGetLedgerConfigurationRequest.newBuilder().build()))
                .isInstanceOfSatisfying(GrpcException.class, e -> {
                    assertThat(e.status()).isEqualTo(GrpcStatus.UNAVAILABLE);
                    assertThat(e.getMessage()).contains("LATEST").contains("the primary deployment");
                });
        assertThat(recorder.warnings).hasSize(1);
        assertThat(recorder.warnings.getFirst()).contains("the primary deployment");
    }

    @Test
    void handle_passesAProviderGrpcExceptionThroughUnlogged() {
        final var notFound = new GrpcException(GrpcStatus.NOT_FOUND, "no such channel");
        final LedgerConfigurationPayloadProvider failing = level -> {
            throw notFound;
        };
        final var recorder = new WarnRecorder();
        final var handler = new GetLedgerConfigurationHandler(
                serviceAddress -> failing, CommitmentLevel.FINALIZED, recorder.logger);

        assertThatThrownBy(() -> handler.handle(
                        ClprGetLedgerConfigurationRequest.newBuilder().build()))
                .isSameAs(notFound);
        assertThat(recorder.warnings).isEmpty();
    }
}
