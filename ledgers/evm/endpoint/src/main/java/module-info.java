// SPDX-License-Identifier: Apache-2.0
/**
 * Code shared by every EVM-compatible network: the JSON-RPC client, ABI codec, EIP-1559 transaction
 * submission, the {@code ClprService} contract state reader and storage layout. Network-specific
 * proof constructors and codecs live in {@code clpr-relay-qbft} and {@code clpr-relay-ethereum}.
 */
module org.hiero.clpr.relay.evm.common {
    requires transitive com.hedera.pbj.runtime;
    requires transitive com.swirlds.logging;
    requires transitive com.swirlds.metrics.api;
    requires transitive org.hiero.clpr.relay.core;
    requires transitive org.hiero.clpr.relay.proto;
    requires transitive com.fasterxml.jackson.databind;
    requires com.fasterxml.jackson.core;
    requires java.net.http;
    requires org.antlr.antlr4.runtime;
    requires static transitive com.github.spotbugs.annotations;
    requires static java.annotation;
    requires static org.jspecify;

    exports org.hiero.clpr.relay.evm.common;
    exports org.hiero.clpr.relay.evm.common.jsonrpc;
    exports org.hiero.clpr.relay.evm.common.model;
    exports org.hiero.clpr.relay.evm.common.storage;
    exports org.hiero.clpr.evm;
    exports org.hiero.clpr.evm.codec;
    exports org.hiero.clpr.evm.schema;
}
