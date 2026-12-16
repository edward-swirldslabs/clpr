// SPDX-License-Identifier: Apache-2.0
/** Ethereum proof-of-stake network: sync-committee light-client proofs. */
module org.hiero.clpr.relay.ethereum {
    requires transitive com.hedera.pbj.runtime;
    requires transitive org.hiero.clpr.relay.core;
    requires transitive org.hiero.clpr.relay.evm.common;
    requires transitive org.hiero.clpr.relay.proto;
    requires transitive com.fasterxml.jackson.databind;
    requires com.hedera.cryptography.hints;
    requires com.swirlds.logging;
    requires java.net.http;
    requires org.antlr.antlr4.runtime;
    requires static transitive com.github.spotbugs.annotations;
    requires static java.annotation;
    requires static org.jspecify;

    exports org.hiero.clpr.relay.ethereum;
    exports org.hiero.clpr.relay.ethereum.beacon;
    exports org.hiero.clpr.relay.ethereum.ssz;
    exports org.hiero.clpr.ethereum;
    exports org.hiero.clpr.ethereum.codec;
    exports org.hiero.clpr.ethereum.schema;
}
