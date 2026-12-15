// SPDX-License-Identifier: Apache-2.0
/** Besu QBFT network: header mode and validator-contract mode proofs. */
module org.hiero.clpr.relay.qbft {
    requires transitive com.hedera.pbj.runtime;
    requires transitive org.hiero.clpr.relay.core;
    requires transitive org.hiero.clpr.relay.evm.common;
    requires transitive org.hiero.clpr.relay.proto;
    requires com.swirlds.logging;
    requires org.antlr.antlr4.runtime;
    requires static transitive com.github.spotbugs.annotations;
    requires static java.annotation;
    requires static org.jspecify;

    exports org.hiero.clpr.relay.qbft;
    exports org.hiero.clpr.qbft;
    exports org.hiero.clpr.qbft.codec;
    exports org.hiero.clpr.qbft.schema;
}
